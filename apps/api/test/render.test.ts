import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { FsStorage } from "../src/storage";
import { buildPlan } from "../src/render";
import { media, MIME } from "./media-fixtures";

class FlakyStore extends FsStorage { failImport = false; async importFile(t: string, p: string) { if (this.failImport) throw new Error("injected storage outage"); return super.importFile(t, p); } }
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, store: FlakyStore, A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", ED = "00000000-0000-0000-0000-0000000000a2", LIM = "00000000-0000-0000-0000-0000000000a5", OB = "00000000-0000-0000-0000-0000000000b1";
const call = (m: "GET" | "POST" | "PUT", url: string, who = OWN, payload?: object, t = A) => srv.inject({ method: m, url, headers: { authorization: `Bearer test:${t}:${who}` }, payload });
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const rows = async (sql: string, p: unknown[] = []) => (await owner.query(sql, p)).rows;
let P: string, rev = 0;

// Real media through the real upload and verification route, so the sources have genuine decoder evidence.
async function source(format: "mp4" | "mp3" | "wav", seed: number, custom?: Buffer) {
  const bytes = custom ?? media(format, seed), mime = MIME[format];
  const i = await call("POST", "/v1/assets/uploads", OWN, { mime, bytes: bytes.length, sha256: sha256(bytes) });
  await store.putBytes(i.json().object_key, bytes);
  const done = await call("POST", `/v1/assets/uploads/${i.json().upload_id}/complete`);
  expect(done.statusCode, JSON.stringify(done.json())).toBe(201);
  const v = (await rows("SELECT id, object_key FROM asset_versions WHERE sha256=$1 AND tenant_id=$2", [sha256(bytes), A]))[0];
  return { id: v.id as string, sha: sha256(bytes), key: v.object_key as string, bytes };
}
type Src = Awaited<ReturnType<typeof source>>;
const clip = (v: Src, o: object = {}) => ({ asset_version_id: v.id, src_in_frame: 0, src_out_frame: 12, start_frame: 0, ...o });
async function saveTimeline(tracks: object[], extra: object = {}) {
  const r = await call("POST", `/v1/projects/${P}/timeline/revisions`, OWN, { base_revision: rev, width: 64, height: 36, tracks, ...extra });
  expect(r.statusCode, JSON.stringify(r.json())).toBe(201); rev = r.json().revision_no; return rev;
}
// Rendering needs a recorded authorization of the exact edit; the helper gives one first, as a director would.
const render = async (n: number, who = OWN, body: object = {}, t = A) => {
  const r = (await rows("SELECT edl_hash FROM timeline_revisions WHERE project_id=$1 AND revision_no=$2", [P, n]))[0];
  if (r) await call("POST", `/v1/projects/${P}/production/render-authorizations`, OWN, { revision_no: n, edl_hash: r.edl_hash });
  return call("POST", `/v1/projects/${P}/timeline/revisions/${n}/renders`, who, body, t);
};
const probe = (path: string, args: string[]) => execFileSync("ffprobe", ["-v", "error", ...args, path], { encoding: "utf8" }).trim();
// Mean colour of one frame of a film, to prove the right picture is at the right time.
const pixel = (path: string, frame: number, crop = "") => { const b = execFileSync("ffmpeg", ["-v", "error", "-i", path, "-vf", `select=eq(n\\,${frame}),${crop}scale=1:1`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1e6 }); return { r: b[0]!, g: b[1]!, b: b[2]! }; };
const withFilm = async (key: string, fn: (p: string) => Promise<void> | void) => store.withLocalFile(key, async (p) => { await fn(p); });

let red: Src, green: Src, tone: Src, wav: Src;
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner'),($1,$3,'editor'),($1,$4,'director'),($5,$6,'owner')", [A, OWN, ED, LIM, B, OB]);
  store = new FlakyStore(mkdtempSync(join(tmpdir(), "cm-render-store-")));
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: store });
  P = (await call("POST", "/v1/projects", OWN, { brief: "render" })).json().id;
  red = await source("mp4", 0); green = await source("mp4", 1); tone = await source("mp3", 2); wav = await source("wav", 3);
});
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

