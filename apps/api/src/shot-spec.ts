import type { PoolClient } from "pg";
import { Problem } from "./problem";
import { openConflicts, sceneTiming, snapshotStatus } from "./film-memory";
import { sha, type PathProblem } from "./screenplay";

// A shot specification is what a future generation job would be given: the
// narrative purpose, framing, who and where, the exact lines, the continuity the
// scene must honour, and the exact versions everything came from. It is frozen
// against one production context. Instructions no provider can honour are kept
// in the record and named as unsupported, never silently dropped.

export const SPEC_SCHEMA = "cm.shot-spec.v1";
export const SHOT_SIZES = ["extreme_wide", "wide", "medium", "close_up", "extreme_close_up"] as const;
export const ANGLES = ["eye_level", "high", "low", "overhead", "dutch"] as const;
export const MOVEMENTS = ["static", "pan", "tilt", "dolly", "handheld", "crane", "zoom"] as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Instructions the compiler understands. Anything else is carried but flagged.
const SUPPORTED: Record<string, (v: unknown) => string | null> = {
  lens_mm: (v) => (typeof v === "number" && v >= 10 && v <= 300 ? null : "Must be a number from 10 to 300"),
  aspect_ratio: (v) => (["16:9", "2.39:1", "4:3"].includes(v as string) ? null : "Must be 16:9, 2.39:1 or 4:3"),
  color_palette: (v) => (typeof v === "string" && v.trim() && v.length <= 200 ? null : "Must be 1 to 200 characters of text"),
};

export type SpecInput = {
  context_id: string; base_revision: number; narrative_purpose: string;
  framing: { shot_size: string; angle: string; movement: string; intent?: string };
  character_ids?: string[]; location_refs?: string[]; performance_direction?: { character_id: string; direction: string }[];
  beat_element_id: string; dialogue_element_ids?: string[];
  visual_constraints?: string[]; audio_constraints?: string[]; instructions?: { key: string; value: unknown }[];
};

