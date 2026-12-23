import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { FsStorage } from "../src/storage";
import { runOnce } from "../src/gateway/jobs";

// The 60-second pilot fixture (CM-002 Phase I), built only from synthetic placeholder media made here
// with FFmpeg test sources. It carries no historical content, no real people and no evidence. Its job is to
// show that the whole path works at film length: approved screenplay -> approved shots -> simulated takes
// -> timeline -> private render -> technical checks -> reproducible rebuild, with nothing paid or generated.

const SCENES = 6, SCENE_FRAMES = 240, TOTAL = SCENES * SCENE_FRAMES;   // 6 scenes x 10 s at 24 fps = 60 s
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, store: FsStorage, A: string;
const OWN = "00000000-0000-0000-0000-0000000000a1";
const call = (m: "GET" | "POST" | "PUT", url: string, payload?: object) => srv.inject({ method: m, url, headers: { authorization: `Bearer test:${A}:${OWN}` }, payload });
const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const rows = async (sql: string, p: unknown[] = []) => (await owner.query(sql, p)).rows;
const ver = async (lid: string) => (await rows("SELECT id FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no DESC LIMIT 1", [lid]))[0].id as string;

// Synthetic placeholder media. Bit-exact flags keep the bytes steady for one FFmpeg build.
const base = ["-v", "error", "-y", "-bitexact", "-fflags", "+bitexact"];
function make(name: string, args: string[]): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "cm-fixture-"));
  try { const out = join(dir, name); execFileSync("ffmpeg", [...base, ...args, out], { stdio: "pipe" }); return readFileSync(out); } finally { rmSync(dir, { recursive: true, force: true }); }
}
const COLOURS = ["red", "lime", "blue", "yellow", "cyan", "magenta"];
const pictureFor = (k: number) => make("p.mp4", ["-f", "lavfi", "-i", `color=c=${COLOURS[k - 1]}:s=320x180:r=24:d=10.5,drawgrid=w=40:h=40:t=2:c=white@0.35,noise=alls=10:allf=t:all_seed=${k}`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "24", "-flags:v", "+bitexact"]);
const music = () => make("m.mp3", ["-f", "lavfi", "-i", "sine=f=220:d=62:r=44100", "-c:a", "libmp3lame", "-b:a", "64k"]);
const voiceFor = (k: number) => make("v.wav", ["-f", "lavfi", "-i", `sine=f=${400 + k * 40}:d=3.5:r=16000`, "-c:a", "pcm_s16le"]);

async function upload(bytes: Buffer, mime: string) {
  const i = await call("POST", "/v1/assets/uploads", { mime, bytes: bytes.length, sha256: sha256(bytes) });
  await store.putBytes(i.json().object_key, bytes);
  const done = await call("POST", `/v1/assets/uploads/${i.json().upload_id}/complete`);
  expect(done.statusCode, JSON.stringify(done.json())).toBe(201);
  return (await rows("SELECT id FROM asset_versions WHERE sha256=$1 AND tenant_id=$2", [sha256(bytes), A]))[0].id as string;
}

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner')", [A, OWN]);
  store = new FsStorage(mkdtempSync(join(tmpdir(), "cm-fixture-store-")));
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: store });
});
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

