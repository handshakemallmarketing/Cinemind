import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomBytes } from "node:crypto";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", ED = "00000000-0000-0000-0000-0000000000a2", LIM = "00000000-0000-0000-0000-0000000000a5", OB = "00000000-0000-0000-0000-0000000000b1";
const call = (m: "GET" | "POST" | "PUT", url: string, who = OWN, payload?: object, t = A) => srv.inject({ method: m, url, headers: { authorization: `Bearer test:${t}:${who}` }, payload });
let P: string, rev = 0;
type Stream = { type: string; codec: string; width?: number; height?: number; durationSeconds?: number };
// Test-only: a verified media record with the probe facts the decoder would have found. Decoding has its own tests.
async function media(kind: "video" | "audio", seconds: number, status = "verified", mime = kind === "video" ? "video/mp4" : "audio/wav", streams?: Stream[]) {
  const a = (await owner.query("INSERT INTO assets(tenant_id, kind) VALUES ($1,$2) RETURNING id", [A, kind])).rows[0].id;
  const sha = randomBytes(32).toString("hex");
  const v = (await owner.query("INSERT INTO asset_versions(tenant_id, asset_id, object_key, sha256, bytes, mime) VALUES ($1,$2,$3,$4,4096,$5) RETURNING id", [A, a, `tenant/${A}/blobs/${sha}`, sha, mime])).rows[0].id as string;
  const probe = { mime, durationSeconds: mime.startsWith("image/") ? null : seconds, streams: streams ?? (kind === "video" ? [{ type: "video", codec: "h264", width: 1920, height: 1080, durationSeconds: seconds }] : [{ type: "audio", codec: "pcm_s16le", durationSeconds: seconds }]) };
  await owner.query("INSERT INTO media_verifications(tenant_id,asset_version_id,object_key,status,decoder,probe) SELECT tenant_id,id,object_key,$2,'test fixture',$3 FROM asset_versions WHERE id=$1", [v, status, status === "verified" ? probe : null]);
  return { id: v, sha };
}
const vid = (v: { id: string }, o: object = {}) => ({ asset_version_id: v.id, src_in_frame: 0, src_out_frame: 48, start_frame: 0, ...o });
const body = (tracks: object[], base = rev) => ({ base_revision: base, tracks });
const save = async (tracks: object[], base = rev, who = OWN) => { const r = await call("POST", `/v1/projects/${P}/timeline/revisions`, who, body(tracks, base)); if (r.statusCode === 201) rev = r.json().revision_no; return r; };
const latest = async () => (await call("GET", `/v1/projects/${P}/timeline`)).json();
const rows = async (sql: string, p: unknown[] = []) => (await owner.query(sql, p)).rows;

let v1: { id: string; sha: string }, v2: { id: string; sha: string }, au: { id: string; sha: string };
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner'),($1,$3,'editor'),($1,$4,'director'),($5,$6,'owner')", [A, OWN, ED, LIM, B, OB]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
  P = (await call("POST", "/v1/projects", OWN, { brief: "p" })).json().id;
  v1 = await media("video", 5); v2 = await media("video", 3); au = await media("audio", 4);
});
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

