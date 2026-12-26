import type { PoolClient } from "pg";
import { isCurrentApproval } from "./graph";
import { dnaApprovalBlockers } from "./dna-checks";
import { openConflicts, sceneOfContext, sceneTiming, snapshotStatus } from "./film-memory";
import { specStatus } from "./shot-spec";
import { declaredTerritories, INTERNAL, TERRITORIAL, unclearedFor, type Cover, type Purpose, type Uncleared } from "./rights";

export type Blocker = { code: string; message: string; ids?: string[] };
export type Scope = "creative_review" | "generation_authorization" | "take_selection" | "final_export";

// What still stands between a frozen context and a decision. It looks at the
// present state every time; nothing here is cached or written.
export async function creativeBlockers(c: PoolClient, contextId: string, now: Date): Promise<Blocker[]> {
  const ctx = (await c.query("SELECT shot_id, shot_version_id, revision, input_version_ids FROM production_contexts WHERE id=$1", [contextId])).rows[0];
  if (!ctx) return [{ code: "CONTEXT_NOT_FOUND", message: "The production context was not found" }];
  const out: Blocker[] = [];
  const latest = (await c.query("SELECT max(revision)::int r FROM production_contexts WHERE shot_id=$1", [ctx.shot_id])).rows[0].r;
  if (latest !== ctx.revision) out.push({ code: "CONTEXT_SUPERSEDED", message: "A newer production context exists for this shot" });

  const ids: string[] = [ctx.shot_version_id, ...ctx.input_version_ids];
  const versions = (await c.query(
    `SELECT av.id, av.kind, EXISTS (SELECT 1 FROM artifact_versions n WHERE n.tenant_id=av.tenant_id AND n.logical_id=av.logical_id AND n.version_no>av.version_no) AS replaced
     FROM artifact_versions av WHERE av.id = ANY($1::uuid[])`, [ids])).rows;
  const replaced = versions.filter((v) => v.replaced).map((v) => v.id as string);
  if (replaced.length) out.push({ code: "INPUT_REPLACED", message: "An input has a newer version than the one this context froze", ids: replaced });

  const scripts = versions.filter((v) => v.kind === "script");
  if (!scripts.length) out.push({ code: "SCRIPT_MISSING", message: "The context has no screenplay version" });

  // Screenplay and character inputs must each carry a current approval of their own.
  const unapproved: string[] = [];
  for (const v of versions.filter((x) => x.kind === "script" || x.kind === "character_dna")) {
    const apps = (await c.query("SELECT id FROM approvals WHERE subject_version_id=$1 AND decision='APPROVED'", [v.id])).rows;
    let ok = false;
    for (const a of apps) if (await isCurrentApproval(c, a.id, now)) { ok = true; break; }
    if (!ok) unapproved.push(v.id);
  }
  if (unapproved.length) out.push({ code: "INPUT_NOT_APPROVED", message: "A screenplay or character input has no current approval", ids: unapproved });

  // An approval granted before the character schema existed (or before its rules tightened)
  // does not vouch for a character that would fail them today.
  const notReady: string[] = [];
  for (const v of versions.filter((x) => x.kind === "character_dna")) if ((await dnaApprovalBlockers(c, v.id)).length) notReady.push(v.id);
  if (notReady.length) out.push({ code: "INPUT_NOT_READY", message: "A character input no longer meets the character requirements; save a new version", ids: notReady });

  out.push(...(await rightsBlockers(c, versions.map((v) => v.id as string), now, INTERNAL)));
  const scene = await sceneOfContext(c, contextId);
  if (scene) {
    const conflicts = await openConflicts(c, scene);
    if (conflicts.length) out.push({ code: "CONTINUITY_CONFLICT", message: "A requested look disagrees with approved chronology for this scene", ids: conflicts.map((x) => x.request_id) });
  }
  // A compiled shot specification must still match the screenplay it was written from.
  const spec = (await c.query("SELECT id, shot_id, context_id, revision, source_element_version_ids FROM shot_specs WHERE shot_id=$1 ORDER BY revision DESC LIMIT 1", [ctx.shot_id])).rows[0];
  if (spec) {
    const st = await specStatus(c, spec);
    const src = st.reasons.find((r) => r.code === "SOURCE_CHANGED");
    if (src) out.push({ code: "SPEC_STALE", message: "The screenplay changed after this shot's specification was compiled", ids: src.ids });
    if (st.reasons.some((r) => r.code === "CONTINUITY_CHANGED")) out.push({ code: "SPEC_STALE", message: "Approved chronology changed after this shot's specification was compiled" });
  }
  return out;
}

