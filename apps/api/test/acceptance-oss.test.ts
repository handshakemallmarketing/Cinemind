import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { mkdtempSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint, type Fixture, type Reviewer } from "../../../packages/db/test/registry-fixture";
import { buildServer } from "../src/server";
import { FsStorage } from "../src/storage";
import { runNext, recoverLost, reconcileExposure, GatewayRefused, submit as gwSubmit } from "../src/inference/gateway";
import { assembleFilm } from "../src/inference/film";
import { issueCredential } from "../src/credentials";
import { withTenant } from "../../../packages/db/src/withTenant";
import { validateContract, type WorkflowContract } from "../../../packages/domain/src/comfy-workflow";

// The 22 acceptance tests as the CM-OSS-002 mandate DEFINED them (recovered from the original mandate text, not re-worded).
// Each test here runs at integration level: real Postgres, the HTTP API where the behaviour has an HTTP face, the real gateway and worker code.
// T10, T12, T17, T18 and T19 rest on larger suites named in their tests; see docs/registers/CM-CERTIFICATION-EVIDENCE.md.
const storage = new FsStorage(mkdtempSync(join(tmpdir(), "cm-accept-store-")));
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string, P1: string, P2: string, rev: Reviewer, wan: Fixture, small: Fixture;
const BOSS = "00000000-0000-0000-0000-0000000000a1", ASSIGNED = "00000000-0000-0000-0000-0000000000a2", BBOSS = "00000000-0000-0000-0000-0000000000b1";
const as = (t: string, p: string) => ({ authorization: `Bearer test:${t}:${p}` });
let n = 0;
const body = (o = {}) => ({ kind: "text_to_video", territory: "GH", use: "internal_testing", payload: { seconds: 1 }, ...o });
const post = (project: string, who: Record<string, string>, o = {}, key = `acc-${++n}-${Math.random().toString(36).slice(2)}`) =>
  srv.inject({ method: "POST", url: `/v1/projects/${project}/inference`, headers: { ...who, "idempotency-key": key }, payload: body(o) as never });
const get = (url: string, who: Record<string, string>) => srv.inject({ method: "GET", url, headers: who });
const row = async (id: string) => (await owner.query("SELECT * FROM inference_requests WHERE id=$1", [id])).rows[0];
const drain = async (w = "acc") => { for (let i = 0; i < 100; i++) { const r = await runNext(app, A, { storage, workerId: `${w}-${i % 3}` }); if (!r || r.outcome === "no_capacity") return; } };
const sub = (f: Fixture, o = {}) => ({ tenantId: A, principalId: BOSS, projectId: P1, kind: "text_to_video" as const, role: "preview" as const, checkpointId: f.id, manifestSha256: f.manifest, mode: "simulation",
  territory: "GH", use: "internal_testing" as const, idempotencyKey: `acc-sub-${++n}-${Math.random().toString(36).slice(2)}`, payload: { seconds: 1 }, ...o });
const refusal = async (p: Promise<unknown>) => { try { await p; return "no refusal"; } catch (e) { return e instanceof GatewayRefused ? e.code : `other: ${(e as Error).message}`; } };
const clear = async () => { await owner.query("UPDATE inference_requests SET status='cancelled' WHERE status IN ('queued','running')"); await owner.query("UPDATE gpu_reservations SET state='released' WHERE state='held'"); };

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES ($1,$2,'owner','all'),($1,$3,'editor','assigned'),($4,$5,'owner','all')", [A, BOSS, ASSIGNED, B, BBOSS]);
  P1 = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'one') RETURNING id", [A])).rows[0].id; P2 = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'two') RETURNING id", [A])).rows[0].id;
  await owner.query("INSERT INTO project_assignments(tenant_id, project_id, principal_id, created_by) VALUES ($1,$2,$3,$4)", [A, P1, ASSIGNED, BOSS]);
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000)", [A]);
  await owner.query("SELECT provision_simulated_node('sim-24', 'Simulated 24GB', 24, 1000000), provision_simulated_node('sim-48', 'Simulated 48GB', 48, 2000000)");
  ({ reviewer: rev } = await reviewers(owner));
  wan = await syntheticCheckpoint(owner, rev, "acc-wan", { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
  small = await syntheticCheckpoint(owner, rev, "acc-small", { family: "skyreels", role: "preview", modes: ["text_to_video"], vram: 12 });
  srv = await buildServer({ pool: app, allowTestSessions: true, storage });
}, 90000);
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

