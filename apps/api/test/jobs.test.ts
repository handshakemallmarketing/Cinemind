import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { claim, Crash, execute, heartbeat, LeaseLost, runOnce, type Opts } from "../src/gateway/jobs";
import { GUIDANCE } from "../src/policy";
import { reserve } from "../src/gateway/budget";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", ED = "00000000-0000-0000-0000-0000000000a2", LIM = "00000000-0000-0000-0000-0000000000a5", OB = "00000000-0000-0000-0000-0000000000b1";
const call = (m: "GET" | "POST" | "PUT", url: string, who = OWN, payload?: object, t = A) => srv.inject({ method: m, url, headers: { authorization: `Bearer test:${t}:${who}` }, payload });
let P: string, scene: string, beat: string, line: string, scriptV: { id: string; hash: string };
let n = 0;
const key = () => `test-key-${Date.now()}-${++n}-abcdef`;
const ver = async (lid: string) => (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no DESC LIMIT 1", [lid])).rows[0].id as string;
const ceiling = (v: number) => owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1,$2) ON CONFLICT (tenant_id) DO UPDATE SET ceiling_micros=excluded.ceiling_micros", [A, v]);
const W = (id: string, now: Date, extra: Partial<Opts> = {}): Opts => ({ workerId: id, now, ...extra });
// Each test drives only its own job, so jobs left waiting by other tests do not interfere.
const only = (jobId: string) => (id: string, now: Date, extra: Partial<Opts> = {}): Opts => ({ workerId: id, now, jobId, ...extra });
const at = (base: Date, s: number) => new Date(base.getTime() + s * 1000);
const job = async (id: string) => (await call("GET", `/v1/jobs/${id}`)).json();
const kinds = (j: { events: { kind: string }[] }) => j.events.map((e) => e.kind).filter((k) => k !== "heartbeat");
const budget = async () => (await call("GET", "/v1/budget")).json();
const rows = async (sql: string, p: unknown[] = []) => (await owner.query(sql, p)).rows;

// A take that is truly ready: approved screenplay, current context approval, current specification, snapshot.
async function readyTake(preCreative = false) {
  const shot = (await call("POST", `/v1/scenes/${scene}/shots`, OWN, { duration_frames: 48 })).json().shot_id as string;
  const c = (await call("POST", `/v1/shots/${shot}/production-contexts`, OWN, { shot_version_id: await ver(shot), input_version_ids: [scriptV.id], base_revision: 0 })).json();
  if (!preCreative) expect((await call("POST", `/v1/production-contexts/${c.id}/approvals`, OWN, { scope: "creative_review", decision: "APPROVED", context_hash: c.context_hash })).statusCode).toBe(201);
  const spec = await call("POST", `/v1/shots/${shot}/specs`, OWN, { context_id: c.id, base_revision: 0, narrative_purpose: "x", beat_element_id: beat, dialogue_element_ids: [line], character_ids: [], framing: { shot_size: "close_up", angle: "eye_level", movement: "static" } });
  expect(spec.statusCode, JSON.stringify(spec.json())).toBe(201);
  const take = await call("POST", `/v1/shots/${shot}/takes`, OWN, { spec_id: spec.json().id });
  expect(take.statusCode, JSON.stringify(take.json())).toBe(201);
  return { shot, take: take.json().id as string };
}
const mk = async (body: object = {}, t?: { take: string }) => { const x = t ?? (await readyTake()); return { x, r: await call("POST", `/v1/takes/${x.take}/jobs`, OWN, { idempotency_key: key(), ...body }) }; };

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner'),($1,$3,'editor'),($1,$4,'director'),($5,$6,'owner')", [A, OWN, ED, LIM, B, OB]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
  P = (await call("POST", "/v1/projects", OWN, { brief: "p" })).json().id;
  await call("POST", `/v1/projects/${P}/scripts`, OWN, { content: "words", base_revision: 0 });
  const script = (await owner.query("SELECT id FROM scripts WHERE project_id=$1", [P])).rows[0].id;
  scriptV = (await owner.query("SELECT id,hash FROM artifact_versions WHERE logical_id=$1 AND version_no=1", [script])).rows[0];
  expect((await call("POST", "/v1/approvals", OWN, { subject_version_id: scriptV.id, hash: scriptV.hash, decision: "APPROVED" })).statusCode).toBe(201);
  expect((await call("POST", `/v1/projects/${P}/screenplay/revisions`, OWN, { base_revision: 0, scenes: [{ heading: "INT. OFFICE", beats: [{ purpose: "talk", dialogue: [{ speaker: "Clerk", text: "Hello." }] }] }] })).statusCode).toBe(201);
  const t = (await call("GET", `/v1/projects/${P}/screenplay`)).json().scenes[0];
  scene = t.scene_id; beat = t.beats[0].id; line = t.beats[0].dialogue[0].id;
  expect((await call("PUT", `/v1/scenes/${scene}/timing`, OWN, { story_time: 1, edit_position: 1 })).statusCode).toBe(200);
  expect((await call("POST", `/v1/scenes/${scene}/continuity/snapshots`, OWN)).statusCode).toBe(201);
});
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