const USE_WORDS: Record<Purpose, string> = { internal_review: "internal review", live_generation: "sending to a generation provider", private_export: "a private export", public_release: "public release" };

// Whether rights for each input allow the given use. A record that has not lapsed but does not name the use,
// or does not cover where the film will be shown, is reported as exactly that, so the owner knows what to add.
export async function rightsBlockers(c: PoolClient, versionIds: string[], now: Date, cover: Cover): Promise<Blocker[]> {
  const out: Blocker[] = [];
  const uncleared: Uncleared[] = [];
  for (const id of versionIds) uncleared.push(...(await unclearedFor(c, id, now, null, null, cover)));
  const ids = (reasons: Uncleared["reason"][]) => [...new Set(uncleared.filter((u) => reasons.includes(u.reason)).map((u) => u.subject.id))];
  const plain = ids(["no_valid_rights", "no_references", "media_unverified"]);
  if (plain.length) out.push({ code: "RIGHTS_NOT_CLEARED", message: "Rights are not cleared for an input", ids: plain });
  const purpose = ids(["purpose_not_granted"]);
  if (purpose.length) out.push({ code: "RIGHTS_PURPOSE_NOT_GRANTED", message: `Rights for an input do not allow ${USE_WORDS[cover.use]}`, ids: purpose });
  const territory = ids(["territory_not_granted"]);
  if (territory.length) out.push({ code: "RIGHTS_TERRITORY_NOT_GRANTED", message: `Rights for an input do not cover everywhere this film is meant to be shown (${(cover.territories ?? []).join(", ")})`, ids: territory });
  const consent = ids(["consent_not_verified"]);
  if (consent.length) out.push({ code: "RIGHTS_CONSENT_NOT_VERIFIED", message: `Rights for an input name ${USE_WORDS[cover.use]} but no second person has checked the proof of consent`, ids: consent });
  return out;
}

// For uses that leave the building: the project must say where the film will be shown, and every input's rights must cover those places.
export async function useBlockers(c: PoolClient, contextId: string, use: Purpose, now: Date): Promise<Blocker[]> {
  const ctx = (await c.query("SELECT project_id, shot_version_id, input_version_ids FROM production_contexts WHERE id=$1", [contextId])).rows[0];
  if (!ctx) return [{ code: "CONTEXT_NOT_FOUND", message: "The production context was not found" }];
  const ids: string[] = [ctx.shot_version_id, ...ctx.input_version_ids];
  const out: Blocker[] = [];
  let cover: Cover = { use };
  if (TERRITORIAL.includes(use)) {
    const places = await declaredTerritories(c, ctx.project_id);
    if (!places) out.push({ code: "TERRITORIES_NOT_DECLARED", message: "The project has not said where this film will be shown, so no rights can be matched to it" });
    else cover = { use, territories: places };
  }
  // With no declared places the territory test cannot run, so the use is judged on its own and the missing declaration stays a blocker.
  return [...out, ...(await rightsBlockers(c, ids, now, cover))];
}

// What generation needs on top: a current specification for this very context, with nothing a provider cannot honour.
async function specBlockers(c: PoolClient, contextId: string): Promise<Blocker[]> {
  const ctx = (await c.query("SELECT shot_id FROM production_contexts WHERE id=$1", [contextId])).rows[0];
  const spec = ctx && (await c.query("SELECT id, shot_id, context_id, revision, unsupported, source_element_version_ids FROM shot_specs WHERE shot_id=$1 ORDER BY revision DESC LIMIT 1", [ctx.shot_id])).rows[0];
  if (!spec || spec.context_id !== contextId) return [{ code: "SHOT_SPEC_MISSING", message: "No shot specification has been compiled against this production context" }];
  const out: Blocker[] = [];
  if (spec.unsupported.length) out.push({ code: "UNSUPPORTED_INSTRUCTIONS", message: "The specification contains instructions no provider can honour", ids: spec.unsupported.map((u: { key: string }) => u.key) });
  return out;
}

