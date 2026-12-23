import type { PoolClient } from "pg";
import { scopeBlockers, type Blocker, type Scope } from "./context-readiness";
import { decisionTime } from "./rights";

// The one place that says whether an action is allowed. Routes ask it; they do
// not repeat its rules. Every answer names the policy version, the exact versions
// it looked at, each failed condition with who must fix it and how, and when.

export const POLICY_VERSION = "cm.policy.v1";
export type Role = "owner" | "director" | "editor";
export const ACTIONS = {
  draft_editing: { subject: "project", roles: ["owner", "director", "editor"] },
  creative_approval: { subject: "production_context", roles: ["owner", "director"], scope: "creative_review" },
  storyboard_approval: { subject: "production_context", roles: ["owner", "director"] },
  generation_readiness: { subject: "production_context", roles: ["owner", "director"], scope: "generation_authorization" },
  take_selection: { subject: "production_context", roles: ["owner", "director"], scope: "take_selection" },
  timeline_assembly: { subject: "project", roles: ["owner", "director", "editor"] },
  private_render: { subject: "project", roles: ["owner", "director", "editor"] },
  private_export: { subject: "project", roles: ["owner", "director"] },
} as const;
export type Action = keyof typeof ACTIONS;
export const SCOPE_ACTION: Record<string, Action> = { creative_review: "creative_approval", generation_authorization: "generation_readiness", take_selection: "take_selection", final_export: "private_export" };

export type Failed = { code: string; message: string; ids?: string[]; responsible_party: string; corrective_action: string };
export type Evaluation = { action: Action; subject_kind: string; subject_id: string; project_id: string; policy_version: string; eligible: boolean; failed: Failed[]; evaluated: Record<string, unknown>; role: Role; evaluated_at: string };

// Who has to act, and what they should do. Every code any check can produce is listed here;
// a test fails if one is missing, so a blocker never reaches a person without guidance.
export const GUIDANCE: Record<string, { party: string; fix: string }> = {
  ROLE_NOT_PERMITTED: { party: "owner", fix: "Ask a workspace owner or director to make this decision." },
  CONTEXT_NOT_FOUND: { party: "editor", fix: "Open the shot and freeze a production context first." },
  CONTEXT_SUPERSEDED: { party: "editor", fix: "Review the newest production context for this shot and decide on that one." },
  INPUT_REPLACED: { party: "editor", fix: "Freeze a new production context that uses the latest versions." },
  SCRIPT_MISSING: { party: "editor", fix: "Add the approved screenplay version to the production context." },
  INPUT_NOT_APPROVED: { party: "director", fix: "Approve the listed screenplay or character versions." },
  INPUT_NOT_READY: { party: "editor", fix: "Save a new version of the listed character that meets the current character requirements." },
  RIGHTS_NOT_CLEARED: { party: "owner", fix: "Add or renew rights for the listed items, then try again." },
  RIGHTS_PURPOSE_NOT_GRANTED: { party: "owner", fix: "Record rights that name this use for the listed items, then try again. Rights are never edited; add a new record." },
  RIGHTS_TERRITORY_NOT_GRANTED: { party: "owner", fix: "Record rights that cover every place the film will be shown (or WORLD) for the listed items, in one record." },
  RIGHTS_CONSENT_NOT_VERIFIED: { party: "owner", fix: "Attach the signed release or licence to the rights record, then have a different owner or director verify it." },
  TERRITORIES_NOT_DECLARED: { party: "owner", fix: "Say where this film will be shown in the project's release territories." },
  CONTINUITY_CONFLICT: { party: "director", fix: "Withdraw the conflicting request, or approve an explained replacement of the chronology fact." },
  SPEC_STALE: { party: "editor", fix: "Compile a new shot specification from the current screenplay." },
  CREATIVE_REVIEW_MISSING: { party: "director", fix: "Complete creative approval of this context first." },
  SHOT_SPEC_MISSING: { party: "editor", fix: "Compile a shot specification against this production context." },
  UNSUPPORTED_INSTRUCTIONS: { party: "editor", fix: "Remove or replace the listed instructions in the shot specification." },
  CONTINUITY_SNAPSHOT_MISSING: { party: "editor", fix: "Place the scene in story time and take a continuity snapshot." },
  CONTINUITY_SNAPSHOT_STALE: { party: "editor", fix: "Take a new continuity snapshot for the scene." },
  STORYBOARD_MISSING: { party: "system", fix: "Storyboards are not built yet, so this cannot be satisfied today." },
  PROVIDER_CAPABILITY_UNAVAILABLE: { party: "owner", fix: "All providers are disabled; enabling one needs explicit authorization outside this system." },
  SCOPE_UNAVAILABLE: { party: "system", fix: "This kind of decision is not built yet." },
  NOT_AVAILABLE: { party: "system", fix: "This action is not built yet." },
  PROJECT_NOT_FOUND: { party: "editor", fix: "Check the project." },
};
export const guide = (b: Blocker): Failed => { const g = GUIDANCE[b.code]; return { ...b, responsible_party: g?.party ?? "unknown", corrective_action: g?.fix ?? "No guidance is recorded for this condition." }; };