describe("the plan", () => {
  const edl = (items: object[], extra: object[] = []) => ({ schema: "cm.timeline.v1", fps: 24, width: 64, height: 36, tracks: [{ id: "t1", kind: "video", name: "V", items }, ...extra] } as never);
  const srcs = [{ asset_version_id: "aa", mime: "video/mp4" }];
  it("is the same for the same edit, differs when the edit differs, and has no network, temp path or provider in it", () => {
    const a = buildPlan(edl([{ id: "i1", asset_version_id: "aa", src_in_frame: 0, src_out_frame: 12, start_frame: 0 }]), 12, srcs);
    const b = buildPlan(edl([{ id: "i1", asset_version_id: "aa", src_in_frame: 0, src_out_frame: 12, start_frame: 0 }]), 12, srcs);
    const c = buildPlan(edl([{ id: "i1", asset_version_id: "aa", src_in_frame: 0, src_out_frame: 11, start_frame: 0 }]), 11, srcs);
    expect(a.planHash).toBe(b.planHash); expect(a.planHash).not.toBe(c.planHash);
    expect(a.args).toContain("$IN0"); expect(a.args).toContain("$OUT");
    expect(a.args.join(" ")).not.toMatch(/https?:|\/tmp|\/home|tcp|udp/);
    expect(a.args.filter((x, i) => a.args[i - 1] === "-protocol_whitelist")).toEqual(["file"]);
    expect(a.args).toEqual(expect.arrayContaining(["+bitexact", "-map_metadata", "-1"]));
    // File options apply only to the next file: every input and the output each need their own thread limit.
    const at = (flag: string) => a.args.map((x, i) => (x === flag ? i : -1)).filter((i) => i >= 0);
    for (const i of at("-i")) expect(a.args.slice(0, i).lastIndexOf("-threads")).toBeGreaterThan(a.args.slice(0, i).lastIndexOf("-i"));
    const lastInput = Math.max(...at("-i")); const outThreads = at("-threads").filter((i) => i > lastInput);
    expect(outThreads).toHaveLength(1); expect(a.args[outThreads[0]! + 1]).toBe("1"); expect(outThreads[0]!).toBeLessThan(a.args.indexOf("-c:v"));
  });
  it("refuses an empty, over-long or oversized render before any work", () => {
    expect(() => buildPlan(edl([]), 0, srcs)).toThrow(/nothing in it/);
    expect(() => buildPlan(edl([]), 600 * 24 + 1, srcs)).toThrow(/limited to 600 seconds/);
    const many = Array.from({ length: 41 }, (_, i) => ({ id: `i${i}`, asset_version_id: "aa", src_in_frame: 0, src_out_frame: 1, start_frame: i }));
    expect(() => buildPlan(edl(many), 41, srcs)).toThrow(/at most 40 clips/);
  });
});