describe("simulated gateway: nothing live, nothing paid", () => {
  it("shows one simulated provider, no live providers and a zero ceiling", async () => {
    const p = (await call("GET", "/v1/gateway/providers")).json();
    expect(p.live_providers_enabled).toBe(0);
    expect(p.providers).toEqual([expect.objectContaining({ provider: "simulated", simulated: true, live: false })]);
    expect(await call("GET", "/v1/budget").then((r) => r.json())).toMatchObject({ ceiling_micros: 0, committed_micros: 0, reserved_micros: 0, available_micros: 0 });
  });

  it("refuses to start a job until the shot is ready, saying who must fix what", async () => {
    const x = await readyTake(true);   // no creative approval yet
    const r = await call("POST", `/v1/takes/${x.take}/jobs`, OWN, { idempotency_key: key() });
    expect(r.statusCode).toBe(409); expect(r.json().code).toBe("NOT_READY");
    expect(r.json().blockers.map((b: { code: string }) => b.code)).toContain("CREATIVE_REVIEW_MISSING");
    expect(r.json().blockers.every((b: { responsible_party: string; corrective_action: string }) => b.responsible_party && b.corrective_action)).toBe(true);
    for (const b of r.json().blockers) expect(GUIDANCE[b.code], b.code).toBeTruthy();
    expect(await rows("SELECT 1 FROM gen_jobs WHERE take_id=$1", [x.take])).toHaveLength(0);
  });

  it("creates one labelled job per take, replays the same request, and refuses a second", async () => {
    const x = await readyTake(); const k = key();
    const r = await call("POST", `/v1/takes/${x.take}/jobs`, OWN, { idempotency_key: k });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
    const j = r.json().job;
    expect(j).toMatchObject({ status: "queued", provider: "simulated", simulated: true, quote_micros: 0, attempts: 0, label: expect.stringMatching(/^SIMULATED/) });
    const again = await call("POST", `/v1/takes/${x.take}/jobs`, OWN, { idempotency_key: k });
    expect(again.statusCode).toBe(200); expect(again.json().replayed).toBe(true); expect(again.json().job.id).toBe(j.id);
    const other = await call("POST", `/v1/takes/${x.take}/jobs`, OWN, { idempotency_key: key() });
    expect(other.statusCode).toBe(409); expect(other.json().code).toBe("JOB_EXISTS"); expect(other.json().job_id).toBe(j.id);
    const y = await readyTake();
    expect((await call("POST", `/v1/takes/${y.take}/jobs`, OWN, { idempotency_key: k })).json().code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await rows("SELECT 1 FROM gen_jobs WHERE take_id=$1", [x.take])).toHaveLength(1);
  });

  it("lists every shot of the project with its newest specification and each take's job state, for the studio board", async () => {
    const x = await readyTake(); const j = (await call("POST", `/v1/takes/${x.take}/jobs`, OWN, { idempotency_key: key() })).json().job;
    await runOnce(app, A, only(j.id)("board", new Date()));
    const board = (await call("GET", `/v1/projects/${P}/shots`)).json();
    const mine = board.shots.find((s: { shot_id: string }) => s.shot_id === x.shot);
    expect(mine).toMatchObject({ scene_id: scene, duration_frames: 48, spec: { revision: 1, narrative_purpose: "x" } });
    expect(mine.takes).toEqual([{ id: x.take, take_no: 1, status: "planned", job: { id: j.id, status: "succeeded", attempts: 1, max_attempts: 3, simulated: true, last_error: null } }]);
    const bare = (await call("POST", `/v1/scenes/${scene}/shots`, OWN, { duration_frames: 24 })).json().shot_id;
    expect(board.shots.length).toBeGreaterThan(0);
    expect((await call("GET", `/v1/projects/${P}/shots`)).json().shots.find((s: { shot_id: string }) => s.shot_id === bare)).toMatchObject({ spec: null, takes: [] });
    expect((await call("GET", `/v1/projects/${P}/shots`, OB, undefined, B)).statusCode).toBe(404);
    expect((await call("GET", `/v1/projects/${P}/shots`, "00000000-0000-0000-0000-0000000000ff")).statusCode).toBe(403);
  });

  it("runs a job to a labelled simulated output with one settled record and a visible history", async () => {
    const { r } = await mk(); const id = r.json().job.id; const t0 = new Date(); const W = only(id);
    expect(await runOnce(app, A, W("w1", t0))).toEqual({ job_id: id, result: "succeeded" });
    expect(await runOnce(app, A, W("w1", at(t0, 5)))).toBeNull();
    const j = await job(id);
    expect(j.status).toBe("succeeded"); expect(j.attempts).toBe(1);
    expect(j.output.descriptor).toMatchObject({ simulated: true, provider: "simulated", media: null }); expect(j.output.descriptor.label).toMatch(/^SIMULATED/);
    expect(kinds(j)).toEqual(["created", "claimed", "submitted", "succeeded"]);
    expect(j.spend.map((s: { kind: string }) => s.kind).sort()).toEqual(["authorization", "charge", "quote", "release", "reservation"]);
  });
});