describe("the 60-second placeholder pilot fixture", { timeout: 300_000 }, () => {
  const takes: string[] = [], jobs: string[] = [];
  let P: string, revision: number, render: Record<string, any>;

  it("takes a screenplay through approved shots to simulated takes, with nothing paid or generated", async () => {
    P = (await call("POST", "/v1/projects", { brief: "Synthetic placeholder sequence for rehearsing the pipeline. No historical content." })).json().id;
    await call("POST", `/v1/projects/${P}/scripts`, { content: "Placeholder script.", base_revision: 0 });
    const scriptId = (await rows("SELECT id FROM scripts WHERE project_id=$1", [P]))[0].id;
    const sv = (await rows("SELECT id,hash FROM artifact_versions WHERE logical_id=$1 AND version_no=1", [scriptId]))[0];
    expect((await call("POST", "/v1/approvals", { subject_version_id: sv.id, hash: sv.hash, decision: "APPROVED" })).statusCode).toBe(201);
    const scenes = Array.from({ length: SCENES }, (_, i) => ({ heading: `PLACEHOLDER SCENE ${i + 1}`, beats: [{ purpose: "placeholder beat", dialogue: [{ speaker: "Narrator", text: `Placeholder line ${i + 1}.` }] }] }));
    expect((await call("POST", `/v1/projects/${P}/screenplay/revisions`, { base_revision: 0, scenes })).statusCode).toBe(201);
    const tree = (await call("GET", `/v1/projects/${P}/screenplay`)).json().scenes as { scene_id: string; beats: { id: string; dialogue: { id: string }[] }[] }[];
    expect(tree).toHaveLength(SCENES);
    for (const [i, sc] of tree.entries()) {
      expect((await call("PUT", `/v1/scenes/${sc.scene_id}/timing`, { story_time: i + 1, edit_position: i + 1 })).statusCode).toBe(200);
      expect((await call("POST", `/v1/scenes/${sc.scene_id}/continuity/snapshots`)).statusCode).toBe(201);
      const shot = (await call("POST", `/v1/scenes/${sc.scene_id}/shots`, { duration_frames: SCENE_FRAMES })).json().shot_id as string;
      const c = (await call("POST", `/v1/shots/${shot}/production-contexts`, { shot_version_id: await ver(shot), input_version_ids: [sv.id], base_revision: 0 })).json();
      expect((await call("POST", `/v1/production-contexts/${c.id}/approvals`, { scope: "creative_review", decision: "APPROVED", context_hash: c.context_hash })).statusCode).toBe(201);
      const spec = await call("POST", `/v1/shots/${shot}/specs`, { context_id: c.id, base_revision: 0, narrative_purpose: "placeholder", beat_element_id: sc.beats[0]!.id, dialogue_element_ids: [sc.beats[0]!.dialogue[0]!.id], character_ids: [], framing: { shot_size: "close_up", angle: "eye_level", movement: "static" } });
      expect(spec.statusCode, JSON.stringify(spec.json())).toBe(201);
      const take = await call("POST", `/v1/shots/${shot}/takes`, { spec_id: spec.json().id });
      expect(take.statusCode, JSON.stringify(take.json())).toBe(201); takes.push(take.json().id);
      const j = await call("POST", `/v1/takes/${take.json().id}/jobs`, { idempotency_key: `fixture-60s-key-${i + 1}-abcdef` });
      expect(j.statusCode, JSON.stringify(j.json())).toBe(201); jobs.push(j.json().job.id);
      expect(await runOnce(app, A, { workerId: "fixture", now: new Date(), jobId: j.json().job.id })).toEqual({ job_id: j.json().job.id, result: "succeeded" });
    }
    const done = await rows("SELECT status, provider, simulated, quote_micros::text AS q FROM gen_jobs WHERE id = ANY($1::uuid[])", [jobs]);
    expect(done).toEqual(Array.from({ length: SCENES }, () => ({ status: "succeeded", provider: "simulated", simulated: true, q: "0" })));
    expect((await rows("SELECT coalesce(sum(amount_micros),0)::text AS s FROM spend_entries"))[0].s).toBe("0");
    expect((await call("GET", "/v1/gateway/providers")).json().live_providers_enabled).toBe(0);
    expect((await rows("SELECT count(*)::int n FROM job_outputs WHERE descriptor->>'media' IS NOT NULL"))[0].n).toBe(0);   // simulated jobs make no media
  });

  it("assembles one minute of picture, music, narration and captions from labelled placeholder media", async () => {
    const pics = [] as string[]; for (let k = 1; k <= SCENES; k++) pics.push(await upload(pictureFor(k), "video/mp4"));
    const bed = await upload(music(), "audio/mpeg"); const voices = [] as string[]; for (let k = 1; k <= SCENES; k++) voices.push(await upload(voiceFor(k), "audio/wav"));
    const at = (k: number) => k * SCENE_FRAMES;
    const r = await call("POST", `/v1/projects/${P}/timeline/revisions`, { base_revision: 0, width: 320, height: 180, tracks: [
      { kind: "video", name: "PLACEHOLDER picture", items: pics.map((id, k) => ({ asset_version_id: id, src_in_frame: 0, src_out_frame: SCENE_FRAMES, start_frame: at(k), take_id: takes[k], label: `PLACEHOLDER clip ${k + 1}` })) },
      { kind: "audio", name: "PLACEHOLDER music", items: [{ asset_version_id: bed, src_in_frame: 0, src_out_frame: TOTAL, start_frame: 0, gain_db: -6, label: "PLACEHOLDER tone" }] },
      { kind: "audio", name: "PLACEHOLDER narration", items: voices.map((id, k) => ({ asset_version_id: id, src_in_frame: 0, src_out_frame: 72, start_frame: at(k) + 12, label: `PLACEHOLDER voice ${k + 1}` })) },
      { kind: "caption", name: "English", items: Array.from({ length: SCENES }, (_, k) => ({ text: `PLACEHOLDER SCENE ${k + 1}`, start_frame: at(k) + 12, duration_frames: 120, language: "en" })) }] });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
    revision = r.json().revision_no;
    expect(r.json()).toMatchObject({ duration_frames: TOTAL, fps: 24 });
    expect(r.json().warnings.map((w: { code: string }) => w.code)).not.toContain("VIDEO_GAP");
  });

  it("renders the minute privately and the film passes its technical checks", async () => {
    const r = await call("POST", `/v1/projects/${P}/timeline/revisions/${revision}/renders`, {});
    expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
    render = r.json();
    expect(render).toMatchObject({ status: "succeeded", qc_status: "pass", revision_no: revision });
    expect(render.qc.filter((c: { status: string }) => c.status !== "pass")).toEqual([]);
    expect(render.renderer).toMatchObject({ provider: null, threads: 1, bitexact: true });
    const key = (await rows("SELECT output_key FROM renders WHERE id=$1", [render.id]))[0].output_key as string;
    await store.withLocalFile(key, async (p) => {
      const v = execFileSync("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=width,height,nb_read_frames,r_frame_rate", "-of", "csv=p=0", p], { encoding: "utf8" }).trim();
      expect(v).toBe(`320,180,24/1,${TOTAL}`);
      const a = Number(execFileSync("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "csv=p=0", p], { encoding: "utf8" }).trim());
      expect(a).toBeGreaterThan(59.9); expect(a).toBeLessThan(60.2);
      // The picture really changes scene by scene: each scene shows its own colour, in order.
      const colour = (frame: number) => { const b = execFileSync("ffmpeg", ["-v", "error", "-i", p, "-vf", `select=eq(n\\,${frame}),crop=8:8:16:16,scale=1:1`, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 1e6 }); return `${b[0]! > 128 ? "R" : "-"}${b[1]! > 128 ? "G" : "-"}${b[2]! > 128 ? "B" : "-"}`; };
      const seen: string[] = [];
      for (let k = 0; k < SCENES; k++) seen.push(colour(k * SCENE_FRAMES + 120));
      expect(seen).toEqual(["R--", "-G-", "--B", "RG-", "-GB", "R-B"]);
    });
    const full = (await call("GET", `/v1/projects/${P}/renders/${render.id}`)).json();
    expect(full.captions.en.split("\n\n").length).toBe(SCENES + 1);   // header plus six cues
    expect(full.captions.en).toContain("PLACEHOLDER SCENE 6");
  });

  it("rebuilds the same minute from its saved inputs alone, byte for byte, and lists every input in the manifest", async () => {
    const again = await call("POST", `/v1/projects/${P}/timeline/revisions/${revision}/renders`, { rebuild: true });
    expect(again.json()).toMatchObject({ status: "succeeded", output_sha256: render.output_sha256, matches_original: true, original_render_id: render.id });
    const m = (await call("GET", `/v1/projects/${P}/timeline/revisions/${revision}/manifest`)).json();
    expect(m.sources).toHaveLength(SCENES + 1 + SCENES);
    expect(m.takes).toEqual([...takes].sort());
    expect(m.timeline).toMatchObject({ duration_frames: TOTAL, fps: 24 });
    // Every picture clip cites a simulated take; none of it came from a provider.
    expect(await rows("SELECT DISTINCT provider FROM gen_jobs")).toEqual([{ provider: "simulated" }]);
    expect((await rows("SELECT count(*)::int n FROM spend_entries WHERE amount_micros <> 0"))[0].n).toBe(0);
  });
});
