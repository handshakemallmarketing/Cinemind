import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decoderVersion, demuxerFor, sandboxed, verifyMedia, type MediaProbe } from "./media";
import { sha } from "./screenplay";
import type { CaptionItem, Edl, MediaItem } from "./timeline";

// The private render: a saved timeline revision becomes one MP4 using only the local FFmpeg, the
// saved edit list and the stored source files. It never contacts a generation provider.
// Everything that decides the bytes is fixed: one thread, bit-exact flags, stripped metadata, and the
// filter plan itself, whose hash is recorded next to the FFmpeg version so a rebuild can be compared.

export const PROFILE = "cm.render.v1";
export const LIMITS = { maxClips: 40, maxSources: 16, maxSeconds: 600, timeoutMs: 300_000, cpuSeconds: 280, maxOutputBytes: 1024 ** 3 };
const AUDIO_RATE = 48000, SAMPLES_PER_FRAME = AUDIO_RATE / 24;

export type Source = { asset_version_id: string; mime: string };
export type Plan = { inputs: { versionId: string; mime: string }[]; filter: string; args: string[]; planHash: string; videoFrames: number; audioSamples: number; clips: number };
export class RenderRefused extends Error { constructor(public code: string, message: string) { super(message); } }

const items = (e: Edl, kind: "video" | "audio") => e.tracks.filter((t) => t.kind === kind).flatMap((t) => t.items as unknown as MediaItem[]);