describe("spending can never be switched on from here", () => {
  it("refuses any paid job at the default zero ceiling, and any unknown or nonsense cost", async () => {
    await ceiling(0);
    const paid = await mk({ sim_cost_micros: 5_000_000 });
    expect(paid.r.statusCode).toBe(409); expect(paid.r.json()).toMatchObject({ code: "BUDGET_EXCEEDED", ceiling_micros: 0, requested_micros: 5_000_000 });
    const unknown = await mk({ unknown_cost: true }, paid.x);
    expect(unknown.r.statusCode).toBe(409); expect(unknown.r.json().code).toBe("COST_UNKNOWN");
    for (const bad of [-1, 1.5, "5", 1e300, Number.MAX_SAFE_INTEGER + 2, null]) {
      const r = await call("POST", `/v1/takes/${paid.x.take}/jobs`, OWN, { idempotency_key: key(), sim_cost_micros: bad });
      expect(r.statusCode, String(bad)).toBe(422);
    }
    expect(await rows("SELECT 1 FROM gen_jobs WHERE take_id=$1", [paid.x.take])).toHaveLength(0);
    expect(await rows("SELECT 1 FROM spend_entries WHERE amount_micros > 0")).toHaveLength(0);
  });

  it("counts reservations and unresolved exposure against the ceiling, even under concurrent requests", async () => {
    await ceiling(10_000_000);
    const a = await readyTake(), b = await readyTake();
    const both = await Promise.all([a, b].map((x) => call("POST", `/v1/takes/${x.take}/jobs`, OWN, { idempotency_key: key(), sim_cost_micros: 6_000_000 })));
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect(both.find((r) => r.statusCode === 409)!.json().code).toBe("BUDGET_EXCEEDED");
    expect(await call("GET", "/v1/budget").then((r) => r.json())).toMatchObject({ ceiling_micros: 10_000_000, reserved_micros: 6_000_000, committed_micros: 0, available_micros: 4_000_000 });
    await ceiling(0);
    // Lowering the ceiling under what is already reserved leaves nothing available and refuses all new paid work.
    expect((await call("GET", "/v1/budget")).json().available_micros).toBe(0);
    expect((await mk({ sim_cost_micros: 1 })).r.json().code).toBe("BUDGET_EXCEEDED");
    // Free the reservation so later tests start clean.
    const jobId = (await rows("SELECT id FROM gen_jobs WHERE quote_micros=6000000"))[0].id;
    expect((await call("POST", `/v1/jobs/${jobId}/cancel`, OWN)).statusCode).toBe(200);
    expect((await call("GET", "/v1/budget")).json().reserved_micros).toBe(0);
  });

  it("makes a second reservation wait for the first, so two requests cannot both fit under one ceiling", async () => {
    const b0 = await (await call("GET", "/v1/budget")).json();
    await ceiling(b0.committed_micros + b0.reserved_micros + 10_000_000);
    const rowFor = async () => {
      const x = await readyTake();
      return (await owner.query("INSERT INTO gen_jobs(tenant_id,project_id,shot_id,take_id,spec_id,context_id,provider,idempotency_key,dispatch_key,created_by) SELECT tenant_id,project_id,shot_id,id,spec_id,spec_id,'simulated',$2,$3,created_by FROM takes WHERE id=$1 RETURNING id", [x.take, key(), `dk-${key()}`])).rows[0].id as string;
    };
    const [j1, j2] = [await rowFor(), await rowFor()];
    const open = async () => { const c = await app.connect(); await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]); return c; };
    const c1 = await open(), c2 = await open();
    try {
      await reserve(c1, j1, 6_000_000);                       // first request holds the lock, not yet committed
      let finished = false;
      const second = reserve(c2, j2, 6_000_000).then(() => "reserved", (e) => e.code as string).finally(() => { finished = true; });
      await new Promise((r) => setTimeout(r, 400));
      expect(finished).toBe(false);                           // it is waiting, not racing
      await c1.query("COMMIT");
      expect(await second).toBe("BUDGET_EXCEEDED");          // and when it looks, the first reservation is counted
    } finally { await c1.query("ROLLBACK").catch(() => {}); await c2.query("ROLLBACK"); c1.release(); c2.release(); }
    await owner.query("DELETE FROM spend_entries WHERE job_id = ANY($1::uuid[])", [[j1, j2]]);
    await ceiling(0);
  });

  it("gives the application's database role no way to raise the ceiling or name a live provider", async () => {
    const c = await app.connect();
    try {
      await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      for (const sql of ["INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES (current_setting('app.tenant_id')::uuid, 999999999)", "UPDATE spend_ceilings SET ceiling_micros=999999999", "UPDATE gen_jobs SET provider='openai'", "UPDATE gen_jobs SET quote_micros=0", "DELETE FROM spend_entries", "UPDATE spend_entries SET amount_micros=0", "DELETE FROM job_events"]) {
        await c.query("SAVEPOINT s"); await expect(c.query(sql), sql).rejects.toThrow(/permission denied/); await c.query("ROLLBACK TO s");
      }
    } finally { await c.query("ROLLBACK"); c.release(); }
    const x = await readyTake();
    await expect(owner.query("INSERT INTO gen_jobs(tenant_id,project_id,shot_id,take_id,spec_id,context_id,provider,idempotency_key,dispatch_key,created_by) SELECT tenant_id,project_id,shot_id,id,spec_id,spec_id,'runway','abcdefgh12','dk-live',created_by FROM takes WHERE id=$1", [x.take])).rejects.toThrow(/check/);
  });
});