export function validateSpecInput(input: unknown): { ok: true; value: SpecInput; unsupported: { key: string; value: unknown; reason: string }[] } | { ok: false; problems: PathProblem[] } {
  const problems: PathProblem[] = [];
  const bad = (path: string, message: string) => { problems.push({ path, message }); };
  const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
  const only = (o: Record<string, unknown>, path: string, ok: string[]) => { for (const k of Object.keys(o)) if (!ok.includes(k)) bad(`${path}/${k}`, "This field is not part of the shot specification"); };
  const id = (v: unknown, path: string) => { if (typeof v !== "string" || !UUID.test(v)) bad(path, "Must be an ID"); };
  const txt = (v: unknown, path: string, max: number, req = true) => { if (v === undefined && !req) return; if (typeof v !== "string" || !v.trim() || v.length > max) bad(path, `Must be 1 to ${max} characters of text`); };
  const list = (v: unknown, path: string, max: number): unknown[] => { if (v === undefined) return []; if (!Array.isArray(v) || v.length > max) { bad(path, `Must be a list of at most ${max}`); return []; } return v; };
  const unsupported: { key: string; value: unknown; reason: string }[] = [];
  if (!isObj(input)) return { ok: false, problems: [{ path: "", message: "Must be an object" }] };
  only(input, "", ["context_id", "base_revision", "narrative_purpose", "framing", "character_ids", "location_refs", "performance_direction", "beat_element_id", "dialogue_element_ids", "visual_constraints", "audio_constraints", "instructions"]);
  id(input.context_id, "/context_id"); id(input.beat_element_id, "/beat_element_id");
  if (!Number.isInteger(input.base_revision) || (input.base_revision as number) < 0) bad("/base_revision", "Must be a whole number, 0 for the first specification");
  txt(input.narrative_purpose, "/narrative_purpose", 500);
  if (!isObj(input.framing)) bad("/framing", "Required");
  else {
    only(input.framing, "/framing", ["shot_size", "angle", "movement", "intent"]);
    if (!(SHOT_SIZES as readonly string[]).includes(input.framing.shot_size as string)) bad("/framing/shot_size", `Must be one of ${SHOT_SIZES.join(", ")}`);
    if (!(ANGLES as readonly string[]).includes(input.framing.angle as string)) bad("/framing/angle", `Must be one of ${ANGLES.join(", ")}`);
    if (!(MOVEMENTS as readonly string[]).includes(input.framing.movement as string)) bad("/framing/movement", `Must be one of ${MOVEMENTS.join(", ")}`);
    txt(input.framing.intent, "/framing/intent", 500, false);
  }
  const seen = (xs: unknown[], path: string) => { const s = new Set<string>(); xs.forEach((x, i) => { id(x, `${path}/${i}`); const k = String(x).toLowerCase(); if (s.has(k)) bad(`${path}/${i}`, "Listed twice"); s.add(k); }); };
  seen(list(input.character_ids, "/character_ids", 16), "/character_ids");
  seen(list(input.dialogue_element_ids, "/dialogue_element_ids", 100), "/dialogue_element_ids");
  list(input.location_refs, "/location_refs", 16).forEach((x, i) => txt(x, `/location_refs/${i}`, 120));
  list(input.performance_direction, "/performance_direction", 16).forEach((x, i) => { if (!isObj(x)) return bad(`/performance_direction/${i}`, "Must be an object"); only(x, `/performance_direction/${i}`, ["character_id", "direction"]); id(x.character_id, `/performance_direction/${i}/character_id`); txt(x.direction, `/performance_direction/${i}/direction`, 500); });
  for (const f of ["visual_constraints", "audio_constraints"] as const) list(input[f], `/${f}`, 32).forEach((x, i) => txt(x, `/${f}/${i}`, 300));
  const keys = new Set<string>();
  list(input.instructions, "/instructions", 32).forEach((x, i) => {
    const p = `/instructions/${i}`;
    if (!isObj(x)) return bad(p, "Must be an object");
    only(x, p, ["key", "value"]);
    if (typeof x.key !== "string" || !/^[a-z][a-z0-9_]{0,39}$/.test(x.key)) return bad(`${p}/key`, "Must be lowercase letters, digits and underscores");
    if (keys.has(x.key)) bad(`${p}/key`, "Listed twice"); keys.add(x.key);
    const check = SUPPORTED[x.key];
    if (check) { const e = check(x.value); if (e) bad(`${p}/value`, e); }
    else if (typeof x.value === "string" || typeof x.value === "number" || typeof x.value === "boolean") unsupported.push({ key: x.key, value: x.value, reason: "No provider adapter can honour this instruction yet" });
    else bad(`${p}/value`, "Must be text, a number or true/false");
  });
  return problems.length ? { ok: false, problems } : { ok: true, value: input as unknown as SpecInput, unsupported };
}