describe("private timeline (CM-002 Phase G)", () => {
  it("rejects nonsense with the exact place of each problem", async () => {
    const r = await call("POST", `/v1/projects/${P}/timeline/revisions`, OWN, { base_revision: 0, colour: "red", tracks: [
      { kind: "film", name: "x", items: [] },
      { kind: "video", name: "V", items: [{ ...vid(v1), src_in_frame: 10, src_out_frame: 5, start_frame: -1, extra: 1 }, { asset_version_id: "nope", src_in_frame: 0.5, src_out_frame: 9, start_frame: 0 }] },
      { kind: "caption", name: "C", items: [{ text: "", start_frame: 0, duration_frames: 0, language: "english" }] },
      { kind: "audio", name: "A", items: [{ ...vid(au), gain_db: 99 }] }] });
    expect(r.statusCode).toBe(422); expect(r.json().code).toBe("INVALID_TIMELINE");
    const paths = r.json().problems.map((p: { path: string }) => p.path);
    for (const want of ["/colour", "/tracks/0/kind", "/tracks/1/items/0/src_out_frame", "/tracks/1/items/0/start_frame", "/tracks/1/items/0/extra", "/tracks/1/items/1/asset_version_id", "/tracks/1/items/1/src_in_frame", "/tracks/2/items/0/text", "/tracks/2/items/0/duration_frames", "/tracks/2/items/0/language", "/tracks/3/items/0/gain_db"]) expect(paths, want).toContain(want);
    expect(await rows("SELECT 1 FROM timeline_revisions")).toHaveLength(0);
  });

  it("refuses media that is not verified, not found, a still, too short, or the wrong kind", async () => {
    const rejected = await media("video", 5, "rejected"), legacy = await media("video", 5, "legacy_unverified"), still = await media("video", 5, "verified", "image/png", [{ type: "video", codec: "png" }]);
    const silent = await media("video", 5), otherCompany = (await owner.query("SELECT gen_random_uuid() id")).rows[0].id as string;
    const check = async (items: object[], kind = "video") => (await call("POST", `/v1/projects/${P}/timeline/revisions`, OWN, body([{ kind, name: "T", items }], 0)));
    for (const [what, item] of [["rejected", vid(rejected)], ["legacy", vid(legacy)], ["still", vid(still)], ["unknown", { ...vid(v1), asset_version_id: otherCompany }]] as const) {
      const r = await check([item]); expect(r.statusCode, what).toBe(422);
    }
    expect((await check([vid(v1, { src_out_frame: 121 })])).json().problems[0].message).toMatch(/only 120 frames/);
    expect((await check([vid(au)])).json().problems[0].message).toMatch(/no video stream/);
    expect((await check([vid(silent)], "audio")).json().problems[0].message).toMatch(/no audio stream/);
    expect((await check([vid(v1, { take_id: otherCompany })])).json().problems[0].path).toBe("/tracks/0/items/0/take_id");
    expect(await rows("SELECT 1 FROM timeline_revisions")).toHaveLength(0);
  });

  it("refuses overlaps on one track, allows layering on another, and warns about gaps and overhang without refusing", async () => {
    const overlap = await call("POST", `/v1/projects/${P}/timeline/revisions`, OWN, body([{ kind: "video", name: "V", items: [vid(v1), vid(v2, { start_frame: 40 })] }], 0));
    expect(overlap.statusCode).toBe(422); expect(overlap.json().problems[0].message).toMatch(/overlap for 8 frames/);
    const ok = await save([
      { kind: "video", name: "Picture", items: [vid(v1), vid(v2, { start_frame: 60, src_out_frame: 36 })] },
      { kind: "audio", name: "Dialogue", items: [vid(au, { src_out_frame: 96, gain_db: -3 })] },
      { kind: "audio", name: "Music", items: [vid(au, { src_out_frame: 24, start_frame: 10 })] },
      { kind: "caption", name: "English", items: [{ text: "Welcome.", start_frame: 4, duration_frames: 20, language: "en" }] }]);
    expect(ok.statusCode, JSON.stringify(ok.json())).toBe(201);
    expect(ok.json()).toMatchObject({ revision_no: 1, duration_frames: 96, fps: 24, changes: null });
    expect(ok.json().edl.tracks.flatMap((t: { items: { id: string }[] }) => t.items).every((i: { id: string }) => /^[0-9a-f-]{36}$/.test(i.id))).toBe(true);
    const codes = ok.json().warnings.map((w: { code: string }) => w.code);
    expect(codes).toContain("VIDEO_GAP");           // frames 48..60 have no picture
    expect(codes).not.toContain("PAST_PICTURE");    // picture runs to 96, audio to 96
    expect(ok.json().warnings.find((w: { code: string }) => w.code === "VIDEO_GAP")).toMatchObject({ at_frame: 48, frames: 12 });
  });

  it("keeps IDs stable between revisions, and says exactly what changed", async () => {
    const t1 = (await latest()).edl; const [pic] = t1.tracks; const [first, second] = pic.items;
    const cap = t1.tracks[3].items[0];
    const r = await save([
      { id: pic.id, kind: "video", name: "Picture", items: [{ ...first, src_out_frame: 40 }, { ...second, start_frame: 62 }] },
      { kind: "audio", name: "New track", items: [vid(au, { src_out_frame: 12, start_frame: 100 })] },
      { id: t1.tracks[3].id, kind: "caption", name: "English", items: [cap] }], 1);
    expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
    const ch = r.json().changes;
    expect(ch.items.changed).toEqual([first.id]);          // source range changed
    expect(ch.items.retimed).toEqual([second.id]);         // only moved in time
    expect(ch.items.added).toHaveLength(1);
    expect(ch.items.removed).toHaveLength(2);              // the two audio items on the dropped tracks
    expect(ch.tracks.removed).toHaveLength(2); expect(ch.tracks.added).toHaveLength(1);
    const again = (await call("GET", `/v1/projects/${P}/timeline/compare?from=1&to=2`)).json();
    expect(again.items).toEqual(ch.items);
    expect((await call("GET", `/v1/projects/${P}/timeline/compare?from=2&to=2`)).json().same).toBe(true);
    // An ID that was never in the previous revision is refused rather than invented.
    const alien = await save([{ kind: "video", name: "V", items: [vid(v1, { id: "11111111-1111-4111-8111-111111111111" })] }], 2);
    expect(alien.statusCode).toBe(422); expect(alien.json().problems[0].message).toMatch(/not in the previous revision/);
  });

  it("refuses a save made from an old revision, and lets only one of two simultaneous saves win", async () => {
    const stale = await save([{ kind: "video", name: "V", items: [vid(v1)] }], 1);
    expect(stale.statusCode).toBe(409); expect(stale.json().code).toBe("REVISION_CONFLICT");
    const base = rev;
    const both = await Promise.all([1, 2].map((i) => call("POST", `/v1/projects/${P}/timeline/revisions`, OWN, body([{ id: undefined, kind: "caption", name: `C${i}`, items: [] }], base))));
    expect(both.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    rev = base + 1;
    expect(await rows("SELECT revision_no FROM timeline_revisions WHERE project_id=$1 ORDER BY 1", [P])).toEqual([{ revision_no: 1 }, { revision_no: 2 }, { revision_no: 3 }]);
  });

  it("never touches the media: sources are recorded as facts and the asset records are unchanged", async () => {
    const before = await rows("SELECT id, sha256, bytes::text, object_key FROM asset_versions ORDER BY id");
    const evBefore = (await rows("SELECT count(*)::int n FROM media_verifications"))[0].n;
    await save([{ kind: "video", name: "V", items: [vid(v1), vid(v2, { start_frame: 48, src_out_frame: 24 })] }], rev);
    expect(await rows("SELECT id, sha256, bytes::text, object_key FROM asset_versions ORDER BY id")).toEqual(before);
    expect((await rows("SELECT count(*)::int n FROM media_verifications"))[0].n).toBe(evBefore);
    const rv = (await call("GET", `/v1/projects/${P}/timeline/revisions/${rev}`)).json();
    expect(rv.sources).toEqual(expect.arrayContaining([expect.objectContaining({ asset_version_id: v1.id, sha256: v1.sha, bytes: 4096, mime: "video/mp4", decoder: "test fixture", max_frames: 120 })]));
    expect(rv.sources).toHaveLength(2);
  });

  it("derives a manifest from the saved revision alone, the same every time and unaffected by later events", async () => {
    const n = rev; const m1 = (await call("GET", `/v1/projects/${P}/timeline/revisions/${n}/manifest`)).json();
    expect(m1).toMatchObject({ schema: "cm.export-manifest.v1", renderer: null, project_id: P, timeline: { revision_no: n, fps: 24, width: 1920, height: 1080 } });
    expect(m1.manifest_hash).toMatch(/^[0-9a-f]{64}$/); expect(m1.sources.map((s: { sha256: string }) => s.sha256).sort()).toEqual([v1.sha, v2.sha].sort());
    expect(m1.note).toMatch(/no generated media/); expect(m1.note).toMatch(/needs no generation provider/);
    // The media is later re-checked and rejected, and a newer revision is saved: the old manifest does not move.
    await owner.query("INSERT INTO media_verifications(tenant_id,asset_version_id,object_key,status,reason) SELECT tenant_id,id,object_key,'rejected','re-checked' FROM asset_versions WHERE id=$1", [v1.id]);
    expect((await save([{ kind: "caption", name: "C", items: [] }], n)).statusCode).toBe(201);
    expect((await call("GET", `/v1/projects/${P}/timeline/revisions/${n}/manifest`)).json()).toEqual(m1);
    // New work cannot use media that no longer verifies.
    const blocked = await save([{ kind: "video", name: "V", items: [vid(v1)] }], rev);
    expect(blocked.statusCode).toBe(422); expect(blocked.json().problems[0].message).toMatch(/not (found or )?verified/);
    expect((await call("GET", `/v1/projects/${P}/timeline/revisions/99/manifest`)).statusCode).toBe(404);
  });

  it("checks a clip against the length of the stream it uses, not the whole file", async () => {
    // Codex review of c2e7e07: one second of picture with ten seconds of sound is not 240 frames of picture.
    const mixed = await media("video", 10, "verified", "video/mp4", [{ type: "video", codec: "h264", durationSeconds: 1 }, { type: "audio", codec: "aac", durationSeconds: 10 }]);
    const oldRow = await media("video", 10, "verified", "video/mp4", [{ type: "video", codec: "h264" }, { type: "audio", codec: "aac" }]);
    const single = await media("video", 2, "verified", "video/mp4", [{ type: "video", codec: "h264" }]);
    const t = async (items: object[], kind: string, base = 0) => call("POST", `/v1/projects/${P}/timeline/revisions`, OWN, body([{ kind, name: "T", items }], base));
    const longPicture = await t([vid(mixed, { src_out_frame: 240 })], "video", rev);
    expect(longPicture.statusCode).toBe(422); expect(longPicture.json().problems[0].message).toMatch(/video in this source has only 24 frames/);
    expect((await t([vid(mixed, { src_out_frame: 240 })], "audio", rev)).statusCode).toBe(201); rev += 1;
    expect((await t([vid(oldRow, { src_out_frame: 24 })], "video", rev)).json().problems[0].message).toMatch(/not recorded; check the media again/);
    expect((await t([vid(single, { src_out_frame: 48 })], "video", rev)).statusCode).toBe(201); rev += 1;   // one stream: the container length is the stream length
  });

  it("does not call two revisions the same when only the size, track order, or a track's kind or name differs", async () => {
    expect((await save([{ kind: "caption", name: "One", items: [] }, { kind: "caption", name: "Two", items: [] }])).statusCode).toBe(201);
    const cur = (await latest()); const first = cur.edl.tracks[0];
    const save2 = (extra: object, tracks: object[]) => call("POST", `/v1/projects/${P}/timeline/revisions`, OWN, { base_revision: rev, ...extra, tracks });
    const keep = cur.edl.tracks.map((t: { id: string }) => t);
    let r = await save2({ width: 1280, height: 720 }, keep); rev = r.json().revision_no;
    expect(r.json().changes).toMatchObject({ same: false, settings: { width: true, height: true, fps: false } });
    r = await save2({ width: 1280, height: 720 }, [...keep].reverse()); rev = r.json().revision_no;
    expect(r.json().changes).toMatchObject({ same: false, tracks: { reordered: true } });
    r = await save2({ width: 1280, height: 720 }, [...keep].reverse().map((t: { id: string; name: string }) => t.id === first.id ? { ...t, name: "Renamed" } : t)); rev = r.json().revision_no;
    expect(r.json().changes).toMatchObject({ same: false, tracks: { changed: [first.id] } });
    r = await save2({ width: 1280, height: 720 }, [...keep].reverse().map((t: { id: string; name: string }) => t.id === first.id ? { ...t, name: "Renamed" } : t)); rev = r.json().revision_no;
    expect(r.json().changes.same).toBe(true);
  });

  it("is decided by the policy engine and recorded", async () => {
    const r = (await rows("SELECT e.action, e.eligible, e.subject_id FROM timeline_revisions t JOIN policy_evaluations e ON e.id=t.policy_evaluation_id WHERE t.revision_no=1 AND t.project_id=$1", [P]))[0];
    expect(r).toEqual({ action: "timeline_assembly", eligible: true, subject_id: P });
    const e = (await call("POST", "/v1/policy/evaluations", ED, { action: "timeline_assembly", subject_id: P })).json();
    expect(e.eligible).toBe(true);
    expect((await call("POST", "/v1/policy/evaluations", ED, { action: "private_export", subject_id: P })).json().eligible).toBe(false);
  });

  it("respects roles, project assignment and company boundaries, and cannot be edited afterwards", async () => {
    expect((await save([{ kind: "caption", name: "C", items: [] }], rev, ED)).statusCode).toBe(201);   // editors may assemble
    await call("PUT", `/v1/members/${LIM}/project-access`, OWN, { scope: "assigned", project_ids: [] });
    expect((await call("GET", `/v1/projects/${P}/timeline`, LIM)).statusCode).toBe(404);
    expect((await call("POST", `/v1/projects/${P}/timeline/revisions`, LIM, body([], rev))).statusCode).toBe(404);
    expect((await call("GET", `/v1/projects/${P}/timeline`, OB, undefined, B)).statusCode).toBe(404);
    expect((await call("GET", `/v1/projects/${P}/timeline/revisions/1/manifest`, OB, undefined, B)).statusCode).toBe(404);
    const c = await app.connect();
    try {
      await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      for (const sql of ["UPDATE timeline_revisions SET edl='{}'", "DELETE FROM timeline_revisions"]) { await c.query("SAVEPOINT s"); await expect(c.query(sql), sql).rejects.toThrow(/permission denied/); await c.query("ROLLBACK TO s"); }
    } finally { await c.query("ROLLBACK"); c.release(); }
  });
});

describe("the media a timeline can use", () => {
  it("lists checked picture and sound with the frames each really holds, and leaves out stills, rejected and unchecked files", async () => {
    // A still with a stream length recorded, so only the picture-type rule keeps it out.
    const still = await media("video", 0, "verified", "image/png", [{ type: "video", codec: "png", width: 8, height: 8, durationSeconds: 5 }]);
    const rejected = await media("video", 5, "rejected");
    // Checked once, then failed a later check: the newest word wins, so it must not be offered.
    const failedLater = await media("video", 5);
    await owner.query("INSERT INTO media_verifications(tenant_id,asset_version_id,object_key,status,reason) SELECT tenant_id,id,object_key,'rejected','failed on a second look' FROM asset_versions WHERE id=$1", [failedLater.id]);
    // Fresh files: earlier tests in this file re-check and reject the shared ones.
    const pic = await media("video", 5), snd = await media("audio", 4);
    const mixed = await media("video", 5, "verified", "video/mp4", [{ type: "video", codec: "h264", width: 1920, height: 1080, durationSeconds: 5 }, { type: "audio", codec: "aac", durationSeconds: 7 }]);
    const r = await call("GET", "/v1/media");
    expect(r.statusCode).toBe(200);
    const ids = r.json().media.map((m: { asset_version_id: string }) => m.asset_version_id);
    expect(ids).toEqual(expect.arrayContaining([pic.id, snd.id, mixed.id]));
    expect(ids).not.toContain(still.id);
    expect(ids).not.toContain(rejected.id); expect(ids).not.toContain(failedLater.id);
    const m = r.json().media.find((x: { asset_version_id: string }) => x.asset_version_id === mixed.id);
    expect([m.video_frames, m.audio_frames]).toEqual([120, 168]);   // 5 s of picture and 7 s of sound at 24 frames a second
    const onlyAudio = (await call("GET", "/v1/media?kind=audio")).json().media.map((x: { asset_version_id: string }) => x.asset_version_id);
    expect(onlyAudio).toContain(snd.id); expect(onlyAudio).toContain(mixed.id); expect(onlyAudio).not.toContain(pic.id);
    const onlyVideo = (await call("GET", "/v1/media?kind=video")).json().media.map((x: { asset_version_id: string }) => x.asset_version_id);
    expect(onlyVideo).toContain(pic.id); expect(onlyVideo).not.toContain(snd.id);
    expect((await call("GET", "/v1/media?kind=image")).statusCode).toBe(422);
  });
  it("offers exactly what the timeline accepts: a file's length here is the most that can be placed", async () => {
    const mixed = await media("video", 5, "verified", "video/mp4", [{ type: "video", codec: "h264", width: 1920, height: 1080, durationSeconds: 5 }, { type: "audio", codec: "aac", durationSeconds: 7 }]);
    const m = (await call("GET", "/v1/media")).json().media.find((x: { asset_version_id: string }) => x.asset_version_id === mixed.id);
    const item = (out: number, extra: object = {}) => ({ asset_version_id: mixed.id, src_in_frame: 0, src_out_frame: out, start_frame: 0, ...extra });
    expect((await save([{ kind: "video", name: "Picture", items: [item(m.video_frames)] }, { kind: "audio", name: "Sound", items: [item(m.audio_frames)] }])).statusCode).toBe(201);
    const over = await save([{ kind: "video", name: "Picture", items: [item(m.video_frames + 1)] }]);
    expect(over.statusCode).toBe(422);
    expect(over.json().problems[0].message).toMatch(/only 120 frames/);
  });
  it("is closed to another company, to a person limited to some films, and to people who are not members", async () => {
    expect((await call("GET", "/v1/media", OB, undefined, B)).json().media).toEqual([]);   // company B has none of company A's media
    expect((await call("GET", "/v1/media", "00000000-0000-0000-0000-0000000000ff")).statusCode).toBe(403);
    await call("PUT", `/v1/members/${ED}/project-access`, OWN, { scope: "assigned", project_ids: [P] });
    const limited = await call("GET", "/v1/media", ED);
    expect(limited.statusCode).toBe(403);
    expect(limited.json().title).toMatch(/all projects/);
    await call("PUT", `/v1/members/${ED}/project-access`, OWN, { scope: "all", project_ids: [] });
  });
});