export async function evaluate(c: PoolClient, a: { action: Action; subjectId: string; role: Role; now: Date }): Promise<Evaluation> {
  let now = a.now;
  const def = ACTIONS[a.action];
  const failed: Failed[] = [];
  const evaluated: Record<string, unknown> = {};
  let projectId: string;
  if (!(def.roles as readonly string[]).includes(a.role)) failed.push(guide({ code: "ROLE_NOT_PERMITTED", message: `A ${a.role} cannot make this decision (needs ${def.roles.join(" or ")})` }));

  if (def.subject === "production_context") {
    const ctx = (await c.query("SELECT id, project_id, shot_id, shot_version_id, revision, input_version_ids, context_hash FROM production_contexts WHERE id=$1", [a.subjectId])).rows[0];
    if (!ctx) throw new Error("subject not found");
    projectId = ctx.project_id;
    // Wait for any recompile or snapshot in flight, and hold them off until this answer (and any approval
    // built on it) is committed, so the evidence recorded is the evidence the decision was made on.
    // Always taken in this order; the writers each take only one of them.
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`film:${ctx.project_id}`]);
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`screenplay:${ctx.project_id}`]);
    // Waiting for the locks can take time, and an approval or rights term may lapse meanwhile, so the
    // moment everything is judged at is taken now, after the wait, and is the moment the answer records.
    now = await decisionTime(c);
    Object.assign(evaluated, { context_id: ctx.id, context_hash: ctx.context_hash, context_revision: ctx.revision, shot_id: ctx.shot_id, shot_version_id: ctx.shot_version_id, input_version_ids: ctx.input_version_ids });
    const spec = (await c.query("SELECT id, spec_hash, revision FROM shot_specs WHERE shot_id=$1 ORDER BY revision DESC LIMIT 1", [ctx.shot_id])).rows[0];
    const snap = (await c.query("SELECT cs.id, cs.hash FROM continuity_snapshots cs JOIN shots sh ON sh.tenant_id=cs.tenant_id AND sh.scene_id=cs.scene_id WHERE sh.id=$1 ORDER BY cs.created_at DESC, cs.id DESC LIMIT 1", [ctx.shot_id])).rows[0];
    evaluated.shot_spec = spec ? { id: spec.id, hash: spec.spec_hash, revision: spec.revision } : null;
    evaluated.continuity_snapshot = snap ? { id: snap.id, hash: snap.hash } : null;
    if (a.action === "storyboard_approval") failed.push(guide({ code: "STORYBOARD_MISSING", message: "Storyboard artifacts are not implemented yet" }));
    else failed.push(...(await scopeBlockers(c, a.subjectId, (def as { scope: Scope }).scope, now)).map(guide));
  } else {
    const p = (await c.query("SELECT id FROM projects WHERE id=$1", [a.subjectId])).rows[0];
    if (!p) throw new Error("subject not found");
    projectId = p.id;
    evaluated.project_id = p.id;
    // Assembling a cut uses only verified media and saved revisions, so it needs nothing beyond the role.
    // A private render is a local, internal preview built from saved revisions and verified media, so the role is enough.
    // A final export is a different, approved release step and is not built yet.
    if (a.action === "private_export") failed.push(guide({ code: "NOT_AVAILABLE", message: "Final export is not implemented yet; it needs approvals that do not exist" }));
  }
  return { action: a.action, subject_kind: def.subject, subject_id: a.subjectId, project_id: projectId, policy_version: POLICY_VERSION, eligible: failed.length === 0, failed, evaluated, role: a.role, evaluated_at: now.toISOString() };
}

export async function record(c: PoolClient, tenantId: string, principal: string, e: Evaluation): Promise<string> {
  const r = await c.query(
    "INSERT INTO policy_evaluations(tenant_id, project_id, action, subject_kind, subject_id, policy_version, eligible, failed, evaluated, evaluated_by, role, evaluated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id",
    [tenantId, e.project_id, e.action, e.subject_kind, e.subject_id, e.policy_version, e.eligible, JSON.stringify(e.failed), JSON.stringify(e.evaluated), principal, e.role, e.evaluated_at]);
  return r.rows[0].id as string;
}
