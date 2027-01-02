import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxed } from "../media";
// The only provider that exists. It makes no network call and loads no model. It MAKES A REAL FILE (a labelled test pattern: colour bars
// for video and images, plain text for text) so storage, decoding, delivery and the timeline can be exercised end to end. Nothing it
// makes is a model's output, and every caller records it as synthetic.
export type Scenario = "ok" | "corrupt" | "fail" | "slow" | "unplayable";
export type SyntheticKind = "text" | "image" | "image_edit" | "text_to_video" | "image_to_video" | "video_extension";
export type SyntheticOutput = { path: string; mime: string; promisedSha256: string; seconds: number | null };
export class SyntheticFailure extends Error { constructor(readonly code: string, message: string) { super(message); } }

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
export const secondsFor = (payload: Record<string, unknown>) => Math.max(1, Math.min(4, Math.ceil(Number(payload.seconds ?? 1) || 1)));

export async function runSynthetic(a: { requestId: string; requestHash: string; kind: SyntheticKind; payload: Record<string, unknown>; scenario: Scenario },
  onProgress: (pct: number) => Promise<void>, sleep: (ms: number) => Promise<void>): Promise<SyntheticOutput> {
  if (a.scenario === "fail") throw new SyntheticFailure("SYNTHETIC_PROVIDER_ERROR", "The synthetic provider was told to fail this request.");
  for (const pct of [25, 50, 75]) { await onProgress(pct); if (a.scenario === "slow") await sleep(60_000); }
  const dir = await mkdtemp(join(tmpdir(), "cm-synth-"));
  const hue = (parseInt(a.requestHash.slice(0, 8), 16) % 360000) / 1000;
  let path: string, mime: string, seconds: number | null = null;
  if (a.kind === "text") {
    path = join(dir, "out.txt"); mime = "text/plain";
    await writeFile(path, `SYNTHETIC TEXT for request ${a.requestId}\n${String(a.payload.prompt ?? "")}\n`);
  } else if (a.kind === "image" || a.kind === "image_edit") {
    path = join(dir, "out.png"); mime = "image/png";
    await sandboxed("ffmpeg", ["-nostdin", "-v", "error", "-threads", "1", "-f", "lavfi", "-i", "testsrc2=s=320x180:r=1", "-vf", `hue=h=${hue}`, "-frames:v", "1", path], { cwd: dir });
  } else {
    seconds = secondsFor(a.payload); path = join(dir, "out.mp4"); mime = "video/mp4";
    await sandboxed("ffmpeg", ["-nostdin", "-v", "error", "-threads", "1", "-f", "lavfi", "-i", `testsrc2=s=320x180:r=12:d=${seconds}`, "-vf", `hue=h=${hue},format=yuv420p`,
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-movflags", "+faststart", "-an", "-metadata", `comment=SYNTHETIC ${a.requestId}`, path], { cwd: dir, timeoutMs: 60_000 }); // the id in the file keeps every shot distinct, whatever colour it gets
  }
  const { readFile } = await import("node:fs/promises");
  const bytes = await readFile(path);
  if (a.scenario === "unplayable" && mime !== "text/plain") { await writeFile(path, Buffer.concat([bytes.subarray(0, 40), Buffer.alloc(200, 7)])); return { path, mime, promisedSha256: sha(await readFile(path)), seconds }; }
  // `corrupt`: the provider promises a checksum for one thing and hands over another.
  return { path, mime, promisedSha256: a.scenario === "corrupt" ? sha("what was promised") : sha(bytes), seconds };
}