describe("durable execution", () => {
  it("retries a confirmed failure with a fresh dispatch identity, after a wait, and charges once", async () => {
    await ceiling(10_000_000);
    const { r } = await mk({ scenario: "fail_once", sim_cost_micros: 2_000_000 }); const id = r.json().job.id; const t0 = new Date(); const W = only(id);
    expect((await runOnce(app, A, W("w", t0)))!.result).toBe("retry_or_dead");
    expect((await job(id)).status).toBe("queued");
    expect(await runOnce(app, A, W("w", at(t0, 1)))).toBeNull();          // still waiting out the backoff
    expect((await runOnce(app, A, W("w", at(t0, 5))))!.result).toBe("succeeded");
    const j = await job(id);
    expect(j.attempts).toBe(2);
    expect(kinds(j)).toEqual(["created", "claimed", "submitted", "retry_scheduled", "claimed", "submitted", "succeeded"]);
    expect(await rows("SELECT 1 FROM spend_entries WHERE job_id=$1 AND kind='charge'", [id])).toHaveLength(1);
    expect(await rows("SELECT dispatch_key FROM sim_provider_runs WHERE dispatch_key LIKE $1", [`${(await rows("SELECT dispatch_key FROM gen_jobs WHERE id=$1", [id]))[0].dispatch_key}%`])).toHaveLength(2);
    expect((await call("GET", "/v1/budget")).json()).toMatchObject({ committed_micros: 2_000_000, reserved_micros: 0 });
  });

  it("dead-letters a job after its attempts run out, releasing the reservation when the failure was confirmed", async () => {
    const { r } = await mk({ scenario: "always_fail", sim_cost_micros: 1_000_000 }); const id = r.json().job.id; const t0 = new Date(); const W = only(id);
    for (const s of [0, 5, 20]) await runOnce(app, A, W("w", at(t0, s)));
    const j = await job(id);
    expect(j.status).toBe("dead"); expect(j.attempts).toBe(3); expect(j.output).toBeNull();
    expect(j.events.at(-1)).toMatchObject({ kind: "dead_lettered", detail: expect.objectContaining({ unresolved: false }) });
    expect(await rows("SELECT amount_micros::int a FROM spend_entries WHERE job_id=$1 AND kind IN ('charge','release') ORDER BY kind", [id])).toEqual([{ a: 0 }, { a: 1_000_000 }]);
    expect(await runOnce(app, A, W("w", at(t0, 500)))).toBeNull();
  });

  it("recovers after the process stops mid-job: the same provider run is reused and nothing is paid twice", async () => {
    const { r } = await mk({ sim_cost_micros: 1_000_000 }); const id = r.json().job.id; const t0 = new Date(); const W = only(id);
    await expect(runOnce(app, A, W("crashy", t0, { crashAfter: "submit" }))).rejects.toThrow(Crash);
    expect((await job(id)).status).toBe("leased");
    expect(await runOnce(app, A, W("other", at(t0, 10)))).toBeNull();                       // lease still held
    expect((await runOnce(app, A, W("other", at(t0, 40))))!.result).toBe("succeeded");      // lease expired, taken over
    const j = await job(id);
    expect(kinds(j)).toEqual(["created", "claimed", "reclaimed", "submitted", "succeeded"]);
    expect(await rows("SELECT 1 FROM sim_provider_runs WHERE dispatch_key LIKE $1", [`${(await rows("SELECT dispatch_key FROM gen_jobs WHERE id=$1", [id]))[0].dispatch_key}%`])).toHaveLength(1);
    expect(await rows("SELECT 1 FROM spend_entries WHERE job_id=$1 AND kind='charge'", [id])).toHaveLength(1);
    expect(await rows("SELECT 1 FROM job_outputs WHERE job_id=$1", [id])).toHaveLength(1);
  });

  it("stops a slow worker whose lease was taken: its late writes are refused", async () => {
    const { r } = await mk({ sim_cost_micros: 1_000_000 }); const id = r.json().job.id; const t0 = new Date(); const W = only(id);
    const a = (await claim(app, A, W("slow", t0)))!;
    const b = (await claim(app, A, W("fast", at(t0, 40))))!;
    expect(b.fence).toBe(a.fence + 1); expect(b.job.id).toBe(id);
    await expect(execute(app, A, a, W("slow", at(t0, 41)))).rejects.toThrow(LeaseLost);
    await expect(heartbeat(app, A, a.job, a.fence, W("slow", at(t0, 41)))).rejects.toThrow(LeaseLost);
    expect(await rows("SELECT 1 FROM job_outputs WHERE job_id=$1", [id])).toHaveLength(0);
    expect(await rows("SELECT 1 FROM spend_entries WHERE job_id=$1 AND kind='charge'", [id])).toHaveLength(0);
    expect(await execute(app, A, b, W("fast", at(t0, 41)))).toBe("succeeded");
    expect(await rows("SELECT 1 FROM spend_entries WHERE job_id=$1 AND kind='charge'", [id])).toHaveLength(1);
    expect(await rows("SELECT 1 FROM job_outputs WHERE job_id=$1", [id])).toHaveLength(1);
  });

  it("keeps a job while its worker sends heartbeats", async () => {
    const { r } = await mk(); const t0 = new Date(); const W = only(r.json().job.id);
    const a = (await claim(app, A, W("steady", t0)))!;
    await heartbeat(app, A, a.job, a.fence, W("steady", at(t0, 20)));
    expect(await claim(app, A, W("rival", at(t0, 35)))).toBeNull();
    expect((await claim(app, A, W("rival", at(t0, 55))))!.job.id).toBe(r.json().job.id);
  });

  it("holds money for a job whose outcome is unknown until reconciliation settles it", async () => {
    const { r } = await mk({ scenario: "lose_result", sim_cost_micros: 3_000_000 }); const id = r.json().job.id; const t0 = new Date(); const W = only(id);
    const b0 = await budget();
    for (const s of [0, 5, 20]) await runOnce(app, A, W("w", at(t0, s)));
    expect((await job(id)).status).toBe("dead");
    expect((await job(id)).events.at(-1).detail).toMatchObject({ unresolved: true });
    expect(await budget()).toMatchObject({ reserved_micros: b0.reserved_micros, committed_micros: b0.committed_micros });
    const done = await call("POST", `/v1/jobs/${id}/reconcile`, OWN);
    expect(done.statusCode, JSON.stringify(done.json())).toBe(200);
    expect(done.json()).toMatchObject({ resolved: true, state: "succeeded" });
    expect(done.json().job).toMatchObject({ status: "succeeded", output: expect.objectContaining({ output_hash: expect.any(String) }) });
    expect(await budget()).toMatchObject({ reserved_micros: b0.reserved_micros - 3_000_000, committed_micros: b0.committed_micros + 3_000_000 });
    expect((await call("POST", `/v1/jobs/${id}/reconcile`, OWN)).statusCode).toBe(409);
  });

  it("cancels a waiting job, frees its reservation and cuts off a worker that still holds it", async () => {
    const { r } = await mk({ sim_cost_micros: 1_000_000 }); const id = r.json().job.id; const t0 = new Date(); const W = only(id);
    const before = (await call("GET", "/v1/budget")).json().reserved_micros;
    const held = (await claim(app, A, W("w", t0)))!;
    const c = await call("POST", `/v1/jobs/${id}/cancel`, OWN);
    expect(c.statusCode).toBe(200); expect(c.json().status).toBe("cancelled");
    expect((await call("GET", "/v1/budget")).json().reserved_micros).toBe(before - 1_000_000);
    await expect(execute(app, A, held, W("w", at(t0, 1)))).rejects.toThrow(LeaseLost);
    expect((await call("POST", `/v1/jobs/${id}/cancel`, OWN)).json().code).toBe("NOT_CANCELLABLE");
  });

  it("cancels a job whose worker stopped before saving the provider handle, cancelling the provider's run too", async () => {
    // Codex review of 54dc936: with no handle on record the cancel used to skip the provider and free the money.
    const { r } = await mk({ sim_cost_micros: 1_000_000 }); const id = r.json().job.id; const t0 = new Date(); const W = only(id);
    await expect(runOnce(app, A, W("crashy", t0, { crashAfter: "submit" }))).rejects.toThrow(Crash);
    const dk = (await rows("SELECT dispatch_key FROM gen_jobs WHERE id=$1", [id]))[0].dispatch_key;
    expect((await rows("SELECT provider_handle FROM gen_jobs WHERE id=$1", [id]))[0].provider_handle).toBeNull();
    expect((await rows("SELECT state FROM sim_provider_runs WHERE dispatch_key=$1", [dk]))[0].state).toBe("accepted");
    expect((await call("POST", `/v1/jobs/${id}/cancel`, OWN)).statusCode).toBe(200);
    expect((await rows("SELECT state FROM sim_provider_runs WHERE dispatch_key=$1", [dk]))[0].state).toBe("cancelled");
    expect(await rows("SELECT 1 FROM spend_entries WHERE job_id=$1 AND kind='charge' AND amount_micros=0", [id])).toHaveLength(1);
    // If the provider had already finished, cancelling is refused and the money stays held.
    const two = await mk({ sim_cost_micros: 1_000_000 }); const id2 = two.r.json().job.id;
    await expect(runOnce(app, A, only(id2)("crashy", new Date(), { crashAfter: "submit" }))).rejects.toThrow(Crash);
    await owner.query("UPDATE sim_provider_runs SET state='succeeded', output_hash=repeat('a',64) WHERE dispatch_key=(SELECT dispatch_key FROM gen_jobs WHERE id=$1)", [id2]);
    const late = await call("POST", `/v1/jobs/${id2}/cancel`, OWN);
    expect(late.statusCode).toBe(409); expect(late.json().code).toBe("TOO_LATE");
    expect((await job(id2)).status).toBe("leased");
    expect(await rows("SELECT 1 FROM spend_entries WHERE job_id=$1 AND kind IN ('charge','release')", [id2])).toHaveLength(0);
  });

  it("starts no provider work for a worker that was cancelled or lost its lease", async () => {
    const runsFor = async (id: string) => (await rows("SELECT 1 FROM sim_provider_runs WHERE dispatch_key LIKE (SELECT dispatch_key FROM gen_jobs WHERE id=$1) || '%'", [id])).length;
    const a1 = await mk(); const id1 = a1.r.json().job.id; const t0 = new Date(); const W1 = only(id1);
    const held = (await claim(app, A, W1("w", t0)))!;
    expect((await call("POST", `/v1/jobs/${id1}/cancel`, OWN)).statusCode).toBe(200);
    await expect(execute(app, A, held, W1("w", at(t0, 1)))).rejects.toThrow(LeaseLost);
    expect(await runsFor(id1)).toBe(0);
    const a2 = await mk(); const id2 = a2.r.json().job.id; const W2 = only(id2); const t1 = new Date();
    const slow = (await claim(app, A, W2("slow", t1)))!; await claim(app, A, W2("fast", at(t1, 40)));
    await expect(execute(app, A, slow, W2("slow", at(t1, 41)))).rejects.toThrow(LeaseLost);
    expect(await runsFor(id2)).toBe(0);
  });

  it("enforces legal job states and one charge per job in the database", async () => {
    const done = (await rows("SELECT id, fence FROM gen_jobs WHERE status='succeeded' LIMIT 1"))[0];
    await expect(owner.query("UPDATE gen_jobs SET status='queued' WHERE id=$1", [done.id])).rejects.toThrow(/cannot become/);
    await expect(owner.query("UPDATE gen_jobs SET fence=0 WHERE id=$1", [done.id])).rejects.toThrow(/fence/);
    await expect(owner.query("UPDATE gen_jobs SET last_error='x' WHERE id=$1", [done.id])).rejects.toThrow(/finished job/);
    await expect(owner.query("INSERT INTO spend_entries(tenant_id,job_id,kind,amount_micros) VALUES ($1,$2,'charge',1)", [A, done.id])).rejects.toThrow(/duplicate/);
    await expect(owner.query("INSERT INTO spend_entries(tenant_id,job_id,kind,amount_micros) VALUES ($1,$2,'reservation',NULL)", [A, done.id])).rejects.toThrow(/check/);
    await expect(owner.query("UPDATE job_outputs SET simulated=false")).rejects.toThrow(/check/);
  });
});