// Pure: the same revision and sources always give the same plan, with input files left as placeholders.
export function buildPlan(edl: Edl, durationFrames: number, sources: Source[]): Plan {
  const video = items(edl, "video"), audio = items(edl, "audio");
  if (durationFrames <= 0) throw new RenderRefused("EMPTY_TIMELINE", "The timeline has nothing in it to render");
  if (durationFrames > LIMITS.maxSeconds * 24) throw new RenderRefused("TOO_LONG", `Renders are limited to ${LIMITS.maxSeconds} seconds`);
  if (video.length + audio.length > LIMITS.maxClips) throw new RenderRefused("RENDER_TOO_LARGE", `A render can use at most ${LIMITS.maxClips} clips`);
  const mime = new Map(sources.map((s) => [s.asset_version_id.toLowerCase(), s.mime]));
  const order: string[] = [];
  for (const it of [...video, ...audio]) { const id = it.asset_version_id.toLowerCase(); if (!order.includes(id)) order.push(id); }
  if (order.length > LIMITS.maxSources) throw new RenderRefused("RENDER_TOO_LARGE", `A render can use at most ${LIMITS.maxSources} different source files`);
  for (const id of order) if (!mime.get(id) || !demuxerFor(mime.get(id)!)) throw new RenderRefused("SOURCE_MISSING", "A source file is not recorded for this revision");

  const W = edl.width, H = edl.height, T = durationFrames * SAMPLES_PER_FRAME;
  const f: string[] = [];
  // Picture: a black canvas, with each clip laid on it in track order (later tracks on top).
  const vUse = new Map<string, number>(); video.forEach((it) => vUse.set(it.asset_version_id.toLowerCase(), (vUse.get(it.asset_version_id.toLowerCase()) ?? 0) + 1));
  const vSeen = new Map<string, number>();
  for (const id of order) if (vUse.has(id)) { const k = order.indexOf(id), m = vUse.get(id)!; f.push(`[${k}:v:0]fps=24,split=${m}${Array.from({ length: m }, (_, j) => `[v${k}_${j}]`).join("")}`); }
  // The canvas is cut to the exact frame count: an endless source never lets the sound side finish.
  f.push(`color=c=black:s=${W}x${H}:r=24:d=${durationFrames / 24 + 1},trim=end_frame=${durationFrames},format=yuv420p[base0]`);
  let last = "base0";
  video.forEach((it, n) => {
    const id = it.asset_version_id.toLowerCase(), k = order.indexOf(id), j = vSeen.get(id) ?? 0; vSeen.set(id, j + 1);
    f.push(`[v${k}_${j}]trim=start_frame=${it.src_in_frame}:end_frame=${it.src_out_frame},setpts=PTS-STARTPTS+${it.start_frame}/(24*TB),scale=trunc(iw*sar/2)*2:trunc(ih/2)*2,setsar=1,scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=black,setsar=1,format=yuv420p[c${n}]`);
    // Placement comes from the clip's own timestamps. An `enable` expression on frame number is not used: in a chain of
    // overlays `n` does not count output frames, and it silently switched off every clip after the first.
    f.push(`[${last}][c${n}]overlay=eof_action=pass[o${n}]`);
    last = `o${n}`;
  });
  f.push(`[${last}]null[vout]`);
  // Sound: every audio clip is cut to the sample, delayed to its place and mixed; the mix is padded or cut to the picture length.
  const aUse = new Map<string, number>(); audio.forEach((it) => aUse.set(it.asset_version_id.toLowerCase(), (aUse.get(it.asset_version_id.toLowerCase()) ?? 0) + 1));
  const aSeen = new Map<string, number>();
  for (const id of order) if (aUse.has(id)) { const k = order.indexOf(id), m = aUse.get(id)!; f.push(`[${k}:a:0]aresample=${AUDIO_RATE},aformat=channel_layouts=stereo,asplit=${m}${Array.from({ length: m }, (_, j) => `[a${k}_${j}]`).join("")}`); }
  audio.forEach((it, n) => {
    const id = it.asset_version_id.toLowerCase(), k = order.indexOf(id), j = aSeen.get(id) ?? 0; aSeen.set(id, j + 1);
    const gain = typeof it.gain_db === "number" && it.gain_db !== 0 ? `,volume=${it.gain_db}dB` : "";
    const delay = it.start_frame > 0 ? `,adelay=${it.start_frame * SAMPLES_PER_FRAME}S:all=1` : "";
    f.push(`[a${k}_${j}]atrim=start_sample=${it.src_in_frame * SAMPLES_PER_FRAME}:end_sample=${it.src_out_frame * SAMPLES_PER_FRAME},asetpts=PTS-STARTPTS${gain}${delay}[m${n}]`);
  });
  if (audio.length === 0) f.push(`anullsrc=r=${AUDIO_RATE}:cl=stereo:d=${durationFrames / 24 + 1},atrim=end_sample=${T}[aout]`);
  else {
    const ins = audio.map((_, n) => `[m${n}]`).join("");
    f.push(audio.length > 1 ? `${ins}amix=inputs=${audio.length}:normalize=0:duration=longest:dropout_transition=0,apad=whole_len=${T},atrim=end_sample=${T}[aout]` : `${ins}apad=whole_len=${T},atrim=end_sample=${T}[aout]`);
  }
  const filter = f.join(";\n");
  const inputs = order.map((id) => ({ versionId: id, mime: mime.get(id)! }));
  const args = [
    "-v", "error", "-nostdin", "-y", "-filter_complex_threads", "1",
    // File options apply only to the next file, so every input gets its own decoder limit and the output gets the encoder limit below.
    ...inputs.flatMap((_, k) => ["-threads", "1", "-protocol_whitelist", "file", "-f", demuxerFor(inputs[k]!.mime)!, "-i", `$IN${k}`]),
    "-filter_complex", filter, "-map", "[vout]", "-map", "[aout]", "-frames:v", String(durationFrames),
    "-threads", "1", "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p", "-r", "24", "-g", "24", "-bf", "2",
    "-c:a", "aac", "-b:a", "160k", "-ar", String(AUDIO_RATE), "-ac", "2",
    "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact", "-map_metadata", "-1", "-movflags", "+faststart", "-f", "mp4", "$OUT",
  ];
  return { inputs, filter, args, planHash: sha({ profile: PROFILE, args }), videoFrames: durationFrames, audioSamples: T, clips: video.length + audio.length };
}