// The scene's latest snapshot must exist and still match approved chronology.
async function snapshotBlockers(c: PoolClient, contextId: string): Promise<Blocker[]> {
  const scene = await sceneOfContext(c, contextId);
  if (!scene || !(await sceneTiming(c, scene))) return [{ code: "CONTINUITY_SNAPSHOT_MISSING", message: "The scene has no place in story time, so no continuity snapshot can be taken" }];
  const snap = (await c.query("SELECT project_id, scene_id, story_time, hash, state FROM continuity_snapshots WHERE scene_id=$1 ORDER BY created_at DESC, id DESC LIMIT 1", [scene])).rows[0];
  if (!snap) return [{ code: "CONTINUITY_SNAPSHOT_MISSING", message: "The scene has no continuity snapshot" }];
  const st = await snapshotStatus(c, snap);
  return st.current ? [] : [{ code: "CONTINUITY_SNAPSHOT_STALE", message: "Approved chronology changed since the scene's continuity snapshot was taken", ids: st.changed_keys }];
}

// Parts of CM-D03's readiness list that have no implementation yet. They are
// reported as blockers rather than skipped, so a generation decision cannot be
// granted by accident while the checks it depends on do not exist.
export const UNBUILT: Blocker[] = [
  { code: "STORYBOARD_MISSING", message: "Storyboard artifacts are not implemented yet" },
  { code: "PROVIDER_CAPABILITY_UNAVAILABLE", message: "Provider capability checks are not implemented, and all providers are disabled" },
];

// What a simulated run needs: everything generation needs except the checks for things that only a live
// provider could satisfy. A simulated run never counts as generation authorization and never spends.
export async function simulatedRunBlockers(c: PoolClient, contextId: string, now: Date): Promise<Blocker[]> {
  const b = await creativeBlockers(c, contextId, now);
  if (!(await currentDecision(c, contextId, "creative_review", now))) b.push({ code: "CREATIVE_REVIEW_MISSING", message: "The context has no current creative review approval" });
  return [...b, ...(await specBlockers(c, contextId)), ...(await snapshotBlockers(c, contextId))];
}

export async function scopeBlockers(c: PoolClient, contextId: string, scope: Scope, now: Date): Promise<Blocker[]> {
  if (scope === "creative_review") return creativeBlockers(c, contextId, now);
  if (scope === "generation_authorization") {
    const b = await creativeBlockers(c, contextId, now);
    if (!(await currentDecision(c, contextId, "creative_review", now))) b.push({ code: "CREATIVE_REVIEW_MISSING", message: "The context has no current creative review approval" });
    // Sending anything to a live provider is a use of its own, and the rights must name it.
    return [...b, ...(await useBlockers(c, contextId, "live_generation", now)), ...(await specBlockers(c, contextId)), ...(await snapshotBlockers(c, contextId)), ...UNBUILT];
  }
  // A final export is not built, but what the owner would have to fix first is already worth saying.
  if (scope === "final_export") return [{ code: "SCOPE_UNAVAILABLE", message: `${scope} decisions are not implemented yet` }, ...(await useBlockers(c, contextId, "private_export", now))];
  return [{ code: "SCOPE_UNAVAILABLE", message: `${scope} decisions are not implemented yet` }];
}

// A decision is current if it is an approval that has not been revoked or expired and the context is still ready for its scope.
export async function currentDecision(c: PoolClient, contextId: string, scope: Scope, now: Date): Promise<string | null> {
  const rows = (await c.query(
    `SELECT a.id FROM context_approvals a WHERE a.context_id=$1 AND a.scope=$2 AND a.decision='APPROVED'
       AND (a.expires_at IS NULL OR a.expires_at > $3) AND NOT EXISTS (SELECT 1 FROM context_approval_events e WHERE e.approval_id=a.id)
     ORDER BY a.created_at DESC`, [contextId, scope, now])).rows;
  if (!rows.length) return null;
  // Scope-specific readiness without recursing into the creative-review lookup.
  const blockers = scope === "creative_review" ? await creativeBlockers(c, contextId, now) : [];
  return blockers.length ? null : rows[0].id;
}