describe("who may see and run jobs", () => {
  it("lets editors look but not start or cancel, and hides jobs from other projects and companies", async () => {
    const x = await readyTake(); const r = await call("POST", `/v1/takes/${x.take}/jobs`, OWN, { idempotency_key: key() });
    const id = r.json().job.id;
    expect((await call("POST", `/v1/takes/${(await readyTake()).take}/jobs`, ED, { idempotency_key: key() })).statusCode).toBe(403);
    expect((await call("GET", `/v1/jobs/${id}`, ED)).statusCode).toBe(200);
    expect((await call("GET", `/v1/shots/${x.shot}/jobs`, ED)).json()).toHaveLength(1);
    expect((await call("POST", `/v1/jobs/${id}/cancel`, ED)).statusCode).toBe(403);
    await call("PUT", `/v1/members/${LIM}/project-access`, OWN, { scope: "assigned", project_ids: [] });
    expect((await call("GET", `/v1/jobs/${id}`, LIM)).statusCode).toBe(404);
    expect((await call("POST", `/v1/takes/${x.take}/jobs`, LIM, { idempotency_key: key() })).statusCode).toBe(404);
    expect((await call("GET", `/v1/jobs/${id}`, OB, undefined, B)).statusCode).toBe(404);
    expect((await call("POST", `/v1/takes/${x.take}/jobs`, OB, { idempotency_key: key() }, B)).statusCode).toBe(404);
  });
});