export async function compileSpec(c: PoolClient, tenantId: string, projectId: string, shotId: string, v: SpecInput, unsupported: { key: string; value: unknown; reason: string }[]) {
  const fail = (path: string, message: string, status = 422): never => { throw new Problem(status, "INVALID_SPEC", "The shot specification is not valid", message, { problems: [{ path, message }] }); };
  const shot = (await c.query("SELECT sh.id, sh.scene_id FROM shots sh JOIN scenes sc ON sc.tenant_id=sh.tenant_id AND sc.id=sh.scene_id WHERE sh.id=$1 AND sc.project_id=$2", [shotId, projectId])).rows[0];
  if (!shot) throw new Problem(404, "NOT_FOUND", "Shot not found");
  const context = (await c.query("SELECT id, shot_id, shot_version_id, revision, input_version_ids, context_hash FROM production_contexts WHERE id=$1 AND shot_id=$2", [v.context_id, shotId])).rows[0];
  if (!context) return fail("/context_id", "That production context does not belong to this shot", 404);
  const latestCtx = (await c.query("SELECT max(revision)::int r FROM production_contexts WHERE shot_id=$1", [shotId])).rows[0].r;
  if (latestCtx !== context.revision) throw new Problem(409, "CONTEXT_SUPERSEDED", "A newer production context exists for this shot", "Compile against the latest context.");
  const had = (await c.query("SELECT COALESCE(max(revision),0)::int r FROM shot_specs WHERE shot_id=$1", [shotId])).rows[0].r as number;
  if (had !== v.base_revision) throw new Problem(409, "REVISION_CONFLICT", "The shot specification changed since you opened it", `Latest revision is ${had}`);

  // Duration comes from the shot version the context froze, never from the request.
  const dur = (await c.query("SELECT sv.duration_frames, sv.fps FROM artifact_versions av JOIN shot_versions sv ON sv.tenant_id=av.tenant_id AND sv.shot_id=av.logical_id AND sv.version_no=av.version_no WHERE av.id=$1", [context.shot_version_id])).rows[0];
  if (!dur) return fail("/context_id", "The context's shot version could not be read");

  const lookup = async (ids: string[]) => ids.length ? (await c.query(
    `SELECT DISTINCT ON (v.element_id) v.id AS version_id, v.element_id, e.kind, e.scene_id, v.parent_element_id, v.content, v.removed
     FROM sp_element_versions v JOIN sp_elements e ON e.tenant_id=v.tenant_id AND e.id=v.element_id WHERE e.project_id=$2 AND v.element_id = ANY($1::uuid[]) ORDER BY v.element_id, v.version_no DESC`, [ids, projectId])).rows : [];
  const beat = (await lookup([v.beat_element_id]))[0];
  if (!beat || beat.kind !== "beat" || beat.removed) return fail("/beat_element_id", "Not a current beat of this project");
  const beatScene = (await c.query("SELECT e.scene_id FROM sp_element_versions bv JOIN sp_elements e ON e.tenant_id=bv.tenant_id AND e.id=bv.parent_element_id WHERE bv.id=$1", [beat.version_id])).rows[0]?.scene_id;
  if (beatScene !== shot.scene_id) return fail("/beat_element_id", "That beat belongs to a different scene than this shot");

  const dialogueIds = v.dialogue_element_ids ?? [];
  const lines = await lookup(dialogueIds);
  const byId = new Map(lines.map((l) => [String(l.element_id).toLowerCase(), l]));
  const dialogue = dialogueIds.map((d, i) => {
    const l = byId.get(d.toLowerCase());
    if (!l || l.kind !== "dialogue" || l.removed) return fail(`/dialogue_element_ids/${i}`, "Not a current dialogue line of this project");
    if (String(l.parent_element_id).toLowerCase() !== v.beat_element_id.toLowerCase()) return fail(`/dialogue_element_ids/${i}`, "That line belongs to a different beat");
    return { element_id: l.element_id as string, element_version_id: l.version_id as string, character_id: (l.content.character_id as string | undefined) ?? null, speaker: (l.content.speaker as string | undefined) ?? null, text: l.content.text as string, parenthetical: (l.content.parenthetical as string | undefined) ?? null };
  });

  // Every character the shot names, and every one who speaks, must have their identity frozen in the context.
  const charIds = (v.character_ids ?? []).map((x) => x.toLowerCase());
  const dnaByChar = new Map((await c.query("SELECT logical_id, id FROM artifact_versions WHERE id = ANY($1::uuid[]) AND kind='character_dna'", [context.input_version_ids])).rows.map((r) => [String(r.logical_id).toLowerCase(), r.id as string]));
  if (charIds.length && (await c.query("SELECT count(*)::int n FROM characters WHERE id = ANY($1::uuid[]) AND project_id=$2", [charIds, projectId])).rows[0].n !== charIds.length) return fail("/character_ids", "A character is not in this project", 404);
  const characters = charIds.map((cid, i) => { const dna = dnaByChar.get(cid); return dna ? { character_id: cid, dna_version_id: dna } : fail(`/character_ids/${i}`, "This character's identity is not part of the production context"); });
  dialogue.forEach((d, i) => { if (d.character_id && !charIds.includes(d.character_id.toLowerCase())) fail(`/dialogue_element_ids/${i}`, "The speaker is not listed in character_ids"); });
  (v.performance_direction ?? []).forEach((p, i) => { if (!charIds.includes(p.character_id.toLowerCase())) fail(`/performance_direction/${i}/character_id`, "Not listed in character_ids"); });

  // Continuity: a request that contradicts approved chronology stops the compile; otherwise attach the scene's latest snapshot.
  const conflicts = await openConflicts(c, shot.scene_id);
  if (conflicts.length) throw new Problem(409, "CONTINUITY_CONFLICT", "A requested look disagrees with approved chronology", "Withdraw the request or change chronology first.", { conflicts });
  const timing = await sceneTiming(c, shot.scene_id);
  const snap = (await c.query("SELECT id, hash, story_time, state FROM continuity_snapshots WHERE scene_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1", [shot.scene_id])).rows[0];
  const continuity = snap ? { snapshot_id: snap.id as string, snapshot_hash: snap.hash as string, story_time: snap.story_time as number, requirements: (snap.state as { key: string; value: string }[]).map((s) => ({ key: s.key, value: s.value })) }
    : { snapshot_id: null, snapshot_hash: null, story_time: timing?.story_time ?? null, requirements: [] as { key: string; value: string }[] };

  const warnings: string[] = [];
  const words = dialogue.reduce((n, d) => n + d.text.trim().split(/\s+/).length, 0);
  if (words / 2.5 > dur.duration_frames / dur.fps) warnings.push(`The dialogue (${words} words) may not fit in ${(dur.duration_frames / dur.fps).toFixed(1)} seconds`);

  const spec = {
    schema: SPEC_SCHEMA, shot_id: shotId, scene_id: shot.scene_id as string, narrative_purpose: v.narrative_purpose,
    beat: { element_id: v.beat_element_id, element_version_id: beat.version_id as string, purpose: beat.content.purpose as string },
    duration: { frames: dur.duration_frames as number, fps: dur.fps as number },
    framing: v.framing, characters, locations: v.location_refs ?? [], performance_direction: v.performance_direction ?? [], dialogue, continuity,
    visual_constraints: v.visual_constraints ?? [], audio_constraints: v.audio_constraints ?? [],
    instructions: (v.instructions ?? []).map((i) => ({ key: i.key, value: i.value, supported: !unsupported.some((u) => u.key === i.key) })),
    dependency_versions: [...(context.input_version_ids as string[])].sort(),
    context: { id: context.id as string, revision: context.revision as number, hash: context.context_hash as string },
    warnings,
  };
  const sources = [beat.version_id as string, ...dialogue.map((d) => d.element_version_id)];
  return { spec, hash: sha(spec), sources, revision: had + 1, contextId: context.id as string };
}

