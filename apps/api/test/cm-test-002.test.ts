import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint } from "../../../packages/db/test/registry-fixture";
import { buildServer } from "../src/server";
import { FsStorage } from "../src/storage";
import { runNext, recoverLost } from "../src/inference/gateway";
import { verifyMedia } from "../src/media";
import { assetVersion } from "./helpers-cast";
import { manifestOf } from "./dna-fixture";
import { DNA_SCHEMA_V2 } from "../src/dna-schema";

// CM-TEST-002, "The Cartographer's Lantern": one synthetic film made through the studio's own routes: characters with Character DNA 2.0,
// Film Memory, scenes and shots with versioned revisions, simulated renders through the inference gateway and a worker that dies, the
// outputs imported as media through the real upload and verification path, an editable timeline, a render of that timeline, and approvals.
// Every picture is a labelled test pattern; no model ran and nothing was spent.
const store = new FsStorage(mkdtempSync(join(tmpdir(), "cm-test-002-")));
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
let timelineRev = 0, filmKey = "";

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES ($1,$2,'owner','all'),($1,$3,'director','all'),($1,$4,'editor','all'),($5,$6,'owner','all')", [A, BOSS, DIR, EDITOR, B, OUT]);
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000)", [A]);
  await owner.query("SELECT provision_simulated_node('sim-24', 'Simulated 24GB', 24, 1), provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
  const { reviewer } = await reviewers(owner);
  await syntheticCheckpoint(owner, reviewer, "t2-wan", { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: store });
  P = (await ok(call("POST", "/v1/projects", BOSS, { brief: "CM-TEST-002 The Cartographer's Lantern (synthetic)" }))).id;
}, 90000);
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

