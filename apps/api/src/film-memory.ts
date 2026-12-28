import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

// Film Memory resolves what is true of a character, prop or place at a point in
// STORY time. Where a scene sits in the screenplay or the edit never matters, so
// a flashback cut late in the film still sees the world as it was earlier.

export const ATTRIBUTES = ["appearance", "wardrobe_condition", "location", "position", "knowledge", "emotional_objective", "prop_owner", "environment", "weather", "lighting", "historical_context", "story_event", "relationship", "costume", "camera_direction", "previous_shot"] as const;
export const SUBJECTS = ["character", "prop", "location", "project", "shot"] as const;

export type Resolved = { key: string; subject_kind: string; subject_ref: string; attribute: string; value: string; fact_id: string; story_time: number };

export const keyOf = (kind: string, ref: string, attr: string) => `${kind}:${ref.toLowerCase()}:${attr}`;

// Facts a person approved, not later rejected or withdrawn, and not replaced by another approved fact.
const EFFECTIVE = `
  SELECT f.* FROM continuity_facts f
  WHERE f.project_id = $1
    AND (SELECT d.decision FROM continuity_fact_decisions d WHERE d.tenant_id=f.tenant_id AND d.fact_id=f.id ORDER BY d.seq DESC LIMIT 1) = 'APPROVED'
    AND NOT EXISTS (
      SELECT 1 FROM continuity_facts g WHERE g.tenant_id=f.tenant_id AND g.supersedes_fact_id = f.id
        AND (SELECT d.decision FROM continuity_fact_decisions d WHERE d.tenant_id=g.tenant_id AND d.fact_id=g.id ORDER BY d.seq DESC LIMIT 1) = 'APPROVED')`;

export async function resolveAt(c: PoolClient, projectId: string, storyTime: number): Promise<Resolved[]> {
  const r = await c.query(
    `SELECT DISTINCT ON (subject_kind, lower(subject_ref), attribute) id, subject_kind, subject_ref, attribute, value, story_time
     FROM (${EFFECTIVE}) e WHERE story_time <= $2
     ORDER BY subject_kind, lower(subject_ref), attribute, story_time DESC, seq DESC`, [projectId, storyTime]);
  return r.rows.map((x) => ({ key: keyOf(x.subject_kind, x.subject_ref, x.attribute), subject_kind: x.subject_kind, subject_ref: x.subject_ref, attribute: x.attribute, value: x.value, fact_id: x.id, story_time: x.story_time }))
    .sort((a, b) => (a.key < b.key ? -1 : 1));
}

export async function sceneTiming(c: PoolClient, sceneId: string): Promise<{ story_time: number; edit_position: number | null } | null> {
  const r = (await c.query("SELECT story_time, edit_position FROM scene_timing WHERE scene_id=$1 ORDER BY seq DESC LIMIT 1", [sceneId])).rows[0];
  return r ?? null;
}

export type Conflict = { request_id: string; key: string; requested: string; approved: string; approved_fact_id: string; origin: string };

// A request that disagrees with approved chronology at the scene's moment. It
// stays open until the request is withdrawn or approved chronology changes to agree.
export async function openConflicts(c: PoolClient, sceneId: string): Promise<Conflict[]> {
  const sc = (await c.query("SELECT project_id FROM scenes WHERE id=$1", [sceneId])).rows[0];
  const t = await sceneTiming(c, sceneId);
  if (!sc || !t) return [];
  const state = new Map((await resolveAt(c, sc.project_id, t.story_time)).map((x) => [x.key, x]));
  const reqs = (await c.query(
    `SELECT r.* FROM continuity_requests r WHERE r.scene_id=$1
       AND NOT EXISTS (SELECT 1 FROM continuity_request_withdrawals w WHERE w.tenant_id=r.tenant_id AND w.request_id=r.id) ORDER BY r.created_at`, [sceneId])).rows;
  const out: Conflict[] = [];
  for (const q of reqs) {
    const s = state.get(keyOf(q.subject_kind, q.subject_ref, q.attribute));
    if (s && s.value.trim().toLowerCase() !== String(q.value).trim().toLowerCase()) out.push({ request_id: q.id, key: s.key, requested: q.value, approved: s.value, approved_fact_id: s.fact_id, origin: q.origin });
  }
  return out;
}

export function snapshotHash(storyTime: number, state: Resolved[]): string {
  const body = state.map((s) => [s.key, s.value, s.fact_id, s.story_time]);
  return createHash("sha256").update(JSON.stringify({ story_time: storyTime, state: body })).digest("hex");
}

// Does re-resolving today give the same answer the snapshot froze?
export async function snapshotStatus(c: PoolClient, snap: { project_id: string; scene_id: string; story_time: number; hash: string; state: Resolved[] }) {
  const t = await sceneTiming(c, snap.scene_id);
  const now = t && t.story_time === snap.story_time ? await resolveAt(c, snap.project_id, snap.story_time) : null;
  const current = !!now && snapshotHash(snap.story_time, now) === snap.hash;
  const changed: string[] = [];
  if (!current) {
    const was = new Map(snap.state.map((s) => [s.key, s.value])), is = new Map((now ?? []).map((s) => [s.key, s.value]));
    for (const k of new Set([...was.keys(), ...is.keys()])) if (was.get(k) !== is.get(k)) changed.push(k);
  }
  return { current, scene_moved: !!t && t.story_time !== snap.story_time, changed_keys: changed.sort() };
}

export async function sceneOfContext(c: PoolClient, contextId: string): Promise<string | null> {
  const r = await c.query("SELECT sh.scene_id FROM production_contexts pc JOIN shots sh ON sh.tenant_id=pc.tenant_id AND sh.id=pc.shot_id WHERE pc.id=$1", [contextId]);
  return r.rows[0]?.scene_id ?? null;
}
