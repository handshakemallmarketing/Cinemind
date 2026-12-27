import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Small, valid media made by the same FFmpeg the decoder uses. Output is
// bit-exact for a given FFmpeg build, so the bytes are stable between runs on
// one machine; tests hash whatever bytes they get and never hard-code a digest.
export type Format = "png" | "jpeg" | "mp4" | "wav" | "mp3";
export const MIME: Record<Format, string> = { png: "image/png", jpeg: "image/jpeg", mp4: "video/mp4", wav: "audio/wav", mp3: "audio/mpeg" };
const base = ["-v", "error", "-y", "-bitexact", "-fflags", "+bitexact"];
const cache = new Map<string, Buffer>();

// `seed` varies the picture or tone so different tests get different checksums.
export function media(format: Format, seed = 0): Buffer {
  const key = `${format}:${seed}`;
  const hit = cache.get(key);
  if (hit) return hit;
  const dir = mkdtempSync(join(tmpdir(), "cm-media-"));
  const out = join(dir, `m.${format === "jpeg" ? "jpg" : format}`);
  const colour = ["red", "green", "blue", "yellow", "white"][seed % 5], size = `${16 + (seed % 7) * 2}x${16 + (seed % 5) * 2}`;
  const freq = 220 + seed * 10;
  const args: Record<Format, string[]> = {
    png: ["-f", "lavfi", "-i", `color=c=${colour}:s=${size}:d=0.04:r=25`, "-frames:v", "1", "-flags:v", "+bitexact"],
    jpeg: ["-f", "lavfi", "-i", `color=c=${colour}:s=${size}:d=0.04:r=25`, "-frames:v", "1", "-flags:v", "+bitexact"],
    mp4: ["-f", "lavfi", "-i", `color=c=${colour}:s=64x64:d=0.5:r=10`, "-f", "lavfi", "-i", `sine=f=${freq}:d=0.5:r=8000`, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "-flags", "+bitexact", "-movflags", "+faststart"],
    wav: ["-f", "lavfi", "-i", `sine=f=${freq}:d=0.25:r=8000`, "-c:a", "pcm_s16le"],
    mp3: ["-f", "lavfi", "-i", `sine=f=${freq}:d=0.5:r=22050`, "-c:a", "libmp3lame"],
  };
  try { execFileSync("ffmpeg", [...base, ...args[format], out], { stdio: "pipe" }); return remember(key, readFileSync(out)); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
function remember(key: string, b: Buffer) { cache.set(key, b); return b; }