const tail = (e: unknown) => String((e as { stderr?: string }).stderr || (e as Error).message || e).trim().split("\n").slice(-4).join(" | ").slice(0, 500);
export async function hashFile(path: string) { const h = createHash("sha256"); for await (const c of createReadStream(path)) h.update(c as Buffer); return h.digest("hex"); }

export type Check = { check: string; status: "pass" | "warn" | "fail"; detail: string };
export type Built = { ok: true; path: string; probe: MediaProbe; decoder: string; checks: Check[]; qc_status: "pass" | "warn" | "fail" } | { ok: false; failure: string };

// Runs FFmpeg on already-located source files and checks what came out. `dir` is a private working folder.
// Frames of the finished film that no picture clip covers, across all video tracks together.
export function blackFramesOf(edl: Edl, durationFrames: number): number {
  const spans = items(edl, "video").map((it) => [Math.max(0, it.start_frame), Math.min(durationFrames, it.start_frame + (it.src_out_frame - it.src_in_frame))] as const)
    .filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let covered = 0, reach = 0;
  for (const [a, b] of spans) { const from = Math.max(a, reach); if (b > from) { covered += b - from; reach = b; } }
  return durationFrames - covered;
}

export async function renderFiles(plan: Plan, inputPaths: string[], dir: string, blackFrames: number, hasAudioClips: boolean): Promise<Built> {
  const out = join(dir, "render.mp4");
  const args = plan.args.map((a) => a.startsWith("$IN") ? `file:${inputPaths[Number(a.slice(3))]}` : a === "$OUT" ? out : a);
  try { await sandboxed("ffmpeg", args, { timeoutMs: LIMITS.timeoutMs, cpuSeconds: LIMITS.cpuSeconds, fsizeBytes: LIMITS.maxOutputBytes, cwd: dir }); }
  catch (e) { return { ok: false, failure: `FFmpeg could not build the film: ${tail(e)}` }; }
  const verdict = await verifyMedia(out, "video/mp4");
  if (!verdict.ok) return { ok: false, failure: `The finished film did not decode cleanly: ${verdict.reason}` };
  const probe = verdict.probe, v = probe.streams.find((s) => s.type === "video"), a = probe.streams.find((s) => s.type === "audio");
  const checks: Check[] = [{ check: "decodes", status: "pass", detail: "Every stream decoded with no errors" }];
  const edl = { w: Number(plan.filter.match(/color=c=black:s=(\d+)x(\d+)/)?.[1]), h: Number(plan.filter.match(/color=c=black:s=(\d+)x(\d+)/)?.[2]) };
  checks.push(v && v.width === edl.w && v.height === edl.h ? { check: "picture_size", status: "pass", detail: `${v.width}x${v.height}` } : { check: "picture_size", status: "fail", detail: `Expected ${edl.w}x${edl.h}, found ${v?.width}x${v?.height}` });
  let frames = NaN, rate = "";
  try {
    const r = await sandboxed("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,r_frame_rate", "-of", "json", `file:${out}`], { timeoutMs: 60_000 });
    const s = JSON.parse(r.stdout).streams?.[0]; frames = Number(s?.nb_read_frames); rate = String(s?.r_frame_rate ?? "");
  } catch (e) { checks.push({ check: "frame_count", status: "fail", detail: `The frames could not be counted: ${tail(e)}` }); }
  if (!Number.isNaN(frames)) checks.push(frames === plan.videoFrames ? { check: "frame_count", status: "pass", detail: `${frames} frames` } : { check: "frame_count", status: "fail", detail: `Expected ${plan.videoFrames} frames, found ${frames}` });
  checks.push(rate === "24/1" ? { check: "frame_rate", status: "pass", detail: "24 frames per second" } : { check: "frame_rate", status: "fail", detail: `Expected 24/1, found ${rate || "unknown"}` });
  const want = plan.videoFrames / 24;
  if (!a) checks.push({ check: "audio_present", status: "fail", detail: "The film has no sound track" });
  else {
    checks.push({ check: "audio_present", status: "pass", detail: `${a.codec}` });
    const d = a.durationSeconds ?? null;
    checks.push(d !== null && Math.abs(d - want) <= 0.1 ? { check: "audio_length", status: "pass", detail: `${d.toFixed(3)} s against ${want.toFixed(3)} s of picture` } : { check: "audio_length", status: "fail", detail: `Sound is ${d === null ? "of unknown length" : `${d.toFixed(3)} s`}, picture is ${want.toFixed(3)} s` });
    try {
      const r = await sandboxed("ffmpeg", ["-nostdin", "-hide_banner", "-v", "info", "-i", `file:${out}`, "-vn", "-af", "volumedetect", "-f", "null", "-"], { timeoutMs: 60_000 });
      const text = `${r.stderr}${r.stdout}`, max = Number(text.match(/max_volume:\s*(-?[\d.]+|-inf) dB/)?.[1] === "-inf" ? -Infinity : text.match(/max_volume:\s*(-?[\d.]+) dB/)?.[1]);
      if (Number.isNaN(max)) checks.push({ check: "audio_level", status: "warn", detail: "The sound level could not be measured" });
      else if (max >= -0.1) checks.push({ check: "audio_level", status: "warn", detail: `Peak is ${max} dB, so the sound may be clipped` });
      else if (hasAudioClips && max <= -70) checks.push({ check: "audio_level", status: "warn", detail: "The sound is almost silent although audio clips are placed" });
      else checks.push({ check: "audio_level", status: "pass", detail: `Peak ${max} dB` });
    } catch (e) { checks.push({ check: "audio_level", status: "warn", detail: `The sound level could not be measured: ${tail(e)}` }); }
  }
  checks.push(blackFrames > 0 ? { check: "black_picture", status: "warn", detail: `${blackFrames} frames are black because no picture covers them` } : { check: "black_picture", status: "pass", detail: "Picture covers every frame" });
  const qc_status = checks.some((c) => c.status === "fail") ? "fail" : checks.some((c) => c.status === "warn") ? "warn" : "pass";
  return { ok: true, path: out, probe, decoder: verdict.decoder, checks, qc_status };
}

