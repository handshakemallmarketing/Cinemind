import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { validateTimeline, FPS, type Clip } from "../../../packages/domain/src/timeline";
import { Problem } from "./problem";
import { canonical, sha, type PathProblem } from "./screenplay";
import { unverifiedAmong } from "./media-evidence";

// The edit decision list. Frames are whole frames at 24 per second; clips point at verified
// media and a frame range inside it. Nothing here touches the media.

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const EDL_SCHEMA = "cm.timeline.v1";
export const MAX_FRAMES = FPS * 600;
export type MediaItem = { id?: string; label?: string; asset_version_id: string; src_in_frame: number; src_out_frame: number; start_frame: number; take_id?: string; gain_db?: number };
export type CaptionItem = { id?: string; text: string; start_frame: number; duration_frames: number; language: string };
export type Track = { id?: string; kind: "video" | "audio" | "caption"; name: string; items: (MediaItem | CaptionItem)[] };
export type TimelineInput = { base_revision: number; width?: number; height?: number; tracks: Track[] };
export type Edl = { schema: string; fps: number; width: number; height: number; tracks: (Omit<Track, "id" | "items"> & { id: string; items: ({ id: string } & (MediaItem | CaptionItem))[] })[] };
export type Warning = { code: string; message: string; track_id?: string; at_frame?: number; frames?: number };

export function validateTimelineInput(input: unknown): { ok: true; doc: TimelineInput } | { ok: false; problems: PathProblem[] } {
  const problems: PathProblem[] = [];
  const bad = (path: string, message: string) => { problems.push({ path, message }); };
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const only = (o: Record<string, unknown>, path: string, allowed: string[]) => { for (const k of Object.keys(o)) if (!allowed.includes(k)) bad(`${path}/${k}`, "This field is not part of the timeline format"); };
  const frame = (v: unknown, path: string, min = 0) => { if (!Number.isSafeInteger(v) || (v as number) < min || (v as number) > MAX_FRAMES) bad(path, `Must be a whole number of frames from ${min} to ${MAX_FRAMES}`); };
  const text = (v: unknown, path: string, max: number, required = true) => {
    if (v === undefined && !required) return;
    // eslint-disable-next-line no-control-regex
    if (typeof v !== "string" || !v.trim() || v.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(v)) bad(path, `Must be 1 to ${max} characters of text`);
  };
  const uuid = (v: unknown, path: string, required: boolean) => { if (v === undefined && !required) return; if (typeof v !== "string" || !UUID.test(v)) bad(path, "Must be an ID"); };
  if (!isObj(input)) return { ok: false, problems: [{ path: "", message: "Must be an object" }] };
  only(input, "", ["base_revision", "width", "height", "tracks"]);
  if (!Number.isInteger(input.base_revision) || (input.base_revision as number) < 0) bad("/base_revision", "Must be a whole number, 0 for the first revision");
  for (const k of ["width", "height"] as const) if (input[k] !== undefined && (!Number.isInteger(input[k]) || (input[k] as number) < 16 || (input[k] as number) > 3840 || (input[k] as number) % 2)) bad(`/${k}`, "Must be an even whole number from 16 to 3840");
  const seen = new Set<string>();
  const dup = (id: unknown, path: string) => { if (typeof id !== "string") return; const k = id.toLowerCase(); if (seen.has(k)) bad(path, "This ID appears twice"); seen.add(k); };
  if (!Array.isArray(input.tracks) || input.tracks.length > 12) bad("/tracks", "Must be a list of at most 12 tracks");
  else input.tracks.forEach((t, i) => {
    const tp = `/tracks/${i}`;
    if (!isObj(t)) return bad(tp, "Must be an object");
    only(t, tp, ["id", "kind", "name", "items"]); uuid(t.id, `${tp}/id`, false); dup(t.id, `${tp}/id`); text(t.name, `${tp}/name`, 80);
    if (!["video", "audio", "caption"].includes(t.kind as string)) bad(`${tp}/kind`, "Must be video, audio or caption");
    if (!Array.isArray(t.items) || t.items.length > 500) return bad(`${tp}/items`, "Must be a list of at most 500 items");
    t.items.forEach((it, j) => {
      const ip = `${tp}/items/${j}`;
      if (!isObj(it)) return bad(ip, "Must be an object");
      uuid(it.id, `${ip}/id`, false); dup(it.id, `${ip}/id`);
      if (t.kind === "caption") {
        only(it, ip, ["id", "text", "start_frame", "duration_frames", "language"]);
        text(it.text, `${ip}/text`, 200); frame(it.start_frame, `${ip}/start_frame`); frame(it.duration_frames, `${ip}/duration_frames`, 1);
        if (typeof it.language !== "string" || !/^[a-z]{2}$/.test(it.language)) bad(`${ip}/language`, "Must be a two-letter language code");
      } else {
        only(it, ip, t.kind === "audio" ? ["id", "label", "asset_version_id", "src_in_frame", "src_out_frame", "start_frame", "take_id", "gain_db"] : ["id", "label", "asset_version_id", "src_in_frame", "src_out_frame", "start_frame", "take_id"]);
        uuid(it.asset_version_id, `${ip}/asset_version_id`, true); uuid(it.take_id, `${ip}/take_id`, false); text(it.label, `${ip}/label`, 100, false);
        frame(it.src_in_frame, `${ip}/src_in_frame`); frame(it.src_out_frame, `${ip}/src_out_frame`, 1); frame(it.start_frame, `${ip}/start_frame`);
        if (Number.isInteger(it.src_in_frame) && Number.isInteger(it.src_out_frame) && (it.src_out_frame as number) <= (it.src_in_frame as number)) bad(`${ip}/src_out_frame`, "Must be after src_in_frame");
        if (it.gain_db !== undefined && (typeof it.gain_db !== "number" || !Number.isFinite(it.gain_db) || it.gain_db < -60 || it.gain_db > 12)) bad(`${ip}/gain_db`, "Must be a number from -60 to 12");
      }
    });
  });
  return problems.length ? { ok: false, problems } : { ok: true, doc: input as unknown as TimelineInput };
}