// Is a stored specification still what the screenplay and context say today?
export async function specStatus(c: PoolClient, spec: { id: string; shot_id: string; context_id: string; revision: number; source_element_version_ids: string[] }) {
  const reasons: { code: string; ids?: string[] }[] = [];
  const latest = (await c.query("SELECT max(revision)::int r FROM shot_specs WHERE shot_id=$1", [spec.shot_id])).rows[0].r;
  if (latest !== spec.revision) reasons.push({ code: "SPEC_SUPERSEDED" });
  const ctx = (await c.query("SELECT revision, (SELECT max(revision)::int FROM production_contexts WHERE shot_id=$1) AS latest FROM production_contexts WHERE id=$2", [spec.shot_id, spec.context_id])).rows[0];
  if (ctx && ctx.revision !== ctx.latest) reasons.push({ code: "CONTEXT_SUPERSEDED" });
  const changed = (await c.query(
    `SELECT DISTINCT cited.element_id FROM sp_element_versions cited
       JOIN sp_element_versions nv ON nv.element_id=cited.element_id AND nv.change IN ('changed','removed') AND nv.version_no > cited.version_no
     WHERE cited.id = ANY($1::uuid[])`, [spec.source_element_version_ids])).rows.map((r) => r.element_id as string);
  if (changed.length) reasons.push({ code: "SOURCE_CHANGED", ids: changed });
  // The chronology the specification froze must still be the chronology today, and a newer snapshot with different content also means recompiling.
  const frozen = (await c.query(
    `SELECT sp.spec->'continuity' AS cont, sh.scene_id FROM shot_specs sp JOIN shots sh ON sh.tenant_id=sp.tenant_id AND sh.id=sp.shot_id WHERE sp.id=$1`, [spec.id])).rows[0];
  if (frozen) {
    const cont = frozen.cont as { snapshot_id: string | null; snapshot_hash: string | null } | null;
    const latestSnap = (await c.query("SELECT hash FROM continuity_snapshots WHERE scene_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1", [frozen.scene_id])).rows[0];
    let moved = false;
    if (cont?.snapshot_id) {
      const snap = (await c.query("SELECT project_id, scene_id, story_time, hash, state FROM continuity_snapshots WHERE id=$1", [cont.snapshot_id])).rows[0];
      if (snap && !(await snapshotStatus(c, snap)).current) moved = true;
    }
    if (moved || (latestSnap ? latestSnap.hash : null) !== (cont?.snapshot_hash ?? null)) reasons.push({ code: "CONTINUITY_CHANGED" });
  }
  return { current: reasons.length === 0, reasons };
}
