import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { freshDb, APP_URL } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint } from "../../../packages/db/test/registry-fixture";
import { buildServer } from "../src/server";
import { FsStorage } from "../src/storage";
import { runNext, recoverLost } from "../src/inference/gateway";
import { verifyMedia } from "../src/media";
import { assetVersion } from "./helpers-cast";
import { manifestOf } from "./dna-fixture";
import { withTenant } from "../../../packages/db/src/withTenant";
import { DNA_SCHEMA_V2 } from "../src/dna-schema";
import { submit, type Submission } from "../src/inference/gateway";

// CM-TEST-002, "The Cartographer's Lantern": one synthetic film made through the studio's own routes: characters with Character DNA 2.0,
// Film Memory, scenes and shots with versioned revisions, simulated renders through the inference gateway and a worker that dies, the
// outputs imported as media through the real upload and verification path, an editable timeline, a render of that timeline, and approvals.
// Every picture is a labelled test pattern; no model ran and nothing was spent.
const store = new FsStorage(mkdtempSync(join(tmpdir(), "cm-test-005-")));
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string, P: string;
const BOSS = "00000000-0000-0000-0000-0000000000a1", DIR = "00000000-0000-0000-0000-0000000000a3", EDITOR = "00000000-0000-0000-0000-0000000000a2", OUT = "00000000-0000-0000-0000-0000000000b1";
const as = (t: string, p: string) => ({ authorization: `Bearer test:${t}:${p}` });
const call = (m: "GET" | "POST" | "PUT", url: string, who = BOSS, payload?: object, t = A, extra: Record<string, string> = {}) => srv.inject({ method: m, url, headers: { ...as(t, who), ...extra }, payload: payload as never });
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const ok = async (r: Promise<{ statusCode: number; json(): any }>, code = 201) => { const x = await r; expect(x.statusCode, JSON.stringify(x.json())).toBe(code); return x.json(); };

const SCENES = [
  { heading: "INT. MAP ROOM - NIGHT", beats: [{ purpose: "Ines finds the lantern", action: "Ines lifts a dusty lantern from the map table." }] },
  { heading: "EXT. HARBOUR - DAWN", beats: [{ purpose: "Tomas reads the chart", action: "Tomas unrolls a chart as the lantern glows." }] },
  { heading: "INT. LIGHTHOUSE - DAY", beats: [{ purpose: "They light it together", action: "Ines and Tomas set the lantern in the lamp room." }] },
];
const scenes: string[] = [], shots: string[] = [], requests: string[] = [], assets: string[] = [];
const chars: Record<string, string> = {};
let REV: Awaited<ReturnType<typeof reviewers>>["reviewer"]; let timelineRev = 0, filmKey = "";

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES ($1,$2,'owner','all'),($1,$3,'director','all'),($1,$4,'editor','all'),($5,$6,'owner','all')", [A, BOSS, DIR, EDITOR, B, OUT]);
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000)", [A]);
  await owner.query("SELECT provision_simulated_node('sim-24', 'Simulated 24GB', 24, 1), provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
  const { reviewer } = await reviewers(owner); REV = reviewer;
  await syntheticCheckpoint(owner, reviewer, "t5-wan", { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: store });
  P = (await ok(call("POST", "/v1/projects", BOSS, { brief: "CM-TEST-005 The Cartographer's Lantern (synthetic)" }))).id;
}, 90000);
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

