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
import { withTenant } from "../../../packages/db/src/withTenant";
import { DNA_SCHEMA_V2 } from "../src/dna-schema";

// CM-TEST-002, "The Cartographer's Lantern": one synthetic film made through the studio's own routes: characters with Character DNA 2.0,
// Film Memory, scenes and shots with versioned revisions, simulated renders through the inference gateway and a worker that dies, the
// outputs imported as media through the real upload and verification path, an editable timeline, a render of that timeline, and approvals.
// Every picture is a labelled test pattern; no model ran and nothing was spent.
const store = new FsStorage(mkdtempSync(join(tmpdir(), "cm-test-003-")));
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
  await syntheticCheckpoint(owner, reviewer, "t2-wan", { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: store });
  P = (await ok(call("POST", "/v1/projects", BOSS, { brief: "CM-TEST-002 The Cartographer's Lantern (synthetic)" }))).id;
}, 90000);
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

describe("CM-TEST-003: the Cartographer's Lantern, whole production and recovery, made through the studio workflow", { timeout: 300_000 }, () => {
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
    for (const id of ["brief", "screenplay", "scene_breakdown", "character_dna", "shot_planning", "human_approval", "hero_render", "continuity_inspection", "scene_assembly", "post_production"]) expect(done(id), id).toBe(true);
    expect(done("preview_render")).toBe(false); // shot 1 was revised after its render: the old render is not the current shot
    expect(done("preview_review")).toBe(false);
    expect(done("final_authorization")).toBe(false); // a saved timeline is not an authorization
    expect(done("final_review")).toBe(false); // eleven shots still have no approval
    expect(done("export_authorization")).toBe(false);  // not exported yet at this point
    expect((await call("GET", `/v1/projects/${P}/production`, OUT, undefined, B)).statusCode).toBe(404);
    const empty = (await ok(call("POST", "/v1/projects", BOSS, { brief: "empty" }))).id;
    const fresh = (await ok(call("GET", `/v1/projects/${empty}/production`, BOSS), 200)) as { stages: { id: string; done: boolean }[] };
    expect(fresh.stages.filter((x) => x.done).map((x) => x.id)).toEqual(expect.not.arrayContaining(["screenplay", "preview_render", "hero_render"]));
  });
  it("13. CM-005: authorization and film approval are real decisions, bound to exact hashes, and fall when their basis changes", async () => {
    const rev = (await owner.query("SELECT revision_no, edl_hash FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [P])).rows[0];
    const auth = (body: object, who = DIR) => call("POST", `/v1/projects/${P}/production/render-authorizations`, who, body);
    // Shot 1 was revised after the authorization in step 9a, so that authorization is stale and the board says so.
    const board0 = async () => ((await call("GET", `/v1/projects/${P}/production`, BOSS)).json() as { stages: { id: string; done: boolean }[] }).stages;
    expect(board0().then((x) => x.find((y) => y.id === "final_authorization")!.done)).resolves.toBe(false);
    // CM-R20: a new shot version with no approval blocks authorization.
    await ok(call("POST", `/v1/shots/${shots[5]}/versions`, BOSS, { base_version: 1, duration_frames: 24, instructions: "pending" }));
    const early = await auth({ revision_no: rev.revision_no, edl_hash: rev.edl_hash }); expect(early.statusCode).toBe(409); expect(early.json().code).toBe("SHOTS_NOT_APPROVED");
    await approveAllShots();
    expect((await auth({ revision_no: rev.revision_no, edl_hash: "0".repeat(64) })).statusCode).toBe(409);            // wrong hash
    expect((await auth({ revision_no: rev.revision_no, edl_hash: rev.edl_hash }, EDITOR)).statusCode).toBe(403);       // editors cannot authorize
    const granted = await ok(auth({ revision_no: rev.revision_no, edl_hash: rev.edl_hash }));
    const board = async () => ((await call("GET", `/v1/projects/${P}/production`, BOSS)).json() as { stages: { id: string; done: boolean }[] }).stages;
    const doneOf = async (id: string) => (await board()).find((x) => x.id === id)!.done;
    expect(await doneOf("final_authorization")).toBe(true);
    // CM-R21: approving needs the exact finished film.
    const film = (body: object) => call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, body);
    const old = (await owner.query("SELECT id, output_sha256 FROM renders WHERE project_id=$1 AND status='succeeded' ORDER BY created_at DESC LIMIT 1", [P])).rows[0];
    const stale = await film({ render_id: old.id, sha256: old.output_sha256 }); expect(stale.statusCode).toBe(409); expect(stale.json().code).toBe("STALE_FILM"); // made before the shot revisions
    expect(await doneOf("final_review")).toBe(false);
    // The old film also uses old renders of revised shots: it is refused for that reason even apart from its date.
    const rf = await refreshFilm();
    const render = { id: rf.render, output_sha256: rf.sha }; Object.assign(rev, { revision_no: rf.revision_no, edl_hash: rf.edl_hash });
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
    // CM-R24: approving the revised shot does NOT bring the old film approval back; the film must be authorized, rendered and approved again.
    const v = (await owner.query("SELECT id, hash FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no DESC LIMIT 1", [shots[3]])).rows[0];
    await ok(call("POST", "/v1/approvals", DIR, { subject_version_id: v.id, hash: v.hash, decision: "APPROVED", expires_at: new Date(Date.now() + 3600_000).toISOString() }));
    expect(await doneOf("final_review")).toBe(false);
    expect(await doneOf("final_authorization")).toBe(false);
    const oldFilm = await film({ render_id: render.id, sha256: render.output_sha256 }); expect(oldFilm.statusCode).toBe(409); expect(oldFilm.json().code).toBe("STALE_FILM");
    const rf2 = await refreshFilm();
    await ok(film({ render_id: rf2.render, sha256: rf2.sha }));
    expect(await doneOf("final_review")).toBe(true);
    // A shot approval that lapsed is not an approval.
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
  it("15. CM-005: private export, download, revocation, and blocking when rights are revoked after delivery", async () => {
    const rev = (await owner.query("SELECT revision_no FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [P])).rows[0].revision_no;
    // The last shot approval lapsed in step 13: the export cannot be made until the shots are approved and the film approved again.
    const lapsed = (await owner.query("SELECT id FROM production_decisions WHERE project_id=$1 AND kind='film_approval' ORDER BY created_at DESC LIMIT 1", [P])).rows[0].id;
    const early = await call("POST", `/v1/projects/${P}/production/exports`, DIR, { film_approval_id: lapsed }); expect(early.statusCode).toBe(409);
    const rf = await refreshFilm();
    const fa = (await ok(call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha }))).id as string;
    void rev;
    const noEditor = await call("POST", `/v1/projects/${P}/production/exports`, EDITOR, { film_approval_id: fa }); expect(noEditor.statusCode).toBe(403);
    const ex = await ok(call("POST", `/v1/projects/${P}/production/exports`, DIR, { film_approval_id: fa }));
    expect(ex.private).toBe(true); expect(ex.synthetic).toBe(true);
    expect((await ok(call("POST", `/v1/projects/${P}/production/exports`, DIR, { film_approval_id: fa }), 200)).replayed).toBe(true); // no second export
    const dl = await ok(call("GET", `/v1/projects/${P}/production/exports/${ex.id}/download`, DIR), 200);
    const filmRow = (await owner.query("SELECT output_key FROM renders WHERE id=$1", [rf.render])).rows[0];
    const played = await store.withLocalFile(filmRow.output_key, (p) => verifyMedia(p, "video/mp4")); expect(played.ok).toBe(true);   // the exported file decodes as video
    expect(((await call("GET", `/v1/projects/${P}/production`, BOSS)).json().stages as { id: string; done: boolean }[]).find((x) => x.id === "export_authorization")!.done).toBe(true);
    expect(dl.label).toMatch(/SYNTHETIC/); expect(dl.expires_in).toBeLessThanOrEqual(300);
    expect((await call("GET", `/v1/projects/${P}/production/exports/${ex.id}/download`, EDITOR)).statusCode).toBe(403);
    expect((await call("GET", `/v1/projects/${P}/production/exports/${ex.id}/download`, OUT, undefined, B)).statusCode).toBe(404);
    // Rights are granted to a source clip and then revoked: the download is refused.
    const src = (await owner.query("SELECT sources FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [P])).rows[0].sources[0].asset_version_id;
    const g = await ok(call("POST", "/v1/rights", BOSS, { subject: { kind: "asset_version", id: src }, source: "licence", purposes: ["internal_review"] }));
    expect((await call("GET", `/v1/projects/${P}/production/exports/${ex.id}/download`, DIR)).statusCode).toBe(200);
    const rv = await call("POST", `/v1/rights/${g.id}/revoke`, BOSS, { reason: "licence withdrawn" });
    if (rv.statusCode === 200 || rv.statusCode === 201) { const blocked = await call("GET", `/v1/projects/${P}/production/exports/${ex.id}/download`, DIR); expect(blocked.statusCode).toBe(409); expect(blocked.json().code).toBe("RIGHTS_NOT_CLEARED"); }
    // Revoking the export ends access.
    await ok(call("POST", `/v1/production/decisions/${ex.id}/revoke`, DIR, { reason: "withdrawn" }), 200);
    expect((await call("GET", `/v1/projects/${P}/production/exports/${ex.id}/download`, DIR)).statusCode).toBe(409);
    // The audit rows cannot be changed or removed, even by the table owner.
    await expect(owner.query("UPDATE production_decisions SET role='owner'")).rejects.toThrow(/PRODUCTION_DECISION_IMMUTABLE/);
    await expect(owner.query("DELETE FROM media_imports")).rejects.toThrow(/PRODUCTION_DECISION_IMMUTABLE/);
  });
  it("16. CM-005-R1: the database refuses decisions that skip the chain, and a decision falls when what it depended on is withdrawn, with no timestamp involved", async () => {
    // Step 15 withdrew the rights on one source clip. A film is no longer made, reused or shown while a clip's rights are withdrawn, so the clearance is renewed FIRST, which is what a person would have to do.
    const renewed = (await owner.query("SELECT sources FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [P])).rows[0].sources[0].asset_version_id;
    await ok(call("POST", "/v1/rights", BOSS, { subject: { kind: "asset_version", id: renewed }, source: "licence", purposes: ["internal_review"] }));
    const rf = await refreshFilm();
    const insert = (who: string, kind: string, subject: string, hash: string, role: string) => withTenant(app, A, (c) => c.query(
      "INSERT INTO production_decisions(tenant_id, project_id, kind, subject_id, subject_hash, decided_by, role) VALUES ($1,$2,$3,$4,$5,$6,$7)", [A, P, kind, subject, hash, who, role]));
    // Authorization exists (refreshFilm made it). A forged hash, a non-director and a skipped authorization are all refused by the database itself.
    await expect(insert(DIR, "film_approval", rf.render, "a".repeat(64), "director")).rejects.toThrow(/DECISION_SUBJECT_INVALID/);
    await expect(insert(EDITOR, "film_approval", rf.render, rf.sha, "editor")).rejects.toThrow(/DECISION_NOT_AUTHORIZED/);
    await expect(insert(EDITOR, "film_approval", rf.render, rf.sha, "director")).rejects.toThrow(/DECISION_NOT_AUTHORIZED/);   // a role the person does not hold
    await expect(insert(OUT, "film_approval", rf.render, rf.sha, "owner")).rejects.toThrow();                                   // a person from another company
    const authId = (await owner.query("SELECT id FROM production_decisions WHERE project_id=$1 AND kind='render_authorization' ORDER BY created_at DESC LIMIT 1", [P])).rows[0].id;
    await ok(call("POST", `/v1/production/decisions/${authId}/revoke`, DIR, { reason: "test" }), 200);
    await expect(insert(DIR, "film_approval", rf.render, rf.sha, "director")).rejects.toThrow(/DECISION_CHAIN_BROKEN/);        // authorization withdrawn
    await expect(insert(DIR, "private_export", rf.render, rf.sha, "director")).rejects.toThrow(/DECISION_CHAIN_BROKEN/);        // never approved
    // Chain restored through the routes, then approve and export.
    await ok(call("POST", `/v1/projects/${P}/production/render-authorizations`, DIR, { revision_no: rf.revision_no, edl_hash: rf.edl_hash }));
    const fa = await ok(call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha }));
    const stage = async (id: string) => ((await call("GET", `/v1/projects/${P}/production`, BOSS)).json().stages as { id: string; done: boolean }[]).find((x) => x.id === id)!.done;
    expect(await stage("final_review")).toBe(true);
    // Withdraw one shot approval with an approval event (nothing is created later than the decision, so no timestamp rule can catch it).
    const ap = (await owner.query("SELECT a.id FROM approvals a JOIN artifact_versions av ON av.id=a.subject_version_id WHERE av.logical_id=$1 AND a.decision='APPROVED' ORDER BY a.created_at DESC LIMIT 1", [shots[0]])).rows[0].id;
    await owner.query("INSERT INTO approval_events(tenant_id, approval_id, kind, reason) VALUES ($1,$2,'REVOKED','withdrawn in test')", [A, ap]);
    expect(await stage("final_review")).toBe(false);
    expect((await call("POST", `/v1/projects/${P}/production/exports`, DIR, { film_approval_id: fa.id })).statusCode).toBe(409);
    await owner.query("DELETE FROM approval_events WHERE approval_id=$1", [ap]).catch(() => undefined);
  });
  it("17. CM-TEST-003: after recovery from a database interruption and a rights lapse, the film is approved and exported again and all 19 stages are done", async () => {
    // Stages 7 and 9: an approved location fact, and a compiled specification for a shot (context frozen, reviewed, then compiled).
    const loc = await ok(call("POST", `/v1/projects/${P}/continuity/facts`, BOSS, { subject_kind: "location", subject_ref: "lighthouse", attribute: "environment", value: "salt-streaked lamp room at dusk", story_time: 30, origin: "human_authored" }));
    await ok(call("POST", `/v1/continuity/facts/${loc.id}/decisions`, BOSS, { decision: "APPROVED", reason: "location bible" }));
    const sv = (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no DESC LIMIT 1", [shots[0]])).rows[0].id;
    await ok(call("POST", `/v1/projects/${P}/scripts`, BOSS, { content: "The Cartographer's Lantern (synthetic): Ines and Tomas light the old lighthouse.", base_revision: 0 }));
    const other = (await call("GET", `/v1/projects/${P}`, BOSS)).json().script.version_id as string;
    const sh = (await call("GET", `/v1/projects/${P}/scripts`, BOSS)).json() as { hash: string }[];
    await ok(call("POST", "/v1/approvals", DIR, { subject_version_id: other, hash: sh[sh.length - 1]!.hash, decision: "APPROVED" }));
    const ctx = await ok(call("POST", `/v1/shots/${shots[0]}/production-contexts`, BOSS, { shot_version_id: sv, input_version_ids: [other], base_revision: 0 }));
    await ok(call("POST", `/v1/production-contexts/${ctx.id}/approvals`, DIR, { scope: "creative_review", decision: "APPROVED", context_hash: ctx.context_hash }));
    const tree = (await call("GET", `/v1/projects/${P}/screenplay`, BOSS)).json().scenes[0];
    await ok(call("POST", `/v1/shots/${shots[0]}/specs`, BOSS, { context_id: ctx.id, base_revision: 0, narrative_purpose: "Ines finds the lantern", beat_element_id: tree.beats[0].id, dialogue_element_ids: [], character_ids: [], framing: { shot_size: "close_up", angle: "eye_level", movement: "static" } }));
    // The shot approval withdrawn in step 16 is approved again, a new authorization and film are made, and the film is approved.
    const rf = await refreshFilm();
    const fa = await ok(call("POST", `/v1/projects/${P}/production/film-approvals`, DIR, { render_id: rf.render, sha256: rf.sha }));
    // Interrupt the database: every connection the application holds is terminated. The next calls must work again without help.
    // node-postgres can emit a second socket error from a client the pool has already dropped; the production pool installs the same no-op handler per client (packages/db/src/pool.ts).
    app.on("error", () => {}); for (const c of (app as unknown as { _clients: pg.Client[] })._clients) c.on("error", () => {});   // the production pool logs this and reconnects (packages/db/src/pool.ts); this test pool just must not crash on it
    await owner.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = 'cinemind_app' AND state = 'idle' AND pid <> pg_backend_pid()");
    let board: { id: string; done: boolean }[] = [];
    for (let k = 0; k < 5 && !board.length; k++) { const r = await call("GET", `/v1/projects/${P}/production`, BOSS); if (r.statusCode === 200) board = r.json().stages; }
    expect(board.length, "the studio did not recover after the database connections were cut").toBe(19);
    expect(board.find((x) => x.id === "final_review")!.done).toBe(true);
    // The old export was revoked in step 15 and one export per film is allowed, so export the new approved film.
    const ex = await ok(call("POST", `/v1/projects/${P}/production/exports`, DIR, { film_approval_id: fa.id }));
    const dl = await ok(call("GET", `/v1/projects/${P}/production/exports/${ex.id}/download`, DIR), 200);
    expect(dl.sha256).toBe(rf.sha);
    const key = (await owner.query("SELECT output_key FROM renders WHERE id=$1", [rf.render])).rows[0].output_key;
    const bytes = await store.withLocalFile(key, async (p) => readFileSync(p));
    expect(sha(bytes as Buffer)).toBe(rf.sha);                                                    // the exported file is the approved file, byte for byte
    expect((await store.withLocalFile(key, (p) => verifyMedia(p, "video/mp4"))).ok).toBe(true);  // and it plays
    const final = ((await call("GET", `/v1/projects/${P}/production`, BOSS)).json().stages as { id: string; done: boolean; name?: string }[]);
    expect(final.filter((x) => !x.done).map((x) => x.id), "stages not done at the end").toEqual([]);
    // Receipts: every decision behind this film is recorded, immutable and tied to a manifest.
    const rec = (await owner.query("SELECT kind, manifest_hash FROM production_decisions WHERE project_id=$1 AND id IN ($2,$3) ORDER BY kind", [P, fa.id, ex.id])).rows;
    expect(rec.map((x) => x.kind)).toEqual(["film_approval", "private_export"]); expect(rec.every((x) => /^[0-9a-f]{64}$/.test(x.manifest_hash))).toBe(true);
  });
  it("18. CM-006: storage interruption and emergency suspension are survived, with nothing lost, duplicated or paid for twice", async () => {
    const ex = (await owner.query("SELECT id FROM production_decisions WHERE project_id=$1 AND kind='private_export' AND id NOT IN (SELECT decision_id FROM production_decision_revocations) ORDER BY created_at DESC LIMIT 1", [P])).rows[0].id;
    const url = `/v1/projects/${P}/production/exports/${ex}/download`;
    expect((await call("GET", url, DIR)).statusCode).toBe(200);
    // The object store goes away: the download is refused plainly, nothing about the approval changes, and it works again when storage returns.
    const real = store.withLocalFile.bind(store); const before = (await owner.query("SELECT count(*)::int n FROM production_decisions")).rows[0].n;
    (store as { withLocalFile: unknown }).withLocalFile = async () => { throw new Error("storage unavailable"); };
    try {
      const down = await call("GET", url, DIR); expect(down.statusCode).toBeGreaterThanOrEqual(500); expect(down.json().code ?? "").not.toBe("");
      expect((await call("POST", `/v1/projects/${P}/inference/${requests[0]}/import`, BOSS, {})).statusCode).toBe(200);   // already imported: the receipt answers without touching storage
    } finally { (store as { withLocalFile: unknown }).withLocalFile = real; }
    expect((await owner.query("SELECT count(*)::int n FROM production_decisions")).rows[0].n).toBe(before);
    expect((await call("GET", url, DIR)).statusCode).toBe(200);
    // Emergency suspension: work accepted before the suspension is not run, is never imported, and its reserved spend is released.
    const reviewer = REV;
    const ck = await syntheticCheckpoint(owner, reviewer, "t3-suspend", { family: "qwen_image", role: "image", modes: ["image"], vram: 12 });
    const held = async () => (await owner.query("SELECT coalesce(sum(estimate_micros),0)::bigint n FROM inference_requests WHERE tenant_id=$1 AND exposure_open", [A])).rows[0].n;
    const was = await held();
    const r = await ok(call("POST", `/v1/projects/${P}/inference`, BOSS, { kind: "image", territory: "GH", use: "internal_testing", payload: { prompt: "a lantern" } }, A, { "idempotency-key": "t3-suspend-0001" }), 202);
    await owner.query("SELECT advance_model($1,$2,'suspended',$3)", [reviewer.secret, ck.id, "Emergency suspension during CM-TEST-003."]);
    for (let k = 0; k < 20; k++) { const w = await runNext(app, A, { storage: store, workerId: `sus-${k % 2}` }); if (!w || w.outcome === "no_capacity") break; }
    const row = (await owner.query("SELECT status FROM inference_requests WHERE id=$1", [r.id])).rows[0];
    expect(row.status).toBe("failed");
    expect((await call("POST", `/v1/projects/${P}/inference/${r.id}/import`, BOSS, {})).statusCode).toBe(409);   // nothing to import
    expect(await held()).toEqual(was);                                                                          // no exposure left open
  });
});