const lengthOf = (it: MediaItem | CaptionItem) => ("duration_frames" in it ? it.duration_frames : it.src_out_frame - it.src_in_frame);
const asClip = (it: MediaItem | CaptionItem): Clip => "duration_frames" in it
  ? { assetVersionId: "caption", inFrame: 0, outFrame: it.duration_frames, startFrame: it.start_frame }
  : { assetVersionId: it.asset_version_id, inFrame: it.src_in_frame, outFrame: it.src_out_frame, startFrame: it.start_frame };

// How many whole frames of one kind (picture or sound) a verified file really holds, or null when that was not recorded.
// Older evidence has only the container length, which is trustworthy for a file with one stream.
export function framesAvailable(s: { streams: { type: string; durationSeconds?: number | null }[]; duration_seconds: number | null }, kind: "video" | "audio"): number | null {
  const mine = s.streams.filter((x) => x.type === kind);
  if (!mine.length) return null;
  const known = mine.map((x) => x.durationSeconds).filter((d): d is number => typeof d === "number");
  const secs = known.length === mine.length ? Math.max(...known) : s.streams.length === 1 ? s.duration_seconds : null;
  return secs === null ? null : Math.floor(secs * FPS + 1e-6);
}

export type SourceRecord = { asset_version_id: string; sha256: string; bytes: number; mime: string; verification_id: string; decoder: string; duration_seconds: number | null; streams: { type: string; codec: string; width?: number; height?: number; durationSeconds?: number | null }[]; max_frames: number | null };

