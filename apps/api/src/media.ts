import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { open } from "node:fs/promises";

const run = promisify(execFile);

// Real decoding of uploaded media with the local FFmpeg tools. This is a
// subprocess with a time limit, a memory/CPU rlimit, a cleared environment, no
// shell and only the `file` protocol. It is NOT an OS-level sandbox: a decoder
// bug could still run with this process's privileges. Production should run
// this in an isolated worker; see docs/security/media-verification.md.

export type MimeType = "video/mp4" | "image/png" | "image/jpeg" | "audio/wav" | "audio/mpeg";

export interface MediaProbe {
  mime: string; demuxer: string; formatName: string; durationSeconds: number | null;
  streams: { type: string; codec: string; width?: number; height?: number; durationSeconds?: number | null }[];
}
export type MediaResult =
  | { ok: true; decoder: string; probe: MediaProbe }
  | { ok: false; reason: string; decoder?: string };

const LIMITS = { timeoutMs: 30_000, maxOutputBytes: 1_000_000, maxPixels: 8192 * 8192, maxSide: 8192, maxVideoSeconds: 600, maxAudioSeconds: 3600, addressSpaceBytes: 4 * 1024 ** 3, cpuSeconds: 60 };

interface Policy {
  demuxer: string; formats: string[]; video: string[]; audio: string[]; minVideo: number; minAudio: number; maxStreams: number;
  signature: (head: Buffer) => boolean; maxSeconds: number | null;
}
const POLICY: Record<MimeType, Policy> = {
  "image/png": { demuxer: "png_pipe", formats: ["png_pipe"], video: ["png"], audio: [], minVideo: 1, minAudio: 0, maxStreams: 1, maxSeconds: null,
    signature: (h) => h.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  "image/jpeg": { demuxer: "jpeg_pipe", formats: ["jpeg_pipe"], video: ["mjpeg"], audio: [], minVideo: 1, minAudio: 0, maxStreams: 1, maxSeconds: null,
    signature: (h) => h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff },
  "video/mp4": { demuxer: "mov", formats: ["mov,mp4,m4a,3gp,3g2,mj2"], video: ["h264", "hevc", "av1"], audio: ["aac", "mp3"], minVideo: 1, minAudio: 0, maxStreams: 4, maxSeconds: LIMITS.maxVideoSeconds,
    signature: (h) => h.subarray(4, 8).toString("latin1") === "ftyp" },
  "audio/wav": { demuxer: "wav", formats: ["wav"], video: [], audio: ["pcm_s16le", "pcm_s24le", "pcm_f32le", "pcm_u8"], minVideo: 0, minAudio: 1, maxStreams: 1, maxSeconds: LIMITS.maxAudioSeconds,
    signature: (h) => h.subarray(0, 4).toString("latin1") === "RIFF" && h.subarray(8, 12).toString("latin1") === "WAVE" },
  "audio/mpeg": { demuxer: "mp3", formats: ["mp3"], video: [], audio: ["mp3"], minVideo: 0, minAudio: 1, maxStreams: 1, maxSeconds: LIMITS.maxAudioSeconds,
    // An ID3 tag or an MPEG audio frame sync.
    signature: (h) => h.subarray(0, 3).toString("latin1") === "ID3" || (h[0] === 0xff && ((h[1] ?? 0) & 0xe0) === 0xe0) },
};

let versionCache: Promise<string> | undefined;
export function decoderVersion(): Promise<string> {
  versionCache ??= (async () => {
    const first = async (bin: string) => (await run(bin, ["-version"], { timeout: 5000, env: { PATH: "/usr/bin:/bin" }, maxBuffer: 100_000 })).stdout.split("\n")[0]?.trim() ?? "";
    return `${await first("ffmpeg")}; ${await first("ffprobe")}`;
  })();
  versionCache.catch(() => { versionCache = undefined; });
  return versionCache;
}

// prlimit caps address space and CPU time for the child when it is available.
// The renderer runs longer jobs under the same limits by passing its own time and CPU allowance.
// Network isolation: every child runs in its own empty network namespace when the host allows it, so it cannot open a socket to anything,
// not even to this machine's loopback. Where the host refuses (no permission to create a namespace) the helper says so and, if
// CM_REQUIRE_EGRESS_ISOLATION=1, the child is refused instead of run unisolated.
let isolation: Promise<"network-namespace" | "none"> | undefined;
export function egressIsolation(): Promise<"network-namespace" | "none"> {
  // CM_EGRESS_ISOLATION=off is for a host known not to allow namespaces (and for tests): the answer is then plainly "none", never a guess.
  isolation ??= process.env.CM_EGRESS_ISOLATION === "off" ? Promise.resolve("none" as const) : run("unshare", ["-n", "true"], { timeout: 5000, env: { PATH: "/usr/bin:/bin" } }).then(() => "network-namespace" as const, () => "none" as const);
  return isolation;
}
export async function sandboxed(bin: string, args: string[], over: { timeoutMs?: number; cpuSeconds?: number; maxOutputBytes?: number; cwd?: string; fsizeBytes?: number } = {}) {
  const limits = [`--as=${LIMITS.addressSpaceBytes}`, `--cpu=${over.cpuSeconds ?? LIMITS.cpuSeconds}`, ...(over.fsizeBytes ? [`--fsize=${over.fsizeBytes}`] : [])];
  const iso = await egressIsolation();
  if (iso === "none" && process.env.CM_REQUIRE_EGRESS_ISOLATION === "1") throw new Error("EGRESS_ISOLATION_UNAVAILABLE: this host cannot create a network namespace, so the child process was not started");
  const wrap = iso === "network-namespace" ? ["unshare", "-n", "--"] : [];
  return run(wrap[0] ?? "prlimit", [...wrap.slice(1), ...(wrap.length ? ["prlimit"] : []), ...limits, "--", bin, ...args], { timeout: over.timeoutMs ?? LIMITS.timeoutMs, killSignal: "SIGKILL", maxBuffer: over.maxOutputBytes ?? LIMITS.maxOutputBytes, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, encoding: "utf8", cwd: over.cwd });
}
export const demuxerFor = (mime: string) => POLICY[mime as MimeType]?.demuxer;
const tail = (e: unknown) => String((e as { stderr?: string }).stderr || (e as Error).message || e).trim().split("\n").slice(-3).join(" | ").slice(0, 400);

export async function verifyMedia(path: string, mime: string): Promise<MediaResult> {
  const policy = POLICY[mime as MimeType];
  if (!policy) return { ok: false, reason: `Media type ${mime} is not allowed` };
  let decoder: string;
  try { decoder = await decoderVersion(); } catch (e) { return { ok: false, reason: `Media tools are not available: ${tail(e)}` }; }

  const fh = await open(path, "r");
  const head = Buffer.alloc(16);
  try { await fh.read(head, 0, 16, 0); } finally { await fh.close(); }
  if (!policy.signature(head)) return { ok: false, decoder, reason: `The file does not start like ${mime}` };

  // Force the demuxer so the file cannot be re-interpreted as another format,
  // and allow only the plain file protocol so no network or concat input works.
  const common = ["-protocol_whitelist", "file", "-f", policy.demuxer];
  let probeJson: { format?: { format_name?: string; duration?: string }; streams?: { codec_type: string; codec_name: string; width?: number; height?: number; duration?: string }[] };
  try {
    const out = await sandboxed("ffprobe", ["-v", "error", ...common, "-show_entries", "format=format_name,duration:stream=codec_type,codec_name,width,height,duration", "-of", "json", `file:${path}`]);
    probeJson = JSON.parse(out.stdout);
  } catch (e) { return { ok: false, decoder, reason: `The file could not be read as ${mime}: ${tail(e)}` }; }

  const formatName = probeJson.format?.format_name ?? "";
  const streams = (probeJson.streams ?? []).map((s) => ({ type: s.codec_type, codec: s.codec_name, width: s.width, height: s.height, durationSeconds: s.duration !== undefined && Number.isFinite(Number(s.duration)) ? Number(s.duration) : null }));
  const durationSeconds = probeJson.format?.duration !== undefined && Number.isFinite(Number(probeJson.format.duration)) ? Number(probeJson.format.duration) : null;
  const probe: MediaProbe = { mime, demuxer: policy.demuxer, formatName, durationSeconds, streams };

  const fail = (reason: string): MediaResult => ({ ok: false, decoder, reason });
  if (!policy.formats.includes(formatName)) return fail(`The container is ${formatName || "unknown"}, not ${mime}`);
  if (streams.length === 0 || streams.length > policy.maxStreams) return fail("The file has an unexpected number of streams");
  const video = streams.filter((s) => s.type === "video"), audio = streams.filter((s) => s.type === "audio");
  if (video.length + audio.length !== streams.length) return fail("The file has data or subtitle streams, which are not allowed");
  if (video.length < policy.minVideo || audio.length < policy.minAudio) return fail("The file is missing a required stream");
  if (video.some((s) => !policy.video.includes(s.codec))) return fail(`Video codec ${video.map((s) => s.codec).join(",")} is not allowed`);
  if (audio.some((s) => !policy.audio.includes(s.codec))) return fail(`Audio codec ${audio.map((s) => s.codec).join(",")} is not allowed`);
  for (const s of video) {
    if (!s.width || !s.height || s.width > LIMITS.maxSide || s.height > LIMITS.maxSide || s.width * s.height > LIMITS.maxPixels) return fail("The picture size is missing or too large");
  }
  if (policy.maxSeconds !== null) {
    if (durationSeconds === null || durationSeconds <= 0) return fail("The duration is missing");
    if (durationSeconds > policy.maxSeconds) return fail(`The duration ${durationSeconds}s is over the ${policy.maxSeconds}s limit`);
  }

  // Full bounded decode of every stream: -xerror stops at the first decode error.
  try {
    await sandboxed("ffmpeg", ["-v", "error", "-nostdin", "-xerror", "-threads", "1", ...common, "-i", `file:${path}`, "-map", "0", "-f", "null", "-"]);
  } catch (e) { return fail(`The file did not decode cleanly: ${tail(e)}`); }
  return { ok: true, decoder, probe };
}