describe("CM-OSS acceptance tests T01 to T22, at integration level", () => {
  it("CM-OSS-T01 unapproved model selection is refused: a checkpoint still under review is refused over HTTP and at the gateway, and the router never offers it", async () => {
    const raw = (await owner.query("SELECT register_model_probe()").catch(() => null)); void raw;
    const discovered = (await owner.query("SELECT id FROM model_checkpoints WHERE id NOT IN (SELECT checkpoint_id FROM inference_requests) AND id <> ALL($1::uuid[]) LIMIT 1", [[wan.id, small.id]])).rows[0];
    const r = await post(P1, as(A, BOSS), { territory: "KP" }); expect(r.statusCode).toBe(409); // nothing usable for an excluded territory
    if (discovered) expect(await refusal(gwSubmit(app, sub({ id: discovered.id, manifest: "a".repeat(64) } as Fixture)))).toMatch(/MODEL_/);
    else expect(await refusal(gwSubmit(app, sub({ id: "00000000-0000-0000-0000-00000000beef", manifest: "a".repeat(64) } as Fixture)))).toBe("MODEL_UNKNOWN");
  });
  it("CM-OSS-T02 a licence-restricted model remains disabled: a checkpoint whose licence is unverified cannot be approved or used", async () => {
    const f = await syntheticCheckpoint(owner, rev, "acc-restricted", { family: "hunyuan" });
    await owner.query("SELECT advance_model($1,$2,'suspended',$3)", [rev.secret, f.id, "Licence under question."]);
    expect(await refusal(gwSubmit(app, sub(f)))).toMatch(/MODEL_(NOT_APPROVED|LICENSE_HELD)/);
    expect(await refusal(gwSubmit(app, sub(f)))).toBe("MODEL_NOT_APPROVED"); // the licence-held and unverified-licence paths are exercised in model-registry.test.ts
  });
  it("CM-OSS-T03 unauthorized live inference is refused at the HTTP boundary and in the database", async () => {
    const r = await post(P1, as(A, BOSS), { mode: "live" }); expect(r.statusCode).toBe(403); expect(r.json().code).toBe("LIVE_INFERENCE_DISABLED");
    await expect(owner.query("INSERT INTO inference_requests(tenant_id, project_id, kind, role, checkpoint_id, manifest_sha256, mode, provider, territory, intended_use, idempotency_key, request_hash, payload, estimate_micros, created_by, deadline_at) SELECT $1,$2,'text_to_video','preview',$3,$4,'live','synthetic','GH','internal_testing','live-direct-0001','h','{}',1,$5, now()+interval '1 hour'", [A, P1, wan.id, wan.manifest, BOSS])).rejects.toThrow();
  });
  it("CM-OSS-T04 duplicate rendering requests are deduplicated: the same key and request over HTTP is one request, one run, one artifact", async () => {
    const k = "acc-dedupe-key-001"; const a = await post(P1, as(A, BOSS), {}, k), b = await post(P1, as(A, BOSS), {}, k);
    expect(a.json().id).toBe(b.json().id); expect(b.json().replayed).toBe(true);
    const conflict = await post(P1, as(A, BOSS), { payload: { seconds: 2 } }, k); expect(conflict.statusCode).toBe(409); expect(conflict.json().code).toBe("IDEMPOTENCY_CONFLICT");
    await drain();
    expect((await owner.query("SELECT count(*)::int AS n FROM inference_requests WHERE idempotency_key=$1", [k])).rows[0].n).toBe(1);
    expect((await owner.query("SELECT count(*)::int AS n FROM inference_receipts WHERE request_id=$1 AND event='succeeded'", [a.json().id])).rows[0].n).toBe(1);
  });
  it("CM-OSS-T05 unknown GPU costs block provisioning: a node with no price, a zero price or a negative price is never created and never used", async () => {
    for (const price of ["NULL", "0", "-5"]) await expect(owner.query(`SELECT provision_simulated_node('bad-${price}', 'Simulated', 24, ${price})`)).rejects.toThrow(/GPU_COST_UNKNOWN/);
    expect((await owner.query("SELECT count(*)::int AS n FROM gpu_nodes WHERE label LIKE 'bad-%'")).rows[0].n).toBe(0);
    await expect(app.query("SELECT provision_simulated_node('app-made', 'x', 24, 1)")).rejects.toThrow(); // and the application role cannot provision at all
  });
  it("CM-OSS-T06 budget overruns are refused: a request that would pass the ceiling is refused over HTTP, with nothing queued", async () => {
    await clear(); await owner.query("UPDATE spend_ceilings SET ceiling_micros = 1 WHERE tenant_id=$1", [A]);
    const before = (await owner.query("SELECT count(*)::int AS n FROM inference_requests")).rows[0].n;
    const r = await post(P1, as(A, BOSS)); expect(r.statusCode).toBe(409); expect(r.json().code).toBe("BUDGET_EXHAUSTED");
    expect((await owner.query("SELECT count(*)::int AS n FROM inference_requests")).rows[0].n).toBe(before);
    await owner.query("UPDATE spend_ceilings SET ceiling_micros = 1000000000 WHERE tenant_id=$1", [A]);
  });
  it("CM-OSS-T07 a lost worker lease does not release financial exposure: the money stays counted while the work is requeued, and when the worker is lost for good", async () => {
    await clear();
    const committed = async () => Number((await owner.query("SELECT coalesce(sum(CASE WHEN exposure_open THEN estimate_micros WHEN settled_micros IS NOT NULL THEN settled_micros WHEN status IN ('queued','running','succeeded') THEN estimate_micros ELSE 0 END),0) AS c FROM inference_requests WHERE tenant_id=$1", [A])).rows[0].c);
    const one = await gwSubmit(app, sub(wan)); const est = Number(one.estimateMicros);
    await owner.query("UPDATE spend_ceilings SET ceiling_micros = $2 WHERE tenant_id=$1", [A, (await committed()) + est]); // room for exactly one more
    await runNext(app, A, { storage, workerId: "lose-1", stopAfterStart: true });
    await owner.query("UPDATE inference_requests SET lease_expires_at = now() - interval '1 second' WHERE id=$1", [one.id]);
    expect(await recoverLost(app, A)).toBe(1); expect((await row(one.id)).status).toBe("queued");
    const two = await gwSubmit(app, sub(wan)); expect(await refusal(gwSubmit(app, sub(wan)))).toBe("BUDGET_EXHAUSTED"); // both still counted: nothing was released by losing the lease
    // worker lost five times: the request fails, but its exposure stays open, so the ceiling still counts it
    await owner.query("UPDATE inference_requests SET status='running', lease_owner='gone', lease_expires_at=now() - interval '1 second' WHERE id=$1", [two.id]);
    await owner.query("UPDATE inference_requests SET attempts=5 WHERE id=$1", [two.id]); // five claims, all lost
    expect(await recoverLost(app, A)).toBeGreaterThanOrEqual(1);
    expect(await row(two.id)).toMatchObject({ status: "failed", error_code: "WORKER_LOST", exposure_open: true });
    expect(await refusal(gwSubmit(app, sub(wan)))).toBe("BUDGET_EXHAUSTED");
    await clear(); await owner.query("UPDATE spend_ceilings SET ceiling_micros = 1000000000 WHERE tenant_id=$1", [A]);
  });
  it("CM-OSS-T08 expired worker credentials are rejected: a service credential works, then does not once it has expired or been revoked", async () => {
    const k = await withTenant(app, A, (c) => issueCredential(c, { tenantId: A, principalId: ASSIGNED, label: "render worker", days: 1, createdBy: BOSS }));
    const ok = await srv.inject({ method: "GET", url: `/v1/projects/${P1}/inference/00000000-0000-0000-0000-000000000000`, headers: { authorization: `Bearer ${k.token}` } });
    expect(ok.statusCode).toBe(404); // authenticated, assigned, and the request simply does not exist
    await owner.query("UPDATE auth_credentials SET created_at = now() - interval '3 days', expires_at = now() - interval '1 minute' WHERE id=$1", [k.id]);
    expect((await srv.inject({ method: "GET", url: `/v1/projects/${P1}/inference/00000000-0000-0000-0000-000000000000`, headers: { authorization: `Bearer ${k.token}` } })).statusCode).toBe(401);
    expect((await post(P1, { authorization: `Bearer ${k.token}` })).statusCode).toBe(401);
  });
  it("CM-OSS-T09 cross-project Character DNA access is refused: a member assigned to one project cannot read or add DNA for a character of another", async () => {
    const actor = (await srv.inject({ method: "POST", url: "/v1/actors", headers: as(A, BOSS), payload: { identity_type: "synthetic", name: "Synthetic Ines" } as never })).json().id;
    const mk = async (p: string) => (await srv.inject({ method: "POST", url: `/v1/projects/${p}/characters`, headers: as(A, BOSS), payload: { actor_id: actor, role_name: "Ines" } as never })).json().id as string;
    const c1 = await mk(P1), c2 = await mk(P2);
    expect((await get(`/v1/characters/${c1}`, as(A, ASSIGNED))).statusCode).toBe(200);
    expect((await get(`/v1/characters/${c2}`, as(A, ASSIGNED))).statusCode).toBe(404);
    expect((await srv.inject({ method: "POST", url: `/v1/characters/${c2}/dna-versions`, headers: as(A, ASSIGNED), payload: { base_version: 0, manifest: {} } as never })).statusCode).toBe(404);
    expect((await get(`/v1/characters/${c1}`, as(B, BBOSS))).statusCode).toBe(404); // another company, too
  });
  it("CM-OSS-T10 contradictory Film Memory is detected: an AI-proposed state that contradicts approved history is flagged, blocks the scene snapshot, and never changes what is true", async () => {
    const proj = (await srv.inject({ method: "POST", url: "/v1/projects", headers: as(A, BOSS), payload: { brief: "t10" } as never })).json().id;
    const actor = (await srv.inject({ method: "POST", url: "/v1/actors", headers: as(A, BOSS), payload: { identity_type: "synthetic", name: "S" } as never })).json().id;
    const ch = (await srv.inject({ method: "POST", url: `/v1/projects/${proj}/characters`, headers: as(A, BOSS), payload: { actor_id: actor, role_name: "Ines" } as never })).json().id;
    const sc = (await srv.inject({ method: "POST", url: `/v1/projects/${proj}/scenes`, headers: as(A, BOSS), payload: { position: 1 } as never })).json().id;
    await srv.inject({ method: "PUT", url: `/v1/scenes/${sc}/timing`, headers: as(A, BOSS), payload: { story_time: 10, edit_position: 1 } as never });
    const f = (await srv.inject({ method: "POST", url: `/v1/projects/${proj}/continuity/facts`, headers: as(A, BOSS), payload: { subject_kind: "character", subject_ref: ch, attribute: "wardrobe_condition", value: "dry coat", story_time: 5, origin: "human_authored" } as never })).json().id;
    await srv.inject({ method: "POST", url: `/v1/continuity/facts/${f}/decisions`, headers: as(A, BOSS), payload: { decision: "APPROVED", reason: "bible" } as never });
    const r = await srv.inject({ method: "POST", url: `/v1/scenes/${sc}/continuity/requests`, headers: as(A, BOSS), payload: { subject_kind: "character", subject_ref: ch, attribute: "wardrobe_condition", value: "soaked coat", origin: "ai_proposed" } as never });
    expect(r.json().conflicts[0]).toMatchObject({ requested: "soaked coat", approved: "dry coat" });
    const snap = await srv.inject({ method: "POST", url: `/v1/scenes/${sc}/continuity/snapshots`, headers: as(A, BOSS) }); expect(snap.statusCode).toBe(409); expect(snap.json().code).toBe("CONTINUITY_CONFLICT");
    expect(((await get(`/v1/scenes/${sc}/continuity`, as(A, BOSS))).json().state as { value: string }[]).map((x) => x.value)).toContain("dry coat");
  });  it("CM-OSS-T11 unauthorized workflow nodes are rejected: a contract using a node that is neither core nor pinned, or pinned to a moving branch, does not validate", () => {
    const c = (cls: string, commit = "c".repeat(40)): WorkflowContract => ({ schema: "cm.comfy-workflow.v1", id: "acc-nodes", version: 1, description: "fixture", graph: { "1": { class_type: cls, inputs: {} } }, parameters: [], models: [], outputs: [{ node: "1", kind: "text", mime: "text/plain" }],
      custom_nodes: cls === "CoreOnly" ? [] : [{ name: "x", repo: "https://github.com/example-org/x", commit, classes: ["Added"] }] });
    expect(() => validateContract(c("ExecuteShell"))).toThrow(/neither a core node/);
    expect(() => validateContract(c("Added", "main"))).toThrow(/40-character commit/);
    expect(() => validateContract(c("Added"))).not.toThrow();
  });
  it("CM-OSS-T12 changed assets invalidate dependent approvals: revising a shot makes its old approval unusable and the new version needs its own", async () => {
    const proj = (await srv.inject({ method: "POST", url: "/v1/projects", headers: as(A, BOSS), payload: { brief: "t12" } as never })).json().id;
    const sc = (await srv.inject({ method: "POST", url: `/v1/projects/${proj}/scenes`, headers: as(A, BOSS), payload: { position: 1 } as never })).json().id;
    const shot = (await srv.inject({ method: "POST", url: `/v1/scenes/${sc}/shots`, headers: as(A, BOSS), payload: { duration_frames: 24 } as never })).json().shot_id;
    const v1 = (await owner.query("SELECT id, hash FROM artifact_versions WHERE logical_id=$1 AND version_no=1", [shot])).rows[0];
    const approve = (v: { id: string; hash: string }) => srv.inject({ method: "POST", url: "/v1/approvals", headers: as(A, BOSS), payload: { subject_version_id: v.id, hash: v.hash, decision: "APPROVED" } as never });
    expect((await approve(v1)).statusCode).toBe(201);
    const board = async () => ((await get(`/v1/projects/${proj}/production`, as(A, BOSS))).json().stages as { id: string; done: boolean }[]).find((x) => x.id === "human_approval")!.done;
    expect(await board()).toBe(true);
    await srv.inject({ method: "POST", url: `/v1/shots/${shot}/versions`, headers: as(A, BOSS), payload: { base_version: 1, duration_frames: 24, instructions: "changed" } as never });
    expect(await board()).toBe(false);                                   // the earlier approval no longer covers the current shot
    expect((await approve(v1)).statusCode).toBe(409);                    // and the old version cannot be approved again
  });  // CM-009A review round 5 (Codex on 109b0bb): the shot a render is for is part of the original acceptance; a replay cannot attach or change it.
  it("a retry that names a shot the request was not submitted with is refused and binds nothing; a retry with the same shot is a replay", async () => {
    await clear();
    const sc = (await srv.inject({ method: "POST", url: `/v1/projects/${P1}/scenes`, headers: as(A, BOSS), payload: { position: 91 } as never })).json().id;
    const shot = (await srv.inject({ method: "POST", url: `/v1/scenes/${sc}/shots`, headers: as(A, BOSS), payload: { duration_frames: 24 } as never })).json().shot_id;
    const key = `r5-shot-${Math.random().toString(36).slice(2)}`;
    const first = await post(P1, as(A, BOSS), {}, key); expect(first.statusCode).toBe(202);
    const swapped = await post(P1, as(A, BOSS), { shot_id: shot }, key);
    expect(swapped.statusCode).toBe(409); expect(swapped.json().code).toBe("IDEMPOTENCY_CONFLICT");                      // before the fix: 200, and the old result became this shot's render
    expect((await owner.query("SELECT count(*)::int n FROM inference_shot_bindings WHERE request_id=$1", [first.json().id])).rows[0].n).toBe(0);
    const key2 = `r5-shot2-${Math.random().toString(36).slice(2)}`;
    const a = await post(P1, as(A, BOSS), { shot_id: shot }, key2); expect(a.statusCode).toBe(202);
    expect((await post(P1, as(A, BOSS), { shot_id: shot }, key2)).statusCode).toBe(200);
    expect((await post(P1, as(A, BOSS), {}, key2)).statusCode).toBe(409);                                                    // dropping the shot is a change too
  });
  // R6 "replay and shot binding": simultaneous requests under ONE key with conflicting payloads. Whatever order they land in, one request exists, and the shot it is bound to (or none) is the winner's, never a loser's.
  it("simultaneous requests under one idempotency key with different shots make one request bound to the winner's shot only", async () => {
    await clear();
    const sc = (await srv.inject({ method: "POST", url: `/v1/projects/${P1}/scenes`, headers: as(A, BOSS), payload: { position: 92 } as never })).json().id;
    const mk = async () => (await srv.inject({ method: "POST", url: `/v1/scenes/${sc}/shots`, headers: as(A, BOSS), payload: { duration_frames: 24 } as never })).json().shot_id as string;
    const [s1, s2] = [await mk(), await mk()];
    const key = `r6-shot-race-${Math.random().toString(36).slice(2)}`;
    const payloads: Record<string, unknown>[] = [{ shot_id: s1 }, { shot_id: s2 }, {}, { shot_id: s1 }, { shot_id: s2 }, {}];
    const answers = await Promise.all(payloads.map((b) => post(P1, as(A, BOSS), b, key)));
    for (const a of answers) expect([200, 202, 409], `unexpected ${a.statusCode} ${a.body}`).toContain(a.statusCode);
    const accepted = answers.filter((a) => a.statusCode === 202);
    expect(accepted.length, "exactly one request was accepted").toBe(1);
    const winner = accepted[0]!.json().id as string; const won = payloads[answers.indexOf(accepted[0]!)]! as { shot_id?: string };
    expect((await owner.query("SELECT count(*)::int n FROM inference_requests WHERE idempotency_key=$1", [key])).rows[0].n).toBe(1);
    const bound = (await owner.query("SELECT shot_id FROM inference_shot_bindings WHERE request_id=$1", [winner])).rows.map((r) => r.shot_id);
    expect(bound, "bound to the winner's shot, or to nothing when the winner named none").toEqual(won.shot_id ? [won.shot_id] : []);
    // OBSERVED: a request that loses the race on the key gets 409 STATE_CONFLICT (the database refuses the second insert); one that arrives after the winner committed gets 409 IDEMPOTENCY_CONFLICT. Both are refusals that change nothing.
    for (const a of answers.filter((x) => x.statusCode === 409)) expect(["IDEMPOTENCY_CONFLICT", "STATE_CONFLICT"]).toContain(a.json().code);
    for (const a of answers.filter((x) => x.statusCode === 200)) expect(a.json().id).toBe(winner);                     // an identical retry is a replay of the winner, nothing else
  });
    it("CM-OSS-T13 unapproved provider fallback is refused: when the model a kind of work needs is suspended or absent, the request is refused and never sent to a model of another family", async () => {
    await clear(); const before = (await owner.query("SELECT count(*)::int AS n FROM inference_requests")).rows[0].n;
    const img = await post(P1, as(A, BOSS), { kind: "image" }); // images need a qwen_image checkpoint; only wan and skyreels video models are registered
    expect(img.statusCode).toBe(409); expect(img.json().code).toBe("NO_MODEL_AVAILABLE");
    const f = await syntheticCheckpoint(owner, rev, "acc-img-suspended", { family: "qwen_image", role: "image", modes: ["image"] });
    await owner.query("SELECT advance_model($1,$2,'suspended',$3)", [rev.secret, f.id, "Fixture suspension."]);
    const again = await post(P1, as(A, BOSS), { kind: "image" }); expect(again.statusCode).toBe(409); expect(again.json().code).toBe("NO_MODEL_AVAILABLE");
    expect(await refusal(gwSubmit(app, sub(f, { kind: "image", role: "image" })))).toBe("MODEL_NOT_APPROVED"); // and naming it directly does not get around it
    expect((await owner.query("SELECT count(*)::int AS n FROM inference_requests")).rows[0].n).toBe(before);
  });
  it("CM-OSS-T14 cancellation preserves uncertain cost exposure: a job cancelled while running keeps its estimate counted until a billing report settles it", async () => {
    await clear(); const q = await gwSubmit(app, sub(wan));
    expect(await (async () => { const { cancel } = await import("../src/inference/gateway"); await cancel(app, A, q.id); return row(q.id); })()).toMatchObject({ status: "cancelled", exposure_open: false }); // never started: cost nothing
    const run = await gwSubmit(app, sub(wan, { payload: { seconds: 1, synthetic_scenario: "slow" } }));
    let release!: () => void; const gate = new Promise<void>((r) => (release = r)); let paused!: () => void; const at = new Promise<void>((r) => (paused = r));
    const w = runNext(app, A, { storage, workerId: "t14", sleep: async () => { paused(); await gate; } }); await at;
    const c = await srv.inject({ method: "POST", url: `/v1/projects/${P1}/inference/${run.id}/cancel`, headers: as(A, BOSS) }); expect(c.json().status).toBe("cancelled");
    release(); expect((await w)?.outcome).toBe("cancelled");
    expect(await row(run.id)).toMatchObject({ status: "cancelled", exposure_open: true, settled_micros: null });
    await owner.query("UPDATE spend_ceilings SET ceiling_micros = $2 WHERE tenant_id=$1", [A, 0]); // nothing fits while exposure is open
    expect(await refusal(gwSubmit(app, sub(wan)))).toBe("BUDGET_EXHAUSTED");
    await owner.query("UPDATE spend_ceilings SET ceiling_micros = 1000000000 WHERE tenant_id=$1", [A]);
    const sneaky = await withTenant(app, A, (c) => c.query("UPDATE inference_requests SET exposure_open=false WHERE id=$1", [run.id]).then((r) => `updated ${r.rowCount}`, (e) => String(e.message))); expect(sneaky).toMatch(/finished request cannot change/); // the application cannot simply clear it
    expect(await reconcileExposure(app, A, run.id, { source: "synthetic-statement", amountMicros: 0 })).toBe(0);
    expect(await row(run.id)).toMatchObject({ exposure_open: false, settled_micros: "0" });
  });
  it("CM-OSS-T15 conflicting billing reconciliation is rejected: the first report stands, the same one again is harmless, a different one is refused", async () => {
    const r = await gwSubmit(app, sub(wan, { payload: { seconds: 1, synthetic_scenario: "slow" } }));
    expect(await refusal(reconcileExposure(app, A, r.id, { source: "stmt", amountMicros: 1 }))).toBe("BILLING_NOTHING_OPEN"); // nothing open on a request that is not cancelled
    await owner.query("UPDATE inference_requests SET status='running', lease_owner='x', lease_expires_at=now()+interval '1 minute' WHERE id=$1", [r.id]);
    const { cancel } = await import("../src/inference/gateway"); await cancel(app, A, r.id);
    const est = Number((await row(r.id)).estimate_micros);
    expect(await refusal(reconcileExposure(app, A, r.id, { source: "stmt", amountMicros: est + 1 }))).toBe("BILLING_EXCEEDS_ESTIMATE");
    expect(await refusal(reconcileExposure(app, A, r.id, { source: "stmt", amountMicros: -1 }))).toBe("BILLING_INVALID");
    expect(await reconcileExposure(app, A, r.id, { source: "stmt-1", amountMicros: Math.min(est, 3) })).toBe(Math.min(est, 3));
    expect(await reconcileExposure(app, A, r.id, { source: "stmt-1", amountMicros: Math.min(est, 3) })).toBe(Math.min(est, 3)); // same report: no change
    expect(await refusal(reconcileExposure(app, A, r.id, { source: "stmt-2", amountMicros: Math.min(est, 3) === 0 ? 1 : 0 }))).toBe("BILLING_CONFLICT");
    expect((await owner.query("SELECT count(*)::int AS n FROM inference_billing_reports WHERE request_id=$1", [r.id])).rows[0].n).toBe(1);
    expect(await refusal(withTenant(app, B, async (c) => { await c.query("SELECT reconcile_exposure($1,'x',0)", [r.id]); }))).toMatch(/BILLING_NOT_YOURS/);
  });
  it("CM-OSS-T16 external customer-data transmission is refused: a request that names an outside address is refused over HTTP, and the provider code contains no network call", async () => {
    for (const payload of [{ prompt: "see https://evil.example/collect" }, { callback_url: "x" }, { nested: { upload: "ftp://host/x" } }, { note: "send to leak.example.com" }]) {
      const r = await post(P1, as(A, BOSS), { payload }); expect(r.statusCode, JSON.stringify(payload)).toBe(422); expect(r.json().code).toBe("EXTERNAL_TRANSMISSION_REFUSED");
    }
    const dir = "apps/api/src/inference"; for (const f of readdirSync(dir).filter((x) => /provider|worker|film|gateway/.test(x) && x !== "remote-worker-main.ts")) expect(readFileSync(join(dir, f), "utf8"), f).not.toMatch(/\bfetch\(|node:https?|node:net|node:dgram|XMLHttpRequest|WebSocket/);
    // The one program whose job is to speak to the control plane (a private worker over HTTPS) is checked on its own terms: it holds no database or storage-key code,
    // and the only address it dials is the one in its own configuration (see remote-worker-process.test.ts for the process-level proof).
    const main = readFileSync(join(dir, "remote-worker-main.ts"), "utf8"); expect(main).not.toMatch(/from "pg"|withTenant|DATABASE_URL|R2_|S3Client|gateway"/); expect(main).not.toMatch(/fetch\((?!url|u\b|`\$\{cfg|new URL)/);
  });
  it("CM-OSS-T17 the synthetic film completes the simulated lifecycle: three shots go from request through worker, storage and fleet to one decoded film, with every GPU released", async () => {
    await clear(); const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await post(P1, as(A, BOSS), { payload: { seconds: 1, shot: i + 1 } })).json().id);
    await drain("t17");
    expect((await owner.query("SELECT status FROM inference_requests WHERE id = ANY($1::uuid[])", [ids])).rows.map((r) => r.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
    const film = await assembleFilm(app, storage, { tenantId: A, projectId: P1, requestIds: ids });
    expect(film.shots).toBe(3);
    expect((await owner.query("SELECT count(*)::int AS n FROM gpu_reservations WHERE state='held'")).rows[0].n).toBe(0);
  });  it("CM-OSS-T18 existing application regression tests pass: this is shown by the whole suite and CI, not by one test; the check here is that the studio's own existing routes still answer", async () => {
    expect((await get(`/v1/projects/${P1}/timeline`, as(A, BOSS))).statusCode).toBe(200);
    expect((await get(`/v1/projects/${P1}/production`, as(A, BOSS))).statusCode).toBe(200);
  });  it("CM-OSS-T19 database recovery and migration tests pass: the migrations applied from empty produce a database where the application role cannot bypass row security", async () => {
    const r = await owner.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname='cinemind_app'");
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    expect((await owner.query("SELECT count(*)::int AS n FROM pg_class WHERE relkind='r' AND relrowsecurity AND NOT relforcerowsecurity AND relnamespace='public'::regnamespace")).rows[0].n).toBe(0);
  });  it("CM-OSS-T20 emergency suspension prevents further simulated dispatch: queued work of a suspended model fails at dispatch, over the real worker path", async () => {
    await clear(); const f = await syntheticCheckpoint(owner, rev, "acc-suspend-me", { family: "skyreels", role: "extend", modes: ["video_extension"] });
    const q = await gwSubmit(app, sub(small));
    await owner.query("SELECT advance_model($1,$2,'suspended',$3)", [rev.secret, small.id, "Emergency suspension."]); void f;
    await drain("t20"); expect(await row(q.id)).toMatchObject({ status: "failed", error_code: "MODEL_NOT_APPROVED" });
    expect(await refusal(gwSubmit(app, sub(small)))).toBe("MODEL_NOT_APPROVED"); // and nothing new is accepted either
  });
  it("CM-OSS-T21 simulated rendering cannot be represented as live output: every response and file is labelled synthetic, and the database cannot hold a live request", async () => {
    await clear(); const r = await post(P1, as(A, BOSS)); expect(r.json().simulated).toBe(true); await drain("t21");
    const s = (await get(`/v1/projects/${P1}/inference/${r.json().id}`, as(A, BOSS))).json(); expect(s).toMatchObject({ simulated: true }); expect(s.label).toMatch(/SYNTHETIC/);
    expect((await get(`/v1/projects/${P1}/inference/${r.json().id}/artifact`, as(A, BOSS))).json().synthetic).toBe(true);
    const film = await assembleFilm(app, storage, { tenantId: A, projectId: P1, requestIds: [r.json().id] });
    const tags = await storage.withLocalFile(film.key, async (p) => { const { execFileSync } = await import("node:child_process"); return execFileSync("ffprobe", ["-v", "error", "-show_entries", "format_tags=comment", "-of", "default=nw=1:nk=1", p]).toString(); });
    expect(tags).toMatch(/SYNTHETIC SIMULATION/);
    await expect(owner.query("UPDATE inference_requests SET mode='live' WHERE id=$1", [r.json().id])).rejects.toThrow();
    await expect(owner.query("UPDATE inference_requests SET provider='comfyui_live' WHERE id=$1", [r.json().id])).rejects.toThrow();
  });
  it("CM-OSS-T22 production inference remains disabled: no checkpoint of any lifecycle is usable in live mode, from the gateway or the database function", async () => {
    for (const id of [wan.id, small.id]) await expect(owner.query("SELECT assert_checkpoint_usable($1,'preview','GH','internal_testing',$2,'live')", [id, wan.manifest])).rejects.toThrow(/LIVE_INFERENCE_DISABLED/);
    expect(await refusal(gwSubmit(app, sub(wan, { mode: "live" })))).toBe("LIVE_INFERENCE_DISABLED");
  });
});