// Builds the stored EDL: checks every clip against verified media and a frame range that exists,
// gives new tracks and items their IDs, and reports what is worth knowing but not fatal.
export async function assemble(c: PoolClient, projectId: string, input: TimelineInput, previous: Edl | null): Promise<{ edl: Edl; sources: SourceRecord[]; warnings: Warning[]; duration: number }> {
  const problems: PathProblem[] = [];
  const bad = (path: string, message: string) => problems.push({ path, message });
  const known = new Set<string>();
  for (const t of previous?.tracks ?? []) { known.add(t.id.toLowerCase()); for (const it of t.items) known.add(it.id.toLowerCase()); }
  const idFor = (given: string | undefined, path: string) => {
    if (given === undefined) return randomUUID();
    if (!known.has(given.toLowerCase())) bad(path, "This ID is not in the previous revision; leave it out for a new one");
    return given;
  };

  const versionIds = [...new Set(input.tracks.flatMap((t) => t.kind === "caption" ? [] : (t.items as MediaItem[]).map((m) => m.asset_version_id.toLowerCase())))];
  const unverified = new Set((await unverifiedAmong(c, versionIds)).map((x) => x.toLowerCase()));
  const rows = versionIds.length ? (await c.query(
    `SELECT v.id, v.sha256, v.bytes::text AS bytes, v.mime, m.id AS verification_id, m.decoder, m.probe FROM asset_versions v
       JOIN LATERAL (SELECT * FROM media_verifications x WHERE x.tenant_id=v.tenant_id AND x.asset_version_id=v.id AND x.status='verified' ORDER BY x.seq DESC LIMIT 1) m ON true
     WHERE v.id = ANY($1::uuid[])`, [versionIds])).rows : [];
  const src = new Map<string, SourceRecord>();
  for (const r of rows) {
    const secs = typeof r.probe?.durationSeconds === "number" ? r.probe.durationSeconds : null;
    src.set(String(r.id).toLowerCase(), { asset_version_id: r.id, sha256: r.sha256, bytes: Number(r.bytes), mime: r.mime, verification_id: r.verification_id, decoder: r.decoder, duration_seconds: secs, streams: r.probe?.streams ?? [], max_frames: secs === null ? null : Math.floor(secs * FPS + 1e-6) });
  }
  const takeIds = [...new Set(input.tracks.flatMap((t) => t.kind === "caption" ? [] : (t.items as MediaItem[]).filter((m) => m.take_id).map((m) => m.take_id!.toLowerCase())))];
  const takesHere = new Set((takeIds.length ? (await c.query("SELECT id FROM takes WHERE id = ANY($1::uuid[]) AND project_id=$2", [takeIds, projectId])).rows : []).map((r) => String(r.id).toLowerCase()));

  const warnings: Warning[] = [];
  let duration = 0;
  const tracks: Edl["tracks"] = input.tracks.map((t, i) => {
    const tid = idFor(t.id, `/tracks/${i}/id`);
    const items = t.items.map((it, j) => {
      const ip = `/tracks/${i}/items/${j}`;
      const id = idFor(it.id, `${ip}/id`);
      if (t.kind !== "caption") {
        const m = it as MediaItem; const s = src.get(m.asset_version_id.toLowerCase());
        if (unverified.has(m.asset_version_id.toLowerCase()) || !s) bad(`${ip}/asset_version_id`, s ? "This media is not verified" : "This media was not found or is not verified");
        else if (s.max_frames === null) bad(`${ip}/asset_version_id`, "Still images cannot be placed on the timeline yet");
        else {
          // The range must exist in the stream this track uses: a file's audio can outlast its picture.
          if (!s.streams.some((x) => x.type === t.kind)) bad(`${ip}/asset_version_id`, `This media has no ${t.kind} stream`);
          else {
            const have = framesAvailable(s, t.kind);
            if (have === null) bad(`${ip}/asset_version_id`, `The length of this media's ${t.kind} stream was not recorded; check the media again`);
            else if (m.src_out_frame > have) bad(`${ip}/src_out_frame`, `The ${t.kind} in this source has only ${have} frames`);
          }
        }
        if (m.take_id && !takesHere.has(m.take_id.toLowerCase())) bad(`${ip}/take_id`, "This take is not in this project");
      }
      return { ...it, id } as Edl["tracks"][number]["items"][number];
    });
    for (const issue of validateTimeline(items.map(asClip))) {
      if (issue.kind === "overlap") bad(`/tracks/${i}`, `Two items overlap for ${issue.frames} frames from frame ${issue.atFrame}; use another track to layer`);
      else if (issue.kind === "gap") warnings.push({ code: t.kind === "video" ? "VIDEO_GAP" : "TRACK_GAP", message: t.kind === "video" ? "There is nothing on the video track here, so the render would be black" : "There is a gap on this track", track_id: tid, at_frame: issue.atFrame, frames: issue.frames });
    }
    const end = items.reduce((m, it) => Math.max(m, it.start_frame + lengthOf(it)), 0);
    if (end > MAX_FRAMES) bad(`/tracks/${i}`, `The track is longer than the ${MAX_FRAMES / FPS} second limit`);
    duration = Math.max(duration, end);
    const first = items.length ? Math.min(...items.map((it) => it.start_frame)) : 0;
    if (t.kind === "video" && items.length && first > 0) warnings.push({ code: "VIDEO_GAP", message: "The video track starts late, so the render would start black", track_id: tid, at_frame: 0, frames: first });
    return { id: tid, kind: t.kind, name: t.name, items: items.sort((a, b) => a.start_frame - b.start_frame || a.id.localeCompare(b.id)) };
  });
  if (problems.length) throw new Problem(422, "INVALID_TIMELINE", "The timeline is not valid", "Fix the listed items and save again.", { problems });
  const videoEnd = Math.max(0, ...tracks.filter((t) => t.kind === "video").flatMap((t) => t.items.map((it) => it.start_frame + lengthOf(it))));
  for (const t of tracks.filter((x) => x.kind !== "video")) {
    const end = Math.max(0, ...t.items.map((it) => it.start_frame + lengthOf(it)));
    if (end > videoEnd) warnings.push({ code: "PAST_PICTURE", message: `This ${t.kind} track runs ${end - videoEnd} frames past the end of the picture`, track_id: t.id, at_frame: videoEnd, frames: end - videoEnd });
  }
  if (!tracks.some((t) => t.kind === "video" && t.items.length)) warnings.push({ code: "NO_PICTURE", message: "The timeline has no video yet" });
  const edl: Edl = { schema: EDL_SCHEMA, fps: FPS, width: input.width ?? 1920, height: input.height ?? 1080, tracks };
  return { edl, sources: [...src.values()].sort((a, b) => a.asset_version_id.localeCompare(b.asset_version_id)), warnings, duration };
}