describe("CM-TEST-002: the Cartographer's Lantern, made through the studio workflow", { timeout: 300_000 }, () => {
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
      const r = await ok(call("POST", `/v1/projects/${P}/inference`, BOSS, { kind: "text_to_video", territory: "GH", use: "internal_testing", payload: { seconds: 1, shot_id: shots[i], shot_version: ver, scene: Math.floor(i / 4) + 1, shot: i + 1 } }, A, { "idempotency-key": `t2-shot-${i}-v${ver}` }), 202);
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
  it("7. the twelve results are imported as media through the real upload and verification path", async () => {
    for (const rid of requests) {
      const row = (await owner.query("SELECT output_key, output_sha256, output_mime, output_bytes FROM inference_requests WHERE id=$1", [rid])).rows[0];
      const bytes = await store.withLocalFile(row.output_key, async (p) => readFileSync(p));
      expect(sha(bytes)).toBe(row.output_sha256);
      const i = await ok(call("POST", "/v1/assets/uploads", BOSS, { mime: row.output_mime, bytes: bytes.length, sha256: row.output_sha256 }));
      await store.putBytes(i.object_key, bytes);
      await ok(call("POST", `/v1/assets/uploads/${i.upload_id}/complete`, BOSS));
      assets.push((await owner.query("SELECT id FROM asset_versions WHERE sha256=$1 AND tenant_id=$2", [row.output_sha256, A])).rows[0].id);
    }
    expect(new Set(assets).size).toBe(12);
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
  it("10. approvals hold: only a director can approve, another company sees nothing, and a revised shot invalidates its old approval", async () => {
    const v3 = (await owner.query("SELECT id, hash FROM artifact_versions WHERE logical_id=$1 AND version_no=3", [shots[0]])).rows[0];
    expect((await call("POST", "/v1/approvals", EDITOR, { subject_version_id: v3.id, hash: v3.hash, decision: "APPROVED" })).statusCode).toBe(403);
    expect((await call("GET", `/v1/projects/${P}/timeline`, OUT, undefined, B)).statusCode).toBe(404);
    expect((await call("GET", `/v1/projects/${P}/renders`, OUT, undefined, B)).statusCode).toBe(404);
    await ok(call("POST", `/v1/shots/${shots[0]}/versions`, BOSS, { base_version: 3, duration_frames: 24, instructions: "Final: hold on the lantern" }));
    const rows = (await call("GET", `/v1/artifact-versions/${v3.id}/approvals`, DIR)).json();
    expect(JSON.stringify(rows)).toMatch(/APPROVED/);
    const cur = (await owner.query("SELECT id, hash FROM artifact_versions WHERE logical_id=$1 AND version_no=4", [shots[0]])).rows[0];
    expect((await call("POST", "/v1/approvals", DIR, { subject_version_id: v3.id, hash: v3.hash, decision: "APPROVED" })).statusCode).toBe(409); // the old one cannot be approved again
    await ok(call("POST", "/v1/approvals", DIR, { subject_version_id: cur.id, hash: cur.hash, decision: "APPROVED", scope: "creative_review" }));
    expect(filmKey.length).toBeGreaterThan(0);
  });
  it("11. every file the film is made from is a labelled simulation", async () => {
    for (const rid of requests) { const st = (await call("GET", `/v1/projects/${P}/inference/${rid}`, BOSS)).json(); expect(st.simulated).toBe(true); expect(st.label).toMatch(/SYNTHETIC/i); }
    expect((await owner.query("SELECT count(*)::int AS n FROM inference_requests WHERE mode <> 'simulation'")).rows[0].n).toBe(0);
  });
  it("12. the production board is read from the real project: finished stages are done, export is honestly not built", async () => {
    const board = (await ok(call("GET", `/v1/projects/${P}/production`, BOSS), 200)) as { stages: { id: string; done: boolean; blocked_by: string[] }[] };
    expect(board.stages).toHaveLength(19);
    const done = (id: string) => board.stages.find((x) => x.id === id)!.done;
    for (const id of ["brief", "screenplay", "scene_breakdown", "character_dna", "shot_planning", "human_approval", "preview_render", "preview_review", "hero_render", "continuity_inspection", "scene_assembly", "post_production"]) expect(done(id), id).toBe(true);
    expect(done("final_authorization")).toBe(false); // a saved timeline is not an authorization
    expect(done("final_review")).toBe(false); // eleven shots still have no approval
    expect(done("export_authorization")).toBe(false);
    expect((await call("GET", `/v1/projects/${P}/production`, OUT, undefined, B)).statusCode).toBe(404);
    const empty = (await ok(call("POST", "/v1/projects", BOSS, { brief: "empty" }))).id;
    const fresh = (await ok(call("GET", `/v1/projects/${empty}/production`, BOSS), 200)) as { stages: { id: string; done: boolean }[] };
    expect(fresh.stages.filter((x) => x.done).map((x) => x.id)).toEqual(expect.not.arrayContaining(["screenplay", "preview_render", "hero_render"]));
  });
  it("13. CM-005: authorization and film approval are real decisions, bound to exact hashes, and fall when their basis changes", async () => {
    const rev = (await owner.query("SELECT revision_no, edl_hash FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [P])).rows[0];
    const auth = (body: object, who = DIR) => call("POST", `/v1/projects/${P}/production/render-authorizations`, who, body);
    // CM-R20: eleven shots are unapproved, so nothing can be authorized.
    const early = await auth({ revision_no: rev.revision_no, edl_hash: rev.edl_hash }); expect(early.statusCode).toBe(409); expect(early.json().code).toBe("SHOTS_NOT_APPROVED");
    for (const sh of shots) { const v = (await owner.query("SELECT id, hash FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no DESC LIMIT 1", [sh])).rows[0];
      if ((await call("POST", "/v1/approvals", DIR, { subject_version_id: v.id, hash: v.hash, decision: "APPROVED", scope: "creative_review" })).statusCode !== 201) { /* already approved */ } }
    expect((await auth({ revision_no: rev.revision_no, edl_hash: "0".repeat(64) })).statusCode).toBe(409);            // wrong hash
    expect((await auth({ revision_no: rev.revision_no, edl_hash: rev.edl_hash }, EDITOR)).statusCode).toBe(403);       // editors cannot authorize
    const granted = await ok(auth({ revision_no: rev.revision_no, edl_hash: rev.edl_hash }));
    const board = async () => ((await call("GET", `/v1/projects/${P}/production`, BOSS)).json() as { stages: { id: string; done: boolean }[] }).stages;
    const doneOf = async (id: string) => (await board()).find((x) => x.id === id)!.done;
    expect(await doneOf("final_authorization")).toBe(true);
    // CM-R21: approving needs the exact finished film.
    const render = (await owner.query("SELECT id, output_sha256 FROM renders WHERE project_id=$1 AND status='succeeded' ORDER BY created_at DESC LIMIT 1", [P])).rows[0];
    expect(await doneOf("final_review")).toBe(false);
    const film = (body: object) => call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, body);
    expect((await film({ render_id: render.id, sha256: "f".repeat(64) })).statusCode).toBe(409);
    const fa = await ok(film({ render_id: render.id, sha256: render.output_sha256 }));
    expect(await doneOf("final_review")).toBe(true);
    // Revoking the film approval takes final review back.
    await ok(call("POST", `/v1/production/decisions/${fa.id}/revoke`, DIR, { reason: "colour pass needed" }), 200);
    expect(await doneOf("final_review")).toBe(false);
    expect((await call("POST", `/v1/production/decisions/${fa.id}/revoke`, DIR, { reason: "again" })).statusCode).toBe(409);
    // Expiry (CM-R17): an approval that has lapsed no longer counts.
    const fb = await ok(film({ render_id: render.id, sha256: render.output_sha256, expires_at: new Date(Date.now() + 3600_000).toISOString() }));
    expect(await doneOf("final_review")).toBe(true);
    await owner.query("ALTER TABLE production_decisions DISABLE TRIGGER USER"); await owner.query("UPDATE production_decisions SET expires_at = now() - interval '1 minute' WHERE id=$1", [fb.id]); await owner.query("ALTER TABLE production_decisions ENABLE TRIGGER USER");
    expect(await doneOf("final_review")).toBe(false);
    await ok(film({ render_id: render.id, sha256: render.output_sha256 }));
    expect(await doneOf("final_review")).toBe(true);
    // A revised shot invalidates downstream readiness: the new version has no approval.
    await ok(call("POST", `/v1/shots/${shots[3]}/versions`, BOSS, { base_version: 1, duration_frames: 24, instructions: "Re-framed" }));
    expect(await doneOf("final_review")).toBe(false);
    expect(await doneOf("human_approval")).toBe(true);
    // A shot approval that lapsed is not an approval.
    const v = (await owner.query("SELECT id, hash FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no DESC LIMIT 1", [shots[3]])).rows[0];
    await ok(call("POST", "/v1/approvals", DIR, { subject_version_id: v.id, hash: v.hash, decision: "APPROVED", expires_at: new Date(Date.now() + 3600_000).toISOString() }));
    expect(await doneOf("final_review")).toBe(true);
    await owner.query("ALTER TABLE approvals DISABLE TRIGGER USER"); await owner.query("UPDATE approvals SET expires_at = now() - interval '1 minute' WHERE subject_version_id=$1", [v.id]); await owner.query("ALTER TABLE approvals ENABLE TRIGGER USER");
    expect(await doneOf("final_review")).toBe(false);
    void granted;
  });
  it("14. CM-R16: an AI-drafted or pasted screenplay is not reviewed until a person records it", async () => {
    const p2 = (await ok(call("POST", "/v1/projects", BOSS, { brief: "pasted" }))).id as string;
    await ok(call("POST", `/v1/projects/${p2}/screenplay/revisions`, BOSS, { base_revision: 0, scenes: SCENES.slice(0, 1) }));
    const st = async () => (((await call("GET", `/v1/projects/${p2}/production`, BOSS)).json() as { stages: { id: string; done: boolean }[] }).stages.find((x) => x.id === "script_review")!.done);
    expect(await st()).toBe(true);                                    // typed by a person: nothing to review
    await owner.query("ALTER TABLE screenplay_revisions DISABLE TRIGGER USER"); await owner.query("UPDATE screenplay_revisions SET source='ai_draft' WHERE project_id=$1", [p2]); await owner.query("ALTER TABLE screenplay_revisions ENABLE TRIGGER USER");
    expect(await st()).toBe(false);                                   // an AI draft with no review
    await ok(call("POST", `/v1/projects/${p2}/screenplay/review`, BOSS, {}), 200);
    expect(await st()).toBe(true);
  });
});