describe("private render (CM-002 Phase G)", { timeout: 120_000 }, () => {
  let first: Record<string, any>, n1: number;
  it("builds the film from a saved revision with local FFmpeg, and checks what it made", async () => {
    n1 = await saveTimeline([
      { kind: "video", name: "Picture", items: [clip(red), clip(green, { start_frame: 12 })] },
      { kind: "audio", name: "Music", items: [clip(tone, { start_frame: 6, gain_db: -6 })] },
      { kind: "caption", name: "EN", items: [{ text: "Hello & <welcome>", start_frame: 2, duration_frames: 10, language: "en" }, { text: "Salut", start_frame: 14, duration_frames: 5, language: "fr" }] }]);
    const before = { spend: (await rows("SELECT count(*)::int n FROM spend_entries"))[0].n, jobs: (await rows("SELECT count(*)::int n FROM gen_jobs"))[0].n, runs: (await rows("SELECT count(*)::int n FROM sim_provider_runs"))[0].n };
    const r = await render(n1); expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
    first = r.json();
    expect(first).toMatchObject({ status: "succeeded", reused: false, revision_no: n1, profile: "cm.render.v1", matches_original: null });
    expect(first.qc.map((c: { check: string }) => c.check)).toEqual(["decodes", "picture_size", "frame_count", "frame_rate", "audio_present", "audio_length", "audio_level", "black_picture"]);
    expect(first.qc.filter((c: { status: string }) => c.status === "fail")).toEqual([]);
    expect(["pass", "warn"]).toContain(first.qc_status);
    expect(first.renderer).toMatchObject({ profile: "cm.render.v1", provider: null, threads: 1, bitexact: true });
    expect(first.renderer.ffmpeg).toMatch(/ffmpeg version/); expect(first.renderer.plan_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.edl_hash).toBe((await call("GET", `/v1/projects/${P}/timeline/revisions/${n1}`)).json().edl_hash);
    // Nothing was bought, queued or sent to a provider.
    expect({ spend: (await rows("SELECT count(*)::int n FROM spend_entries"))[0].n, jobs: (await rows("SELECT count(*)::int n FROM gen_jobs"))[0].n, runs: (await rows("SELECT count(*)::int n FROM sim_provider_runs"))[0].n }).toEqual(before);
  });

  it("makes a film that really has the right length, size, sound and pictures at the right times", async () => {
    const key = (await rows("SELECT output_key FROM renders WHERE id=$1", [first.id]))[0].output_key as string;
    expect(key).toBe(`tenant/${A}/blobs/${first.output_sha256}`);
    await withFilm(key, (p) => {
      expect(readFileSync(p).length).toBe(first.output_bytes); expect(sha256(readFileSync(p))).toBe(first.output_sha256);
      expect(probe(p, ["-count_frames", "-select_streams", "v:0", "-show_entries", "stream=width,height,nb_read_frames,r_frame_rate", "-of", "csv=p=0"])).toBe("64,36,24/1,24");
      expect(Number(probe(p, ["-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "csv=p=0"]))).toBeGreaterThan(0.95);
      const early = pixel(p, 3), second = pixel(p, 18);
      expect(early.r).toBeGreaterThan(early.g + 40);      // the red clip is on screen in the first half
      expect(second.g).toBeGreaterThan(second.r + 40);    // the green clip takes over at frame 12
    });
    expect(first.captions.en).toContain("WEBVTT");   // the new render and its full record carry the caption files; lists do not
    const full = (await call("GET", `/v1/projects/${P}/renders/${first.id}`)).json();
    expect(full.captions.en).toBe("WEBVTT\n\n1\n00:00:00.083 --> 00:00:00.500\nHello &amp; &lt;welcome&gt;\n");
    expect(full.captions.fr).toBe("WEBVTT\n\n1\n00:00:00.583 --> 00:00:00.792\nSalut\n");
    expect(full.output_key).toBeUndefined();
  });

  it("reuses the finished render, and a rebuild produces the identical file and says so", async () => {
    const again = await render(n1); expect(again.statusCode).toBe(200); expect(again.json()).toMatchObject({ id: first.id, reused: true });
    const manifestBefore = (await call("GET", `/v1/projects/${P}/timeline/revisions/${n1}/manifest`)).json();
    const rebuilt = await render(n1, OWN, { rebuild: true }); expect(rebuilt.statusCode).toBe(201);
    expect(rebuilt.json()).toMatchObject({ reused: false, status: "succeeded", output_sha256: first.output_sha256, matches_original: true, original_render_id: first.id });
    expect(rebuilt.json().id).not.toBe(first.id);
    expect(rebuilt.json().renderer.plan_hash).toBe(first.renderer.plan_hash);
    expect((await call("GET", `/v1/projects/${P}/timeline/revisions/${n1}/manifest`)).json()).toEqual(manifestBefore);
    expect(await rows("SELECT id FROM renders WHERE project_id=$1 AND revision_no=$2", [P, n1])).toHaveLength(2);
  });

  it("warns about black picture, and a different edit gives a different film", async () => {
    const n = await saveTimeline([{ kind: "video", name: "Late", items: [clip(green, { start_frame: 12 })] }, { kind: "audio", name: "Voice", items: [clip(wav, { src_out_frame: 6 })] }]);
    const r = await render(n); expect(r.statusCode).toBe(201);
    const j = r.json(); expect(j.qc_status).toBe("warn"); expect(j.qc.find((c: { check: string }) => c.check === "black_picture")).toMatchObject({ status: "warn", detail: expect.stringMatching(/12 frames are black/) });
    expect(j.output_sha256).not.toBe(first.output_sha256);
    const key = (await rows("SELECT output_key FROM renders WHERE id=$1", [j.id]))[0].output_key as string;
    await withFilm(key, (p) => { const px = pixel(p, 3); expect(px.r + px.g + px.b).toBeLessThan(40); });   // frames before the clip are black
  });

  it("puts every clip at its own time, however late it starts and however many come before it", async () => {
    // Found by the 60-second fixture: after the first clip, later clips never appeared when placement used a frame-number test.
    const blue = await source("mp4", 2);
    const n = await saveTimeline([{ kind: "video", name: "V", items: [clip(red), clip(green, { start_frame: 60 }), clip(blue, { start_frame: 130 }), clip(red, { start_frame: 200 })] }]);
    const r = (await render(n)).json(); expect(r.status).toBe("succeeded");
    const key = (await rows("SELECT output_key FROM renders WHERE id=$1", [r.id]))[0].output_key as string;
    await withFilm(key, (p) => {
      const at = (f: number) => pixel(p, f);
      expect(at(3).r).toBeGreaterThan(at(3).g + 40);                       // first clip: red
      expect(at(63).g).toBeGreaterThan(at(63).r + 40);                     // second clip, 60 frames in: green
      expect(at(133).b).toBeGreaterThan(at(133).r + 40);                   // third clip, 130 frames in: blue
      expect(at(203).r).toBeGreaterThan(at(203).g + 40);                   // fourth clip, 200 frames in: red again
      const gap = at(100); expect(gap.r + gap.g + gap.b).toBeLessThan(40); // between clips: black
    });
  });

  it("refuses a request it cannot honour, and keeps nothing for it", async () => {
    const count = (await rows("SELECT count(*)::int n FROM renders"))[0].n;
    const empty = await saveTimeline([]);
    const r = await render(empty); expect(r.statusCode).toBe(422); expect(r.json().code).toBe("EMPTY_TIMELINE");
    const many = await saveTimeline([{ kind: "video", name: "Many", items: Array.from({ length: 41 }, (_, i) => clip(red, { src_out_frame: 1, start_frame: i })) }]);
    expect((await render(many)).json().code).toBe("RENDER_TOO_LARGE");
    expect((await render(999)).statusCode).toBe(404); expect((await render(0)).statusCode).toBe(404);
    expect((await rows("SELECT count(*)::int n FROM renders"))[0].n).toBe(count);
  });

  it("will not render media that no longer verifies or no longer matches the saved record, and records a corrupted file", async () => {
    const own = await source("mp4", 4);
    const n = await saveTimeline([{ kind: "video", name: "V", items: [clip(own)] }]);
    await owner.query("INSERT INTO media_verifications(tenant_id,asset_version_id,object_key,status,reason) VALUES ($1,$2,$3,'rejected','re-checked')", [A, own.id, own.key]);
    const blocked = await render(n); expect(blocked.statusCode).toBe(409); expect(blocked.json()).toMatchObject({ code: "SOURCE_NOT_READY", unverified: [own.id] });
    await owner.query("INSERT INTO media_verifications(tenant_id,asset_version_id,object_key,status,decoder,probe) SELECT $1,$2,$3,'verified',decoder,probe FROM media_verifications WHERE asset_version_id=$2 AND status='verified' ORDER BY seq LIMIT 1", [A, own.id, own.key]);
    // The stored bytes are altered behind the system's back: the render is recorded as failed, not trusted.
    const path = await store.withLocalFile(own.key, async (p) => p);
    chmodSync(path, 0o600); writeFileSync(path, Buffer.concat([own.bytes.subarray(0, own.bytes.length - 8), Buffer.from("tampered")]));
    const bad = await render(n); expect(bad.statusCode).toBe(201);
    expect(bad.json()).toMatchObject({ status: "failed", qc_status: null, output_sha256: null, failure: expect.stringMatching(/does not match the checksum/) });
    expect((await call("GET", `/v1/projects/${P}/renders/${bad.json().id}/url`)).json().code).toBe("RENDER_FAILED");
    writeFileSync(path, own.bytes); chmodSync(path, 0o400);
    const ok = await render(n, OWN, { rebuild: true }); expect(ok.json().status).toBe("succeeded");
    expect(ok.json().matches_original).toBeNull();   // the earlier attempt failed, so there is nothing to match yet
  });

  it("records a failed attempt when a source cannot be read or the film cannot be stored", async () => {
    const own = await source("mp4", 5);
    const n = await saveTimeline([{ kind: "video", name: "V", items: [clip(own)] }]);
    const path = await store.withLocalFile(own.key, async (p) => p);
    rmSync(path);
    const gone = await render(n); expect(gone.statusCode).toBe(201);
    expect(gone.json()).toMatchObject({ status: "failed", failure: "A source file could not be read from storage", output_sha256: null });
    writeFileSync(path, own.bytes); chmodSync(path, 0o400);
    store.failImport = true;
    try {
      const lost = await render(n); expect(lost.statusCode).toBe(201);
      expect(lost.json()).toMatchObject({ status: "failed", failure: "The finished film could not be saved to storage", output_sha256: null });
    } finally { store.failImport = false; }
    expect(await rows("SELECT status FROM renders WHERE revision_no=$1 AND project_id=$2 ORDER BY created_at", [n, P])).toEqual([{ status: "failed" }, { status: "failed" }]);
    expect((await render(n)).json().status).toBe("succeeded");
  });

  it("finds black picture from the combined picture, not from each track's own gaps", async () => {
    // Picture ends at frame 12 but sound runs to 24: the last 12 frames are black, though no track reports a picture gap.
    const tail = await saveTimeline([{ kind: "video", name: "V", items: [clip(red)] }, { kind: "audio", name: "A", items: [clip(tone, { start_frame: 12 })] }]);
    const t = (await render(tail)).json();
    expect(t.qc.find((c: { check: string }) => c.check === "black_picture")).toMatchObject({ status: "warn", detail: expect.stringMatching(/^12 frames are black/) });
    // Two picture tracks cover each other's gaps: each track has a gap by itself but the film has none.
    const layered = await saveTimeline([{ kind: "video", name: "A", items: [clip(red)] }, { kind: "video", name: "B", items: [clip(green, { start_frame: 12 })] }]);
    expect((await call("GET", `/v1/projects/${P}/timeline/revisions/${layered}`)).json().warnings.filter((w: { code: string }) => w.code === "VIDEO_GAP").length).toBeGreaterThan(0);
    const l = (await render(layered)).json();
    expect(l.qc.find((c: { check: string }) => c.check === "black_picture")).toMatchObject({ status: "pass" });
  });

  it("keeps the display shape of video whose pixels are not square", async () => {
    // 96x72 pixels with a 4:3 pixel shape displays as 128x72, which fills a 16:9 frame edge to edge.
    const dir = mkdtempSync(join(tmpdir(), "cm-anamorphic-")), file = join(dir, "a.mp4");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-bitexact", "-fflags", "+bitexact", "-f", "lavfi", "-i", "color=c=red:s=96x72:d=0.5:r=10", "-vf", "setsar=4/3", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-flags:v", "+bitexact", file]);
    expect(probe(file, ["-select_streams", "v:0", "-show_entries", "stream=sample_aspect_ratio", "-of", "csv=p=0"])).toBe("4:3");
    const wide = await source("mp4", 0, readFileSync(file));
    const n = await saveTimeline([{ kind: "video", name: "V", items: [clip(wide)] }]);
    const r = (await render(n)).json(); expect(r.status).toBe("succeeded");
    const key = (await rows("SELECT output_key FROM renders WHERE id=$1", [r.id]))[0].output_key as string;
    await withFilm(key, (p) => { const edge = pixel(p, 3, "crop=2:36:0:0,"); expect(edge.r).toBeGreaterThan(150); expect(edge.g + edge.b).toBeLessThan(80); });   // red reaches the left edge: no side bars
  });

  it("keeps a caption with blank lines in one cue, and never lets text end a cue early", async () => {
    const n = await saveTimeline([{ kind: "video", name: "V", items: [clip(red)] }, { kind: "caption", name: "EN", items: [{ text: "Line one\r\n\r\nline two --> x", start_frame: 0, duration_frames: 5, language: "en" }] }]);
    const full = (await call("GET", `/v1/projects/${P}/renders/${(await render(n)).json().id}`)).json();
    expect(full.captions.en).toBe("WEBVTT\n\n1\n00:00:00.000 --> 00:00:00.208\nLine one\nline two --&gt; x\n");
    expect(full.captions.en.trim().split("\n\n")).toHaveLength(2);   // the header and exactly one cue
  });

  it("hands out a private short-lived link only to people on the project, and not for a film that failed its checks", async () => {
    const link = await call("GET", `/v1/projects/${P}/renders/${first.id}/url`);
    expect(link.statusCode).toBe(200); expect(link.json()).toEqual({ url: `fs://get/tenant/${A}/blobs/${first.output_sha256}?ttl=300`, expires_in: 300 });
    expect((await call("GET", `/v1/projects/${P}/renders/${first.id}/url`, OB, undefined, B)).statusCode).toBe(404);
    await owner.query("UPDATE renders SET qc_status='fail' WHERE id=$1", [first.id]);
    expect((await call("GET", `/v1/projects/${P}/renders/${first.id}/url`)).json().code).toBe("QC_FAILED");
    await owner.query("UPDATE renders SET qc_status=$2 WHERE id=$1", [first.id, first.qc_status]);
  });

  it("serves the finished film to people on the project, byte for byte, and to nobody else", async () => {
    const film = await call("GET", `/v1/projects/${P}/renders/${first.id}/film`);
    expect(film.statusCode).toBe(200);
    expect(film.headers["content-type"]).toBe("video/mp4"); expect(film.headers["cache-control"]).toBe("private, no-store"); expect(film.headers["x-content-type-options"]).toBe("nosniff");
    expect(sha256(film.rawPayload)).toBe(first.output_sha256); expect(film.rawPayload.length).toBe(first.output_bytes);
    expect((await call("GET", `/v1/projects/${P}/renders/${first.id}/film`, OB, undefined, B)).statusCode).toBe(404);
    expect((await call("GET", `/v1/projects/${P}/renders/${first.id}/film`, "00000000-0000-0000-0000-0000000000ff")).statusCode).toBe(403);
  });

  it("does not show a film that failed its checks, never made one, or no longer matches its record", async () => {
    await owner.query("UPDATE renders SET qc_status='fail' WHERE id=$1", [first.id]);
    expect((await call("GET", `/v1/projects/${P}/renders/${first.id}/film`)).json().code).toBe("QC_FAILED");
    await owner.query("UPDATE renders SET qc_status=$2 WHERE id=$1", [first.id, first.qc_status]);

    const n = await saveTimeline([{ kind: "video", name: "V", items: [clip(red)] }]);
    store.failImport = true; const failed = (await render(n)).json(); store.failImport = false;
    expect(failed.status).toBe("failed");
    expect((await call("GET", `/v1/projects/${P}/renders/${failed.id}/film`)).json().code).toBe("RENDER_FAILED");

    const key = (await rows("SELECT output_key FROM renders WHERE id=$1", [first.id]))[0].output_key as string;
    await store.withLocalFile(key, async (path) => {
      const original = readFileSync(path); chmodSync(path, 0o600);
      writeFileSync(path, Buffer.concat([original.subarray(0, original.length - 4), Buffer.from("oops")]));
      try {
        const r = await call("GET", `/v1/projects/${P}/renders/${first.id}/film`);
        expect(r.statusCode).toBe(409); expect(r.json().code).toBe("FILM_CHANGED"); expect(r.rawPayload.length).toBeLessThan(2000);   // no film bytes in the refusal
      } finally { writeFileSync(path, original); chmodSync(path, 0o444); }
    });
    expect((await call("GET", `/v1/projects/${P}/renders/${first.id}/film`)).statusCode).toBe(200);
  });

  it("respects roles and company boundaries, is decided by the policy engine, and cannot be edited afterwards", async () => {
    expect((await render(n1, ED, { rebuild: false })).statusCode).toBe(200);   // editors may render (reuse here)
    await call("PUT", `/v1/members/${LIM}/project-access`, OWN, { scope: "assigned", project_ids: [] });
    expect((await render(n1, LIM)).statusCode).toBe(404);
    expect((await call("GET", `/v1/projects/${P}/renders`, LIM)).statusCode).toBe(404);
    expect((await render(n1, OB, {}, B)).statusCode).toBe(404);
    expect((await call("GET", `/v1/projects/${P}/renders/${first.id}`, OB, undefined, B)).statusCode).toBe(404);
    const r = (await rows("SELECT e.action, e.eligible FROM renders r JOIN policy_evaluations e ON e.id=r.policy_evaluation_id WHERE r.id=$1", [first.id]))[0];
    expect(r).toEqual({ action: "private_render", eligible: true });
    expect((await call("POST", "/v1/policy/evaluations", ED, { action: "private_export", subject_id: P })).json().eligible).toBe(false);
    const list = (await call("GET", `/v1/projects/${P}/renders?revision=${n1}`)).json(); expect(list).toHaveLength(2);
    const c = await app.connect();
    try {
      await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      for (const sql of ["UPDATE renders SET qc_status='pass'", "DELETE FROM renders"]) { await c.query("SAVEPOINT s"); await expect(c.query(sql), sql).rejects.toThrow(/permission denied/); await c.query("ROLLBACK TO s"); }
    } finally { await c.query("ROLLBACK"); c.release(); }
  });
});