export const edlHash = (e: Edl) => sha(e);

// What changed between two revisions, item by item, plus the settings and tracks around them.
export function compare(a: Edl, b: Edl) {
  const flat = (e: Edl) => new Map(e.tracks.flatMap((t) => t.items.map((it) => [it.id, { track_id: t.id, kind: t.kind, it }] as const)));
  const A = flat(a), B = flat(b);
  const added: string[] = [], removed: string[] = [], changed: string[] = [], retimed: string[] = [], moved_track: string[] = [];
  for (const [id, x] of B) {
    const o = A.get(id);
    if (!o) { added.push(id); continue; }
    const { start_frame: s1, ...r1 } = o.it as unknown as Record<string, unknown>; const { start_frame: s2, ...r2 } = x.it as unknown as Record<string, unknown>;
    if (JSON.stringify(canonical(r1)) !== JSON.stringify(canonical(r2))) changed.push(id);
    else if (s1 !== s2) retimed.push(id);
    if (o.track_id !== x.track_id) moved_track.push(id);
  }
  for (const id of A.keys()) if (!B.has(id)) removed.push(id);
  const tracks = {
    added: b.tracks.filter((t) => !a.tracks.some((u) => u.id === t.id)).map((t) => t.id),
    removed: a.tracks.filter((t) => !b.tracks.some((u) => u.id === t.id)).map((t) => t.id),
    changed: b.tracks.filter((t) => { const o = a.tracks.find((u) => u.id === t.id); return o && (o.kind !== t.kind || o.name !== t.name); }).map((t) => t.id),
    reordered: JSON.stringify(a.tracks.filter((t) => b.tracks.some((u) => u.id === t.id)).map((t) => t.id)) !== JSON.stringify(b.tracks.filter((t) => a.tracks.some((u) => u.id === t.id)).map((t) => t.id)),
  };
  const settings = { fps: a.fps !== b.fps, width: a.width !== b.width, height: a.height !== b.height };
  const same = [added, removed, changed, retimed, moved_track, tracks.added, tracks.removed, tracks.changed].every((l) => l.length === 0) && !tracks.reordered && !Object.values(settings).some(Boolean);
  return { items: { added, removed, changed, retimed, moved_track }, tracks, settings, same };
}

// Everything needed to rebuild this cut from stored facts. It reads only the saved revision.
export function manifestOf(rev: { revision_no: number; edl: Edl; edl_hash: string; duration_frames: number; sources: SourceRecord[]; project_id: string }) {
  const body = {
    schema: "cm.export-manifest.v1",
    project_id: rev.project_id,
    timeline: { revision_no: rev.revision_no, edl_hash: rev.edl_hash, fps: rev.edl.fps, width: rev.edl.width, height: rev.edl.height, duration_frames: rev.duration_frames },
    edl: rev.edl,
    sources: rev.sources,
    takes: [...new Set(rev.edl.tracks.flatMap((t) => t.items.flatMap((it) => ("take_id" in it && it.take_id ? [it.take_id] : []))))].sort(),
    renderer: null as null,
    note: "This lists the inputs a render uses and contains no generated media. A render is built from it with local tools only and needs no generation provider; renders are recorded separately.",
  };
  return { ...body, manifest_hash: sha(body) };
}