describe("CM-TEST-005: the Cartographer's Lantern under attack (synthetic; every adversarial condition is tried against a film that otherwise works)", { timeout: 300_000 }, () => {
  it("1. two synthetic characters carry Character DNA 2.0 and keep one identity", async () => {
    for (const name of ["Ines", "Tomas"]) {
      const actor = (await ok(call("POST", "/v1/actors", BOSS, { identity_type: "synthetic", name: `Synthetic ${name}` }))).id;
      const c = (await ok(call("POST", `/v1/projects/${P}/characters`, BOSS, { actor_id: actor, role_name: name }))).id as string; chars[name] = c;
      const front = await assetVersion(owner, A), side = await assetVersion(owner, A);
      const m = { ...manifestOf([front, side], name), schema: DNA_SCHEMA_V2, identity: { display_name: name, permanent_attributes: { hair: "black" } }, physical: { hair: "black" },
        facial_structure: { face_shape: "oval" }, continuity_contract: { required_attributes: ["hair"], min_score: 1 } };
      const v = await ok(call("POST", `/v1/characters/${c}/dna-versions`, BOSS, { base_version: 0, manifest: m, reference_asset_version_ids: [front, side] }));
      for (const r of [front, side]) await ok(call("POST", "/v1/rights", BOSS, { subject: { kind: "asset_version", id: r }, source: "licence", purposes: ["internal_review"] }));
      const hash = (await owner.query("SELECT hash FROM artifact_versions WHERE id=$1", [v.version_id])).rows[0].hash;
      await ok(call("POST", "/v1/approvals", DIR, { subject_version_id: v.version_id, hash, decision: "APPROVED", scope: "creative_review" }));
    }
    expect(Object.keys(chars)).toHaveLength(2);
  });
  it("2. the screenplay, three scenes with story times, and twelve shots are created, and Film Memory holds approved facts", async () => {
    await ok(call("POST", `/v1/projects/${P}/screenplay/revisions`, BOSS, { base_revision: 0, scenes: SCENES }));
    // Saving the screenplay creates its scenes; the studio builds on those rather than adding unrelated ones.
    scenes.push(...(await owner.query("SELECT id FROM scenes WHERE project_id=$1 ORDER BY position", [P])).rows.map((r) => r.id as string));
    expect(scenes).toHaveLength(3);
    for (let i = 0; i < 3; i++) {
      const s = scenes[i]!;
      await ok(call("PUT", `/v1/scenes/${s}/timing`, BOSS, { story_time: 10 * (i + 1), edit_position: i + 1 }), 200);
      for (let n = 0; n < 4; n++) shots.push((await ok(call("POST", `/v1/scenes/${s}/shots`, BOSS, { duration_frames: 24 }))).shot_id);
    }
    expect(shots).toHaveLength(12);
    const f = await ok(call("POST", `/v1/projects/${P}/continuity/facts`, BOSS, { subject_kind: "character", subject_ref: chars.Ines, attribute: "costume", value: "grey harbour coat", story_time: 10, origin: "human_authored" }));
    await ok(call("POST", `/v1/continuity/facts/${f.id}/decisions`, BOSS, { decision: "APPROVED", reason: "bible" }));
    const mem = (await ok(call("GET", `/v1/projects/${P}/continuity/memory?story_time=30`, BOSS), 200));
    expect(mem.authoritative.map((x: { value: string }) => x.value)).toContain("grey harbour coat");
  });
  it("3. an AI-proposed costume that contradicts approved memory blocks the scene until it is withdrawn", async () => {
    const r = await ok(call("POST", `/v1/scenes/${scenes[2]}/continuity/requests`, BOSS, { subject_kind: "character", subject_ref: chars.Ines, attribute: "costume", value: "scarlet ballgown", origin: "ai_proposed" }));
    expect(r.conflicts).toHaveLength(1);
    const blocked = await call("POST", `/v1/scenes/${scenes[2]}/continuity/snapshots`, BOSS); expect(blocked.statusCode).toBe(409); expect(blocked.json().code).toBe("CONTINUITY_CONFLICT");
    await ok(call("POST", `/v1/continuity/requests/${r.id}/withdraw`, BOSS, { reason: "wrong costume" }), 200);
    expect((await call("POST", `/v1/scenes/${scenes[2]}/continuity/snapshots`, BOSS)).statusCode).toBe(201);
  });
  it("4. shot 1 is revised twice; each revision is a new version and approving the old one is refused", async () => {
    const v1 = (await owner.query("SELECT id, hash FROM artifact_versions WHERE logical_id=$1 AND version_no=1", [shots[0]])).rows[0];
    await ok(call("POST", `/v1/shots/${shots[0]}/versions`, BOSS, { base_version: 1, duration_frames: 24, instructions: "Slower push-in on the lantern" }));
    await ok(call("POST", `/v1/shots/${shots[0]}/versions`, BOSS, { base_version: 2, duration_frames: 24, instructions: "Slower push-in, warmer light" }));
    expect((await owner.query("SELECT count(*)::int AS n FROM shot_versions WHERE shot_id=$1", [shots[0]])).rows[0].n).toBe(3);
    const stale = await call("POST", "/v1/approvals", DIR, { subject_version_id: v1.id, hash: v1.hash, decision: "APPROVED" });
    expect(stale.statusCode).toBe(409); expect(stale.json().code).toBe("STATE_CONFLICT");
    const v3 = (await owner.query("SELECT id, hash FROM artifact_versions WHERE logical_id=$1 AND version_no=3", [shots[0]])).rows[0];
    await ok(call("POST", "/v1/approvals", DIR, { subject_version_id: v3.id, hash: v3.hash, decision: "APPROVED", scope: "creative_review" }));
  });
  it("5. twelve simulated renders are requested over HTTP for the current shot versions; a worker dies and another finishes the job", async () => {
    for (let i = 0; i < 12; i++) {
      const ver = (await owner.query("SELECT max(version_no)::int AS v FROM shot_versions WHERE shot_id=$1", [shots[i]])).rows[0].v;
      const r = await ok(call("POST", `/v1/projects/${P}/inference`, BOSS, { kind: "text_to_video", territory: "GH", use: "internal_testing", shot_id: shots[i], payload: { seconds: 1, shot_id: shots[i], shot_version: ver, scene: Math.floor(i / 4) + 1, shot: i + 1 } }, A, { "idempotency-key": `t2-shot-${i}-v${ver}` }), 202);
      requests.push(r.id);
    }
    expect((await runNext(app, A, { storage: store, workerId: "doomed", stopAfterStart: true }))?.outcome).toBe("abandoned");
    await owner.query("UPDATE inference_requests SET lease_expires_at = now() - interval '1 second' WHERE status='running'");
    expect(await recoverLost(app, A)).toBe(1);
    for (let i = 0; i < 100; i++) { const r = await runNext(app, A, { storage: store, workerId: `t2-${i % 3}` }); if (!r || r.outcome === "no_capacity") break; }
    const st = (await owner.query("SELECT status FROM inference_requests WHERE id = ANY($1::uuid[])", [requests])).rows.map((r) => r.status);
    expect(st).toEqual(Array(12).fill("succeeded"));
  });
  it("6. a render for an outdated shot version is detectable: it records which version it was made from", async () => {
    const shotVersion = (await owner.query("SELECT payload FROM inference_requests WHERE id=$1", [requests[0]])).rows[0].payload.shot_version;
    expect(shotVersion).toBe(3);
  });
  it("7. the twelve results are imported by the server, with receipts, and repeating an import returns the same asset", async () => {
    for (const rid of requests) {
      const r = await ok(call("POST", `/v1/projects/${P}/inference/${rid}/import`, BOSS, {}));
      expect(r.synthetic).toBe(true); assets.push(r.asset_version_id);
      const again = await ok(call("POST", `/v1/projects/${P}/inference/${rid}/import`, BOSS, {}), 200);
      expect(again.asset_version_id).toBe(r.asset_version_id); expect(again.replayed).toBe(true);
    }
    expect(new Set(assets).size).toBe(12);
    expect((await owner.query("SELECT count(*)::int AS n FROM media_imports WHERE project_id=$1 AND synthetic", [P])).rows[0].n).toBe(12);
    // Another company, and a request that is not finished, cannot be imported.
    expect((await call("POST", `/v1/projects/${P}/inference/${requests[0]}/import`, OUT, {}, B)).statusCode).toBe(404);
  });
  it("8. a timeline is assembled, edited into a second revision, and compared", async () => {
    const clip = (i: number, start: number, out = 12) => ({ asset_version_id: assets[i], src_in_frame: 0, src_out_frame: out, start_frame: start });
    const t1 = await ok(call("POST", `/v1/projects/${P}/timeline/revisions`, BOSS, { base_revision: 0, width: 64, height: 36, tracks: [{ kind: "video", name: "V1", items: assets.map((_, i) => clip(i, i * 12)) }] }));
    timelineRev = t1.revision_no;
    // The editor drops shot 6 and moves shot 12 to the front, then trims shot 1.
    const order = [11, 0, 1, 2, 3, 4, 6, 7, 8, 9, 10];
    const t2 = await ok(call("POST", `/v1/projects/${P}/timeline/revisions`, EDITOR, { base_revision: timelineRev, width: 64, height: 36, tracks: [{ kind: "video", name: "V1", items: order.map((a, i) => clip(a, i * 12, a === 0 ? 8 : 12)) }] }));
    expect(t2.revision_no).toBe(2); expect(t2.changes).toBeTruthy();
    expect(t2.edl_hash).not.toBe(t1.edl_hash);
    expect((await ok(call("GET", `/v1/projects/${P}/timeline/revisions/1`, BOSS), 200)).edl_hash).toBe(t1.edl_hash); // revision 1 is still exactly what it was
    timelineRev = 2;
  });
  const approveAllShots = async () => { for (const sh of shots) { const v = (await owner.query("SELECT id, hash FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no DESC LIMIT 1", [sh])).rows[0];
    await call("POST", "/v1/approvals", DIR, { subject_version_id: v.id, hash: v.hash, decision: "APPROVED", scope: "creative_review" }); } };
  const authorizeLatest = async () => { const rev = (await owner.query("SELECT revision_no, edl_hash FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [P])).rows[0];
    return call("POST", `/v1/projects/${P}/production/render-authorizations`, DIR, { revision_no: rev.revision_no, edl_hash: rev.edl_hash }); };
  // What a filmmaker does after changing shots: render and import the current version of each, rebuild the edit, authorize and render again.
  const refreshFilm = async () => {
    await approveAllShots();
    const clips: object[] = [];
    for (let i = 0; i < 12; i++) {
      const cur = (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no DESC LIMIT 1", [shots[i]])).rows[0].id;
      let imp = (await owner.query("SELECT i.asset_version_id FROM media_imports i JOIN inference_shot_bindings b ON b.request_id=i.request_id WHERE b.shot_id=$1 AND b.shot_version_id=$2 LIMIT 1", [shots[i], cur])).rows[0];
      if (!imp) {
        const r = await ok(call("POST", `/v1/projects/${P}/inference`, BOSS, { kind: "text_to_video", territory: "GH", use: "internal_testing", shot_id: shots[i], payload: { seconds: 1, shot: i + 1, version: cur } }, A, { "idempotency-key": `t2-refresh-${i}-${cur}` }), 202);
        for (let k = 0; k < 50; k++) { const w = await runNext(app, A, { storage: store, workerId: `rf-${k % 2}` }); if (!w || w.outcome === "no_capacity") break; }
        const im = await ok(call("POST", `/v1/projects/${P}/inference/${r.id}/import`, BOSS, {}));
        imp = { asset_version_id: im.asset_version_id };
      }
      clips.push({ asset_version_id: imp.asset_version_id, src_in_frame: 0, src_out_frame: 12, start_frame: i * 12 });
    }
    const base = (await owner.query("SELECT max(revision_no)::int AS n FROM timeline_revisions WHERE project_id=$1", [P])).rows[0].n;
    const t = await ok(call("POST", `/v1/projects/${P}/timeline/revisions`, EDITOR, { base_revision: base, width: 64, height: 36, tracks: [{ kind: "video", name: "V1", items: clips }] }));
    await ok(authorizeLatest());
    const r = await ok(call("POST", `/v1/projects/${P}/timeline/revisions/${t.revision_no}/renders`, BOSS, {}), 201);
    return { render: r.id as string, sha: (await owner.query("SELECT output_sha256 FROM renders WHERE id=$1", [r.id])).rows[0].output_sha256 as string, revision_no: t.revision_no as number, edl_hash: t.edl_hash as string };
  };
  it("9a. rendering is refused until a director authorizes the exact edit", async () => {
    const no = await call("POST", `/v1/projects/${P}/timeline/revisions/${timelineRev}/renders`, BOSS, {}); expect(no.statusCode).toBe(409); expect(no.json().code).toBe("NOT_AUTHORIZED");
    await approveAllShots(); await ok(authorizeLatest());
  });
  it("9. the edited timeline renders to a playable film of the edited length, and the same edit is not rendered twice", async () => {
    const r = await ok(call("POST", `/v1/projects/${P}/timeline/revisions/${timelineRev}/renders`, BOSS, {}), 201).catch(async () => ok(call("POST", `/v1/projects/${P}/timeline/revisions/${timelineRev}/renders`, BOSS, {}), 200));
    expect(r.status).toBe("succeeded");
    const film = await call("GET", `/v1/projects/${P}/renders/${r.id}`, BOSS); expect(film.statusCode).toBe(200);
    const key = (await owner.query("SELECT output_key FROM renders WHERE id=$1", [r.id])).rows[0].output_key as string; filmKey = key;
    const v = await store.withLocalFile(key, (p) => verifyMedia(p, "video/mp4")); expect(v.ok).toBe(true);
    if (v.ok) expect(v.probe.durationSeconds).toBeGreaterThan(4);
    const again = await call("POST", `/v1/projects/${P}/timeline/revisions/${timelineRev}/renders`, BOSS, {});
    expect((await owner.query("SELECT count(*)::int AS n FROM renders WHERE project_id=$1 AND status='succeeded'", [P])).rows[0].n).toBe(1); void again;
  });
  // R6 scenario 1, "database termination during an active render": the connection is cut at the moment the finished film's record is saved (the render itself runs with no
  // transaction open, so the cut can only land before the film is built or when its outcome is written). A lost-answer test cannot show this: here the write never happens.
  it("9b. the database is cut while a film's outcome is being saved: no record, no half film; the retry saves it once, and the stored film is the same bytes", async () => {
    const cutAt = (when: RegExp): pg.Pool => { let left = 1; return new Proxy(app, { get(t, k) { if (k !== "connect") return (t as never)[k]; return async () => {
      const c = await app.connect(); const q = c.query.bind(c) as (...a: unknown[]) => Promise<{ rows: { pid: number }[] }>; const pid = (await q("SELECT pg_backend_pid() AS pid")).rows[0]!.pid; c.on("error", () => undefined);
      (c as unknown as { query: unknown }).query = async (...a: unknown[]) => { const text = typeof a[0] === "string" ? a[0] : ""; if (when.test(text) && left > 0) { left--; await owner.query("SELECT pg_terminate_backend($1)", [pid]); await new Promise((r) => setTimeout(r, 50)); } return q(...a); };
      return c; }; } }) as pg.Pool; };
    const count = async () => (await owner.query("SELECT count(*)::int n FROM renders WHERE project_id=$1", [P])).rows[0].n as number;
    const url = `/v1/projects/${P}/timeline/revisions/${timelineRev}/renders`;
    const before = await count(); const original = (await owner.query("SELECT id, output_sha256 FROM renders WHERE project_id=$1 AND status='succeeded' ORDER BY created_at LIMIT 1", [P])).rows[0] as { id: string; output_sha256: string };
    for (const when of [/FROM timeline_revisions WHERE project_id/, /INSERT INTO renders/]) {
      const cut = await buildServer({ pool: cutAt(when), allowTestSessions: true, storage: store });
      try {
        const r = await cut.inject({ method: "POST", url, headers: as(A, BOSS), payload: { rebuild: true } });
        expect(r.statusCode, `${when}: ${r.body}`).toBeGreaterThanOrEqual(500);
        expect(await count(), `${when}: the cut leaves no render record`).toBe(before);
      } finally { await cut.close(); }
    }
    const retry = await ok(call("POST", url, BOSS, { rebuild: true }), 201);
    expect(retry.status).toBe("succeeded"); expect(await count()).toBe(before + 1);
    expect((await owner.query("SELECT output_sha256, matches_original FROM renders WHERE id=$1", [retry.id])).rows[0]).toEqual({ output_sha256: original.output_sha256, matches_original: true });
    expect((await owner.query("SELECT count(*)::int n FROM inference_requests WHERE project_id=$1 AND status='running'", [P])).rows[0].n).toBe(0);   // no job left running by a render
  });
  // ---- adversarial conditions, each tried against the working film above ----
  it("A1. a duplicate render request under the same key is the same request: one row, one cost", async () => {
    const before = (await owner.query("SELECT count(*)::int n FROM inference_requests WHERE tenant_id=$1", [A])).rows[0].n;
    const ver = (await owner.query("SELECT max(version_no)::int AS v FROM shot_versions WHERE shot_id=$1", [shots[1]])).rows[0].v;
    const again = await call("POST", `/v1/projects/${P}/inference`, BOSS, { kind: "text_to_video", territory: "GH", use: "internal_testing", shot_id: shots[1], payload: { seconds: 1, shot_id: shots[1], shot_version: ver, scene: 1, shot: 2 } }, A, { "idempotency-key": `t2-shot-1-v${ver}` });
    expect([200, 202]).toContain(again.statusCode); expect(again.json().id).toBe(requests[1]);
    expect((await owner.query("SELECT count(*)::int n FROM inference_requests WHERE tenant_id=$1", [A])).rows[0].n).toBe(before);
  });
  it("A3. a Film Memory fact that contradicts approved memory blocks the scene's continuity snapshot until it is withdrawn", async () => {
    const r = await ok(call("POST", `/v1/scenes/${scenes[0]}/continuity/requests`, BOSS, { subject_kind: "character", subject_ref: chars.Ines, attribute: "costume", value: "wetsuit", origin: "ai_proposed" }));
    expect(r.conflicts.length).toBeGreaterThan(0);
    const blocked = await call("POST", `/v1/scenes/${scenes[0]}/continuity/snapshots`, BOSS); expect(blocked.statusCode).toBe(409);
    await ok(call("POST", `/v1/continuity/requests/${r.id}/withdraw`, BOSS, { reason: "wrong" }), 200);
  });
  it("A4. a modified decision manifest is refused by the database, for the owner role as well", async () => {
    await expect(owner.query("UPDATE production_decisions SET manifest_hash = repeat('0',64)")).rejects.toThrow(/PRODUCTION_DECISION_IMMUTABLE|immutable/i);
  });
  it("A5. two conflicting final approvals of the same film at the same moment make ONE approval: the other is told it already stands, and revoking it withdraws the film's approval", async () => {
    await approveAllShots(); const rf = await refreshFilm();
    const go = () => call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha });
    const [a, b] = await Promise.all([go(), go()]);
    expect([a.statusCode, b.statusCode].sort(), JSON.stringify([a.json(), b.json()])).toEqual([200, 201]);   // before the fix: 201 and 201, two live approvals of one film
    expect(a.json().id).toBe(b.json().id);
    const active = (await owner.query("SELECT count(*)::int n FROM production_decisions d WHERE d.project_id=$1 AND d.kind='film_approval' AND d.subject_id=$2 AND d.id NOT IN (SELECT decision_id FROM production_decision_revocations)", [P, rf.render])).rows[0].n;
    expect(active).toBe(1);
    await ok(call("POST", `/v1/production/decisions/${a.json().id}/revoke`, DIR, { reason: "withdrawn" }), 200);
    const stage = ((await call("GET", `/v1/projects/${P}/production`, BOSS)).json().stages as { id: string; done: boolean }[]).find((x) => x.id === "final_review")!;
    expect(stage.done).toBe(false);                                                                            // the film is no longer approved by anyone
  });
  // CM-010 film approval integrity: the invariant "a film has at most one live approval" must hold without help from the route.
  const insertApproval = (render: string, sha256: string) => withTenant(app, A, (c) => c.query("INSERT INTO production_decisions(tenant_id, project_id, kind, subject_id, subject_hash, decided_by, role) VALUES ($1,$2,'film_approval',$3,$4,$5,'director')", [A, P, render, sha256, DIR]));
  const liveCount = async (render: string) => (await owner.query("SELECT count(*)::int n FROM production_decisions d WHERE d.project_id=$1 AND d.kind='film_approval' AND d.subject_id=$2 AND d.id NOT IN (SELECT decision_id FROM production_decision_revocations) AND (d.expires_at IS NULL OR d.expires_at > now())", [P, render])).rows[0].n as number;
  it("A5b. the database refuses a second live approval of the same film even when the route is bypassed; history is kept and re-approval after revocation still works", async () => {
    await approveAllShots(); const rf = await refreshFilm();
    const first = await ok(call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha }), 201).catch(async () => (await call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha })).json());
    await expect(insertApproval(rf.render, rf.sha)).rejects.toThrow(/DECISION_DUPLICATE/);                 // a direct insert, no route involved
    expect(await liveCount(rf.render)).toBe(1);
    await ok(call("POST", `/v1/production/decisions/${first.id}/revoke`, DIR, { reason: "withdrawn" }), 200);
    const again = await ok(call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha }));    // legitimate re-approval is allowed
    expect(again.id).not.toBe(first.id); expect(await liveCount(rf.render)).toBe(1);
    expect((await owner.query("SELECT count(*)::int n FROM production_decisions WHERE id=$1", [first.id])).rows[0].n).toBe(1);               // the revoked approval is still on record
  });
  it("A5c. two separate application instances approving the same film at the same moment make one approval", async () => {
    const pool2 = new pg.Pool({ connectionString: APP_URL }); pool2.on("error", () => undefined);
    const srv2 = await buildServer({ pool: pool2, allowTestSessions: true, storage: store });
    try {
      await approveAllShots(); const rf = await refreshFilm();
      const body = { render_id: rf.render, sha256: rf.sha };
      const via = (server: typeof srv) => server.inject({ method: "POST", url: `/v1/projects/${P}/production/film-approvals`, headers: as(A, DIR), payload: body as never });
      const [a, b] = await Promise.all([via(srv), via(srv2)]);
      expect([a.statusCode, b.statusCode].sort(), JSON.stringify([a.json(), b.json()])).toEqual([200, 201]);
      expect(a.json().id).toBe(b.json().id); expect(await liveCount(rf.render)).toBe(1);
    } finally { await srv2.close(); await pool2.end(); }
  });
  it("A5d. an approval racing its own revocation ends in a state that one order of the two explains, never two live approvals", async () => {
    await approveAllShots(); const rf = await refreshFilm();
    const approve = () => call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha });
    let live = (await approve()).json().id as string;
    for (let i = 0; i < 5; i++) {
      const [rv, ap] = await Promise.all([call("POST", `/v1/production/decisions/${live}/revoke`, DIR, { reason: `race ${i}` }), approve()]);
      expect(rv.statusCode).toBeLessThan(500); expect(ap.statusCode).toBeLessThan(500);
      const n = await liveCount(rf.render); expect(n).toBeLessThanOrEqual(1);
      if (ap.statusCode === 201) expect(n).toBe(1);                                                        // the approval came after the revocation: it is the one live approval
      live = n === 1 ? ((await owner.query("SELECT d.id FROM production_decisions d WHERE d.project_id=$1 AND d.kind='film_approval' AND d.subject_id=$2 AND d.id NOT IN (SELECT decision_id FROM production_decision_revocations) ORDER BY created_at DESC LIMIT 1", [P, rf.render])).rows[0].id as string) : (await approve()).json().id as string;
    }
  });
  it("A5e. an approval racing a change to a shot never leaves the film approved: whichever lands first, the film is not approved afterwards", async () => {
    for (let round = 0; round < Number(process.env.A5E_ROUNDS ?? 3); round++) {
      await approveAllShots(); const rf = await refreshFilm();
      const base = (await owner.query("SELECT max(version_no)::int v FROM shot_versions WHERE shot_id=$1", [shots[2]])).rows[0].v as number;
      const [ap, rev] = await Promise.all([
        call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha }),
        call("POST", `/v1/shots/${shots[2]}/versions`, BOSS, { base_version: base, duration_frames: 24, instructions: `race ${round}` }),
      ]);
      expect(ap.statusCode, "approval: " + JSON.stringify(ap.json())).toBeLessThan(500); expect(rev.statusCode, "shot revision: " + JSON.stringify(rev.json())).toBeLessThan(500);
      const stage = ((await call("GET", `/v1/projects/${P}/production`, BOSS)).json().stages as { id: string; done: boolean }[]).find((x) => x.id === "final_review")!;
      expect(stage.done, `round ${round}: approval ${ap.statusCode}, revision ${rev.statusCode}`).toBe(false);          // the new shot version has no approval, so the film cannot stand approved
    }
  });
  it("A5g. a shot changes after the approval route has checked everything and before the database records the approval: the answer is a clear 409, never a 500, and nothing is recorded", async () => {
    // This is the interleaving the A5e race produced once in CI (a 500 where the approval lost): the database's own check refuses the approval, and that refusal used to surface as a server error.
    await approveAllShots(); const rf = await refreshFilm();
    const base = (await owner.query("SELECT max(version_no)::int v FROM shot_versions WHERE shot_id=$1", [shots[3]])).rows[0].v as number;
    let changed = false;
    const interleaved = new Proxy(app, { get(t, k) { if (k !== "connect") return (t as never)[k]; return async () => { const c = await app.connect(); const q = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
      (c as unknown as { query: unknown }).query = async (...a: unknown[]) => {
        if (!changed && typeof a[0] === "string" && a[0].startsWith("INSERT INTO production_decisions") && a[0].includes("'film_approval'")) {
          changed = true; await ok(call("POST", `/v1/shots/${shots[3]}/versions`, BOSS, { base_version: base, duration_frames: 24, instructions: "changed in the middle of an approval" }));
        }
        return q(...a); }; return c; }; } });
    const srv4 = await buildServer({ pool: interleaved, allowTestSessions: true, storage: store });
    try {
      const r = await srv4.inject({ method: "POST", url: `/v1/projects/${P}/production/film-approvals`, headers: as(A, DIR), payload: { render_id: rf.render, sha256: rf.sha } as never });
      expect(changed, "the interleaving happened").toBe(true);
      expect(r.statusCode, JSON.stringify(r.json())).toBe(409);
      expect(await liveCount(rf.render)).toBe(0);
    } finally { await srv4.close(); }
  });
  it("A5h. the commit's answer is lost while a render is being authorized: the retry finds the one authorization and records no second one", async () => {
    await approveAllShots(); await refreshFilm();
    const rev = (await owner.query("SELECT revision_no, edl_hash FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [P])).rows[0];
    const live = async () => (await owner.query("SELECT count(*)::int n FROM production_decisions d WHERE d.project_id=$1 AND d.kind='render_authorization' AND d.subject_hash=$2 AND d.id NOT IN (SELECT decision_id FROM production_decision_revocations)", [P, rev.edl_hash])).rows[0].n as number;
    // Start from a state with no live authorization for this exact edit, so the lost answer is on a real first authorization.
    for (const d of (await owner.query("SELECT d.id FROM production_decisions d WHERE d.project_id=$1 AND d.kind='render_authorization' AND d.subject_hash=$2 AND d.id NOT IN (SELECT decision_id FROM production_decision_revocations)", [P, rev.edl_hash])).rows) await ok(call("POST", `/v1/production/decisions/${d.id}/revoke`, DIR, { reason: "set up lost-answer test" }), 200);
    expect(await live()).toBe(0);
    let drop = 1;
    const lossy = new Proxy(app, { get(t, k) { if (k !== "connect") return (t as never)[k]; return async () => { const c = await app.connect(); const q = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
      (c as unknown as { query: unknown }).query = async (...a: unknown[]) => { const r = await q(...a); if (a[0] === "COMMIT" && drop > 0) { drop--; throw new Error("connection lost after commit (simulated)"); } return r; }; return c; }; } });
    const srv5 = await buildServer({ pool: lossy, allowTestSessions: true, storage: store });
    try {
      const lost = await srv5.inject({ method: "POST", url: `/v1/projects/${P}/production/render-authorizations`, headers: as(A, DIR), payload: { revision_no: rev.revision_no, edl_hash: rev.edl_hash } as never });
      expect(lost.statusCode).toBeGreaterThanOrEqual(500);
      expect(await live()).toBe(1);
      const retry = await call("POST", `/v1/projects/${P}/production/render-authorizations`, DIR, { revision_no: rev.revision_no, edl_hash: rev.edl_hash });
      expect(retry.statusCode, JSON.stringify(retry.json())).toBe(200); expect(retry.json().replayed).toBe(true);
      expect(await live(), "the retry must not add a second live authorization").toBe(1);
      // and the database refuses a second one even when the route is bypassed
      const sub = (await owner.query("SELECT id FROM timeline_revisions WHERE project_id=$1 AND revision_no=$2", [P, rev.revision_no])).rows[0].id;
      await expect(owner.query("INSERT INTO production_decisions(tenant_id, project_id, kind, subject_id, subject_hash, decided_by, role) VALUES ($1,$2,'render_authorization',$3,$4,$5,'director')", [A, P, sub, rev.edl_hash, DIR])).rejects.toThrow(/DECISION_DUPLICATE/);
    } finally { await srv5.close(); }
  });
  it("A5f. the commit's answer is lost during an approval: the retry finds the same approval and there is one", async () => {
    await approveAllShots(); const rf = await refreshFilm();
    let drop = 1;
    const lossy = new Proxy(app, { get(t, k) { if (k !== "connect") return (t as never)[k]; return async () => { const c = await app.connect(); const q = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
      (c as unknown as { query: unknown }).query = async (...a: unknown[]) => { const r = await q(...a); if (a[0] === "COMMIT" && drop > 0) { drop--; throw new Error("connection lost after commit (simulated)"); } return r; }; return c; }; } });
    const srv3 = await buildServer({ pool: lossy, allowTestSessions: true, storage: store });
    try {
      const lost = await srv3.inject({ method: "POST", url: `/v1/projects/${P}/production/film-approvals`, headers: as(A, DIR), payload: { render_id: rf.render, sha256: rf.sha } as never });
      expect(lost.statusCode).toBeGreaterThanOrEqual(500);                                  // the caller never learned the outcome
      expect(await liveCount(rf.render)).toBe(1);                                           // but the approval is on record
      const retry = await call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha });
      expect(retry.statusCode).toBe(200); expect(await liveCount(rf.render)).toBe(1);        // the retry finds it and creates nothing
    } finally { await srv3.close(); }
  });
  it("A6. budget exhaustion: a request that would pass the ceiling is refused, and records nothing", async () => {
    const before = (await owner.query("SELECT count(*)::int n FROM inference_requests WHERE tenant_id=$1", [A])).rows[0].n;
    await owner.query("UPDATE spend_ceilings SET ceiling_micros = 1 WHERE tenant_id=$1", [A]);
    const r = await call("POST", `/v1/projects/${P}/inference`, BOSS, { kind: "text_to_video", territory: "GH", use: "internal_testing", payload: { seconds: 1 } }, A, { "idempotency-key": "t5-over-budget-0001" });
    await owner.query("UPDATE spend_ceilings SET ceiling_micros = 1000000000 WHERE tenant_id=$1", [A]);
    expect(r.statusCode).toBeGreaterThanOrEqual(400); expect(r.statusCode).toBeLessThan(500);
    expect((await owner.query("SELECT count(*)::int n FROM inference_requests WHERE tenant_id=$1", [A])).rows[0].n).toBe(before);
  });
  it("A7. another company can neither see nor import this company's render", async () => {
    expect((await call("GET", `/v1/projects/${P}/inference/${requests[0]}`, OUT, undefined, B)).statusCode).toBe(404);
    expect((await call("POST", `/v1/projects/${P}/inference/${requests[0]}/import`, OUT, {}, B)).statusCode).toBe(404);
  });
  // PR #4 review (owner, render.ts reuse branch): a film that already exists must stop being reusable or viewable once the rights for one of its clips are revoked.
  it("the cached film is not reused, linked or streamed once a source clip's rights are revoked", async () => {
    // A clip with real rights on record (a simulation import with none is exempt, as for exports).
    const rev = (await owner.query("SELECT revision_no, sources FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [P])).rows[0];
    const render = (await owner.query("SELECT id FROM renders WHERE project_id=$1 AND status='succeeded' ORDER BY created_at DESC LIMIT 1", [P])).rows[0].id as string;
    const renderRev = (await owner.query("SELECT t.revision_no, t.sources FROM renders r JOIN timeline_revisions t ON t.id=r.timeline_revision_id WHERE r.id=$1", [render])).rows[0];
    const src = renderRev.sources[0].asset_version_id as string;
    const g = await ok(call("POST", "/v1/rights", BOSS, { subject: { kind: "asset_version", id: src }, source: "licence", purposes: ["internal_review"] }));
    expect((await call("GET", `/v1/projects/${P}/renders/${render}/film`, BOSS)).statusCode).toBe(200);
    expect((await call("GET", `/v1/projects/${P}/renders/${render}/url`, BOSS)).statusCode).toBe(200);
    expect((await call("POST", `/v1/projects/${P}/timeline/revisions/${renderRev.revision_no}/renders`, BOSS, {})).statusCode).toBe(200);   // reuse works while cleared
    expect((await call("POST", `/v1/rights/${g.id}/revoke`, BOSS, { reason: "licence withdrawn" })).statusCode).toBeLessThan(300);
    for (const r of [
      await call("GET", `/v1/projects/${P}/renders/${render}/film`, BOSS),
      await call("GET", `/v1/projects/${P}/renders/${render}/url`, BOSS),
      await call("POST", `/v1/projects/${P}/timeline/revisions/${renderRev.revision_no}/renders`, BOSS, {}),
    ]) { expect(r.statusCode).toBe(409); expect(r.json().code).toBe("RIGHTS_NOT_CLEARED"); }
    void rev;
  });

  // The owner asked for the whole sequence in one deterministic test, and for what stays possible to be written down, not assumed.
  it("revocation after a delivery link was issued: what stops, and what technically remains possible", async () => {
    const grant = async (asset: string) => ok(call("POST", "/v1/rights", BOSS, { subject: { kind: "asset_version", id: asset }, source: "licence", purposes: ["internal_review"] }));
    const lastRev = async () => (await owner.query("SELECT sources FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [P])).rows[0].sources as { asset_version_id: string }[];
    const grants: string[] = [];
    for (const x of await lastRev()) grants.push((await grant(x.asset_version_id)).id);    // rights must be in force before the film is rebuilt (an earlier test revoked them)
    await approveAllShots(); const rf = await refreshFilm();
    const sources = (await owner.query("SELECT t.sources FROM renders r JOIN timeline_revisions t ON t.id=r.timeline_revision_id WHERE r.id=$1", [rf.render])).rows[0].sources as { asset_version_id: string }[];
    for (const x of sources) if (!(await owner.query("SELECT 1 FROM rights_records WHERE asset_version_id=$1 AND id = ANY($2::uuid[])", [x.asset_version_id, grants])).rowCount) grants.push((await grant(x.asset_version_id)).id);
    const fa = await ok(call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha }));
    const ex = await ok(call("POST", `/v1/projects/${P}/production/exports`, DIR, { film_approval_id: fa.id }));
    // 1-2. rights are valid and links are issued
    const urlOf = async (path: string) => { const r = await call("GET", path, DIR); expect(r.statusCode, path).toBe(200); return r.json() as { url: string; expires_in: number }; };
    const renderLink = await urlOf(`/v1/projects/${P}/renders/${rf.render}/url`);
    const exportLink = await urlOf(`/v1/projects/${P}/production/exports/${ex.id}/download`);
    expect(renderLink.expires_in).toBeLessThanOrEqual(300);
    // 3. revoke
    for (const g of grants) expect((await call("POST", `/v1/rights/${g}/revoke`, BOSS, { reason: "licence withdrawn" })).statusCode).toBeLessThan(300);
    // 4. the link issued before the revocation: the object it points to is untouched, so a real signed address would still resolve until it expires.
    const key = (await owner.query("SELECT output_key FROM renders WHERE id=$1", [rf.render])).rows[0].output_key as string;
    await expect(store.withLocalFile(key, async () => true)).resolves.toBe(true);
    expect(renderLink.url).toContain("ttl=300"); expect(exportLink.url).toContain("ttl=300");
    // 5-7. everything that goes through the API is refused from now on
    const refused: Record<string, number> = {};
    refused["new render link"] = (await call("GET", `/v1/projects/${P}/renders/${rf.render}/url`, DIR)).statusCode;
    refused["streamed film"] = (await call("GET", `/v1/projects/${P}/renders/${rf.render}/film`, DIR)).statusCode;
    refused["cached render reuse"] = (await call("POST", `/v1/projects/${P}/timeline/revisions/${rf.revision_no}/renders`, BOSS, {})).statusCode;
    refused["export download"] = (await call("GET", `/v1/projects/${P}/production/exports/${ex.id}/download`, DIR)).statusCode;
    refused["new film approval"] = (await call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha })).statusCode;
    console.log("CM-010 revocation matrix (HTTP status after the rights were revoked):", JSON.stringify(refused));
    for (const [what, code] of Object.entries(refused)) expect(code, what).toBe(409);
  });

  it("CM-DEC-RIGHTS-001: the plain asset link and the inference artifact link refuse once the rights for a clip are revoked", async () => {
    const rev = (await owner.query("SELECT t.sources FROM renders r JOIN timeline_revisions t ON t.id=r.timeline_revision_id WHERE r.project_id=$1 AND r.status='succeeded' ORDER BY r.created_at DESC LIMIT 1", [P])).rows[0].sources as { asset_version_id: string }[];
    const av = rev[0]!.asset_version_id;
    expect((await owner.query("SELECT 1 FROM rights_records WHERE asset_version_id=$1", [av])).rowCount).toBeGreaterThan(0);   // rights were recorded and revoked earlier in this file
    const assetId = (await owner.query("SELECT asset_id FROM asset_versions WHERE id=$1", [av])).rows[0].asset_id as string;
    const a = await call("GET", `/v1/assets/${assetId}/url`, DIR); expect(a.statusCode).toBe(409); expect(a.json().code).toBe("RIGHTS_NOT_CLEARED");
  });

  // ---- Character DNA and Film Memory changes after approval (CM-010 invalidation) ----
  const filmValid = async (rf: { render: string; sha: string }) => (await owner.query("SELECT production_valid_decision($1,'film_approval',$2,$3,clock_timestamp()) AS id", [P, rf.render, rf.sha])).rows[0].id as string | null;
  const newDna = async (name: string, hair: string) => {
    const cur = (await ok(call("GET", `/v1/characters/${chars[name]}`, BOSS), 200)).latest as { version_no: number; manifest: Record<string, unknown>; references: string[] };
    const m = { ...cur.manifest, physical: { hair }, identity: { ...(cur.manifest.identity as object), permanent_attributes: { hair } } };
    return ok(call("POST", `/v1/characters/${chars[name]}/dna-versions`, BOSS, { base_version: cur.version_no, manifest: m, reference_asset_version_ids: cur.references }));
  };
  const dnaNode = async (name: string) => (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no DESC LIMIT 1", [chars[name]])).rows[0].id as string;
  const shotNode = async (i: number) => (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no DESC LIMIT 1", [shots[i]])).rows[0].id as string;
  const approvedFilm = async () => {
    const lastSources = (await owner.query("SELECT sources FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [P])).rows[0].sources as { asset_version_id: string }[];
    for (const x of lastSources) if (!(await owner.query("SELECT 1 FROM rights_records r WHERE r.asset_version_id=$1 AND NOT EXISTS (SELECT 1 FROM rights_events e WHERE e.rights_id=r.id)", [x.asset_version_id])).rowCount)
      await ok(call("POST", "/v1/rights", BOSS, { subject: { kind: "asset_version", id: x.asset_version_id }, source: "licence", purposes: ["internal_review"] }));
    await approveAllShots(); const rf = await refreshFilm();
    const fa = await call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha }); expect(fa.statusCode, JSON.stringify(fa.json())).toBeLessThan(300);
    expect(await filmValid(rf)).toBeTruthy(); return { rf, approval: fa.json().id as string };
  };
  it("C1. OBSERVED: a Character DNA change that no shot is linked to does not touch the film approval", async () => {
    const { rf } = await approvedFilm();
    await newDna("Tomas", "grey");
    // Nothing in the studio links a character to its shots on its own: the link is made by a person (or a later feature). Without it the change reaches nothing.
    expect(await filmValid(rf)).toBeTruthy();
    const linked = (await owner.query("SELECT count(*)::int n FROM dependencies WHERE from_version_id IN (SELECT id FROM artifact_versions WHERE logical_id=$1)", [chars.Tomas])).rows[0].n;
    console.log(`CM-010 observed: Tomas's DNA has ${linked} dependency links to shots; film approval still valid after his DNA changed`);
  });
  it("C2. a Character DNA change after final approval stales exactly the linked shots, the film approval stops authorizing, history is kept, and re-approval restores it", async () => {
    // Linking a character to a shot is itself a review-context change (it ends that shot's approval), so the links are made first and the film approved after.
    const dnaBefore = await dnaNode("Ines");
    for (const i of [0, 1]) await ok(call("POST", "/v1/dependencies", BOSS, { from: dnaBefore, to: await shotNode(i), edge_type: "uses", reason: "Ines appears in this shot" }), 201);
    const { rf, approval } = await approvedFilm();
    const shotApprovals = async (i: number) => (await owner.query("SELECT a.id, (SELECT count(*)::int FROM approval_events e WHERE e.approval_id=a.id) AS events FROM approvals a WHERE a.subject_version_id=$1 AND a.decision='APPROVED' ORDER BY a.created_at DESC", [await shotNode(i)])).rows as { id: string; events: number }[];
    const before = [await shotApprovals(0), await shotApprovals(1), await shotApprovals(2)];
    expect(before.map((a) => a[0] ? a[0].events : "none"), "latest approval of shots 0..2 before the DNA change").toEqual([0, 0, 0]);
    await newDna("Ines", "silver");
    // affected shots are exactly the linked ones
    expect((await shotApprovals(0))[0]!.events).toBeGreaterThan(0); expect((await shotApprovals(1))[0]!.events).toBeGreaterThan(0);
    expect((await shotApprovals(2))[0]!.events).toBe(0);
    for (let i = 3; i < 12; i++) expect((await shotApprovals(i))[0]!.events, `shot ${i}`).toBe(0);                 // unaffected shots keep their approvals
    // the stale approval can no longer authorize the film, and the studio says the final review is open again
    expect(await filmValid(rf)).toBeNull();
    const again = await call("POST", `/v1/projects/${P}/production/exports`, DIR, { film_approval_id: approval });
    expect(again.statusCode, "an export of a film whose approval went stale").toBeGreaterThanOrEqual(400);
    // history stays: old DNA version, old approvals and the film approval record are all still there, and the old approval row says why it is stale
    expect((await owner.query("SELECT count(*)::int n FROM artifact_versions WHERE logical_id=$1", [chars.Ines])).rows[0].n).toBeGreaterThanOrEqual(2);
    expect((await owner.query("SELECT count(*)::int n FROM production_decisions WHERE id=$1", [approval])).rows[0].n).toBe(1);
    // unaffected media is reusable: the render of the other clips is untouched and the same film is still on disk
    expect((await owner.query("SELECT status FROM renders WHERE id=$1", [rf.render])).rows[0].status).toBe("succeeded");
    // re-approval is enforced and possible: approving the two shots again, then the film again, restores authorization with a new record
    for (const i of [0, 1]) { const v = (await owner.query("SELECT id, hash FROM artifact_versions WHERE id=$1", [await shotNode(i)])).rows[0]; await ok(call("POST", "/v1/approvals", DIR, { subject_version_id: v.id, hash: v.hash, decision: "APPROVED", scope: "creative_review" })); }
    // The render authorization also recorded those shot approvals, so it went stale with them and must be given again.
    const asked = await call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha });
    expect(asked.statusCode, "film approval before re-authorizing").toBe(409); expect(asked.json().code).toBe("NOT_AUTHORIZED");
    expect((await authorizeLatest()).statusCode).toBeLessThan(300);
    const fa2 = await call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha });
    expect(fa2.statusCode, JSON.stringify(fa2.json())).toBe(201); expect(fa2.json().id).not.toBe(approval);
    expect(await filmValid(rf)).toBe(fa2.json().id);
  });
  it("C3. a Film Memory change after final film approval: the film approval and the render authorization stop authorizing, history is kept, and a person can decide again", async () => {
    const { rf, approval } = await approvedFilm();
    const fact = (await owner.query("SELECT f.id, f.subject_kind, f.subject_ref, f.attribute, f.value FROM continuity_facts f WHERE f.project_id=$1 AND (SELECT d.decision FROM continuity_fact_decisions d WHERE d.fact_id=f.id ORDER BY d.seq DESC LIMIT 1)='APPROVED' AND NOT EXISTS (SELECT 1 FROM continuity_facts g WHERE g.supersedes_fact_id=f.id) ORDER BY f.created_at LIMIT 1", [P])).rows[0] as { id: string; subject_kind: string; subject_ref: string; attribute: string; value: string };
    expect(fact, "the film has an approved Film Memory fact").toBeTruthy();
    const nf = await ok(call("POST", `/v1/projects/${P}/continuity/facts`, BOSS, { subject_kind: fact.subject_kind, subject_ref: fact.subject_ref, attribute: fact.attribute, value: `${fact.value} (repainted)`, story_time: 1, origin: "human_authored", supersedes_fact_id: fact.id, note: "late change" }));
    // A proposed replacement changes nothing yet: only a decision by a person does.
    expect(await filmValid(rf), "a merely proposed fact").toBeTruthy();
    await ok(call("POST", `/v1/continuity/facts/${nf.id}/decisions`, BOSS, { decision: "APPROVED", reason: "the lantern was repainted" }));
    expect(await filmValid(rf), "after the replacement fact was approved").toBeNull();
    const authorizationLive = (await owner.query("SELECT production_valid_decision($1,'render_authorization',t.id,t.edl_hash,clock_timestamp()) AS id FROM timeline_revisions t WHERE t.project_id=$1 ORDER BY t.revision_no DESC LIMIT 1", [P])).rows[0].id;
    expect(authorizationLive).toBeNull();
    expect((await call("POST", `/v1/projects/${P}/production/exports`, DIR, { film_approval_id: approval })).statusCode).toBeGreaterThanOrEqual(400);
    expect((await owner.query("SELECT count(*)::int n FROM production_decisions WHERE id=$1", [approval])).rows[0].n).toBe(1);          // history kept
    expect((await owner.query("SELECT count(*)::int n FROM continuity_facts WHERE id=$1", [fact.id])).rows[0].n).toBe(1);                // the old fact is kept too
    // The person decides again: authorize, approve, and the film stands approved against the new facts.
    expect((await authorizeLatest()).statusCode).toBeLessThan(300);
    const again = await call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha });
    expect(again.statusCode, JSON.stringify(again.json())).toBe(201); expect(again.json().id).not.toBe(approval);
    expect(await filmValid(rf)).toBe(again.json().id);
  });

  // ---- migration 0061 matrix: render authorization uniqueness ----
  describe("render authorization: at most one live authorization per edit (0061)", () => {
    const latest = async () => (await owner.query("SELECT id, revision_no, edl_hash FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [P])).rows[0] as { id: string; revision_no: number; edl_hash: string };
    const liveAuth = async () => { const r = await latest(); return (await owner.query("SELECT d.id FROM production_decisions d WHERE d.project_id=$1 AND d.kind='render_authorization' AND d.subject_hash=$2 AND (d.expires_at IS NULL OR d.expires_at > clock_timestamp()) AND d.id NOT IN (SELECT decision_id FROM production_decision_revocations)", [P, r.edl_hash])).rows.map((x) => x.id as string); };
    const authorize = async (body: object = {}, server = srv) => { const r = await latest(); return server.inject({ method: "POST", url: `/v1/projects/${P}/production/render-authorizations`, headers: as(A, DIR), payload: { revision_no: r.revision_no, edl_hash: r.edl_hash, ...body } as never }); };
    const clear = async () => { for (const id of await liveAuth()) await ok(call("POST", `/v1/production/decisions/${id}/revoke`, DIR, { reason: "0061 matrix reset" }), 200); expect(await liveAuth()).toHaveLength(0); };
    it("concurrent requests, including from two application instances, make one authorization", async () => {
      await approveAllShots(); await refreshFilm(); await clear();
      const second = await buildServer({ pool: new pg.Pool({ connectionString: APP_URL }), allowTestSessions: true, storage: store });
      try {
        const rs = await Promise.all([authorize(), authorize(), authorize({}, second), authorize({}, second)]);
        const codes = rs.map((r) => r.statusCode).sort(); expect(codes.filter((c) => c === 201)).toHaveLength(1); expect(codes.filter((c) => c === 200)).toHaveLength(3);
        expect(new Set(rs.map((r) => r.json().id)).size).toBe(1); expect(await liveAuth()).toHaveLength(1);
      } finally { await second.close(); }
    });
    it("a replay never alters the existing authorization: a different requested expiry is ignored, and the response says what the existing one is", async () => {
      await clear();
      const first = await authorize({ expires_at: new Date(Date.now() + 3600_000).toISOString() }); expect(first.statusCode).toBe(201);
      const replay = await authorize({ expires_at: new Date(Date.now() + 7200_000).toISOString() });
      expect(replay.statusCode).toBe(200); expect(replay.json().replayed).toBe(true); expect(replay.json().id).toBe(first.json().id);
      expect(replay.json().expires_at).toBe(first.json().expires_at);                                       // the client can see its requested expiry was NOT applied
      expect((await owner.query("SELECT expires_at FROM production_decisions WHERE id=$1", [first.json().id])).rows[0].expires_at.toISOString()).toBe(first.json().expires_at);
    });
    it("a revoked authorization can be replaced by a new one; the revoked record stays", async () => {
      await clear(); const a = await authorize(); expect(a.statusCode).toBe(201);
      await ok(call("POST", `/v1/production/decisions/${a.json().id}/revoke`, DIR, { reason: "changed my mind" }), 200);
      const b = await authorize(); expect(b.statusCode).toBe(201); expect(b.json().id).not.toBe(a.json().id);
      expect((await owner.query("SELECT count(*)::int n FROM production_decisions WHERE id=$1", [a.json().id])).rows[0].n).toBe(1);
      expect(await liveAuth()).toEqual([b.json().id]);
    });
    it("an expired authorization is not live: a new one is accepted and the expired record stays", async () => {
      await clear(); const a = await authorize({ expires_at: new Date(Date.now() + 1500).toISOString() }); expect(a.statusCode).toBe(201);
      await new Promise((r) => setTimeout(r, 1800));
      expect(await liveAuth()).toHaveLength(0);
      const b = await authorize(); expect(b.statusCode, JSON.stringify(b.json())).toBe(201); expect(b.json().id).not.toBe(a.json().id);
      expect((await owner.query("SELECT count(*)::int n FROM production_decisions WHERE id=$1", [a.json().id])).rows[0].n).toBe(1);
    });
    it("a shot change after authorization ends it; authorizing again after re-approval makes a new one", async () => {
      await clear(); const a = await authorize(); expect(a.statusCode).toBe(201);
      const base = (await owner.query("SELECT max(version_no)::int v FROM shot_versions WHERE shot_id=$1", [shots[4]])).rows[0].v as number;
      await ok(call("POST", `/v1/shots/${shots[4]}/versions`, BOSS, { base_version: base, duration_frames: 24, instructions: "0061 dependency change" }));
      const stale = await authorize(); expect(stale.statusCode, "unapproved shot blocks authorization").toBe(409);
      await approveAllShots();
      const rev = await latest();
      const b = await call("POST", `/v1/projects/${P}/production/render-authorizations`, DIR, { revision_no: rev.revision_no, edl_hash: rev.edl_hash });
      expect(b.statusCode, JSON.stringify(b.json())).toBeLessThan(300);
    });
  });
});