export async function workDir() { return mkdtemp(join(tmpdir(), "cm-render-")); }
export const dropDir = (dir: string) => rm(dir, { recursive: true, force: true });
export const size = async (p: string) => (await stat(p)).size;
export { decoderVersion };

const stamp = (frames: number) => {
  const ms = Math.round(frames * 1000 / 24), h = Math.floor(ms / 3600000), m = Math.floor(ms / 60000) % 60, s = Math.floor(ms / 1000) % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
};
// A blank line ends a WebVTT cue and "-->" is a timing marker, so line breaks are normalized, blank lines dropped and < > & escaped.
const cueText = (t: string) => t.replace(/\r\n?/g, "\n").replace(/\n(?:[ \t]*\n)+/g, "\n").trim().replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
// Captions are delivered beside the film as WebVTT, one file per language. They are not burned into the picture.
export function captionFiles(edl: Edl): Record<string, string> {
  const by = new Map<string, CaptionItem[]>();
  for (const t of edl.tracks) if (t.kind === "caption") for (const it of t.items as unknown as CaptionItem[]) by.set(it.language, [...(by.get(it.language) ?? []), it]);
  return Object.fromEntries([...by.keys()].sort().map((lang) => [lang, "WEBVTT\n\n" + by.get(lang)!.sort((a, b) => a.start_frame - b.start_frame || a.text.localeCompare(b.text))
    .map((c, i) => `${i + 1}\n${stamp(c.start_frame)} --> ${stamp(c.start_frame + c.duration_frames)}\n${cueText(c.text)}\n`).join("\n")]));
}
