import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Synthetic placeholder media for the pilot fixture and the studio tests. Everything is made here with FFmpeg's own test
// sources, so it carries no historical content, no real people and nothing from any provider. Bit-exact flags keep the
// bytes steady for one FFmpeg build.
const base = ["-v", "error", "-y", "-bitexact", "-fflags", "+bitexact"];
export function make(name: string, args: string[]): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "cm-fixture-"));
  try { const out = join(dir, name); execFileSync("ffmpeg", [...base, ...args, out], { stdio: "pipe" }); return readFileSync(out); } finally { rmSync(dir, { recursive: true, force: true }); }
}
export const COLOURS = ["red", "lime", "blue", "yellow", "cyan", "magenta"];
// One scene's picture: a solid colour with a grid, a little longer than the scene so the cut never runs short.
export const pictureFor = (k: number, seconds = 10.5) => make("p.mp4", ["-f", "lavfi", "-i", `color=c=${COLOURS[k - 1]}:s=320x180:r=24:d=${seconds},drawgrid=w=40:h=40:t=2:c=white@0.35,noise=alls=10:allf=t:all_seed=${k}`, "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-g", "24", "-flags:v", "+bitexact"]);
export const music = (seconds = 62) => make("m.mp3", ["-f", "lavfi", "-i", `sine=f=220:d=${seconds}:r=44100`, "-c:a", "libmp3lame", "-b:a", "64k"]);
export const voiceFor = (k: number, seconds = 3.5) => make("v.wav", ["-f", "lavfi", "-i", `sine=f=${400 + k * 40}:d=${seconds}:r=16000`, "-c:a", "pcm_s16le"]);
