import type { PoolClient } from "pg";

// The 19 stages of the production pipeline, each with who owns it, what it needs, what it leaves behind, where it may go next and what
// counts as done. Whether a stage is done is READ from what the studio actually holds (screenplay, scenes, approvals, renders…), never
// reported by the caller, so a stage cannot be marked finished by saying so.
export type Role = "owner" | "director" | "editor";
export type StageId = "brief" | "screenplay" | "script_review" | "historical_review" | "scene_breakdown" | "character_dna" | "locations" | "shot_planning" | "storyboard" | "human_approval" | "preview_render" | "preview_review" | "final_authorization" | "hero_render" | "continuity_inspection" | "scene_assembly" | "post_production" | "final_review" | "export_authorization";
export type Stage = { id: StageId; n: number; title: string; owner: Role[]; needs: StageId[]; output: string; next: StageId[]; criteria: string; optional?: boolean };

const S = (n: number, id: StageId, title: string, owner: Role[], needs: StageId[], output: string, next: StageId[], criteria: string, optional = false): Stage => ({ id, n, title, owner, needs, output, next, criteria, optional });
export const STAGES: readonly Stage[] = [
  S(1, "brief", "Film brief", ["owner", "director"], [], "A saved project brief", ["screenplay"], "The project has a non-empty brief."),
  S(2, "screenplay", "Screenplay", ["owner", "director", "editor"], ["brief"], "A saved screenplay revision", ["script_review", "scene_breakdown"], "At least one screenplay revision with a scene."),
  S(3, "script_review", "Script review", ["owner", "editor"], ["screenplay"], "A recorded review of an AI draft or pasted screenplay", ["scene_breakdown"], "A person has reviewed any AI-drafted or pasted screenplay, or none needs review.", false),
  S(4, "historical_review", "Historical research review", ["owner", "director"], ["screenplay"], "An approved historical-context fact", ["scene_breakdown"], "Applies only when the film has historical context facts; each must be decided by a person.", true),
  S(5, "scene_breakdown", "Scene breakdown", ["owner", "director", "editor"], ["screenplay"], "Scenes with story times", ["character_dna", "locations"], "At least one scene exists and every scene has a story time."),
  S(6, "character_dna", "Character DNA selection", ["owner", "director"], ["scene_breakdown"], "Approved character identity versions", ["shot_planning"], "Every character has an identity version and the latest is approved."),
  S(7, "locations", "Location and environment preparation", ["owner", "director"], ["scene_breakdown"], "Approved location or environment facts", ["shot_planning"], "At least one approved location or environment fact.", true),
  S(8, "shot_planning", "Shot planning", ["owner", "director", "editor"], ["character_dna"], "Shots with versions", ["storyboard", "human_approval"], "Every scene has at least one shot."),
  S(9, "storyboard", "Storyboard", ["owner", "director", "editor"], ["shot_planning"], "Shot specifications compiled from the screenplay", ["human_approval"], "At least one shot has a compiled specification.", true),
  S(10, "human_approval", "Human approval", ["owner", "director"], ["shot_planning"], "Approvals of current shot versions", ["preview_render"], "At least one current shot version is approved and not revoked."),
  S(11, "preview_render", "Preview rendering (simulated)", ["owner", "director", "editor"], ["human_approval"], "Succeeded simulated renders", ["preview_review"], "Every shot has a succeeded simulated render."),
  S(12, "preview_review", "Preview quality review", ["owner", "director"], ["preview_render"], "Previews imported as verified media", ["final_authorization"], "Rendered results are imported as verified media."),
  S(13, "final_authorization", "Final rendering authorization (simulated)", ["owner", "director"], ["preview_review"], "A recorded authorization of the exact timeline revision", ["hero_render"], "A person with authority authorized rendering of the latest revision's exact edit, the authorization has not expired or been revoked, and every current shot version is approved."),
  S(14, "hero_render", "Hero-shot rendering (simulated)", ["owner", "director"], ["final_authorization"], "A succeeded film render", ["continuity_inspection"], "A timeline render has succeeded."),
  S(15, "continuity_inspection", "Continuity inspection", ["owner", "director"], ["hero_render"], "No open contradictions", ["scene_assembly"], "No scene has an open continuity contradiction."),
  S(16, "scene_assembly", "Scene assembly", ["owner", "director", "editor"], ["continuity_inspection"], "A timeline that covers the scenes", ["post_production"], "The latest timeline has at least one clip."),
  S(17, "post_production", "Post-production", ["owner", "director", "editor"], ["scene_assembly"], "An edited timeline revision", ["final_review"], "More than one timeline revision, or a render of the latest revision.", true),
  S(18, "final_review", "Final review", ["owner", "director"], ["post_production"], "An approval of the exact finished film", ["export_authorization"], "A person with authority approved the checksum of a succeeded render of the latest timeline, unexpired and unrevoked, and every current shot version is still approved."),
  S(19, "export_authorization", "Export authorization", ["owner", "director"], ["final_review"], "A private export of the approved film", [], "A person with authority exported the approved film privately; the export is unrevoked and the film approval behind it is still valid."),
];

export type StageState = { id: StageId; n: number; title: string; owner: Role[]; output: string; criteria: string; done: boolean; blocked_by: StageId[]; note?: string };

export async function productionStatus(c: PoolClient, projectId: string): Promise<{ stages: StageState[]; next: StageId[] }> {
  const q = async (sql: string) => Number((await c.query(sql, [projectId])).rows[0].n);
  const brief = await q("SELECT count(*) n FROM projects WHERE id=$1 AND length(trim(coalesce(brief,'')))>0");
  const rev = await q("SELECT count(*) n FROM screenplay_revisions WHERE project_id=$1");
  // An AI draft or a pasted screenplay needs a person's recorded review of that exact revision; a typed one needs none.
  const unreviewed = await q("SELECT count(*) n FROM screenplay_revisions r WHERE r.project_id=$1 AND r.revision_no=(SELECT max(revision_no) FROM screenplay_revisions WHERE project_id=$1 AND source<>'manual') AND NOT EXISTS (SELECT 1 FROM screenplay_reviews v WHERE v.revision_id=r.id)");
  const scenes = await q("SELECT count(*) n FROM scenes WHERE project_id=$1");
  const untimed = await q("SELECT count(*) n FROM scenes s WHERE s.project_id=$1 AND NOT EXISTS (SELECT 1 FROM scene_timing t WHERE t.scene_id=s.id)");
  const chars = await q("SELECT count(*) n FROM characters WHERE project_id=$1");
  const unapprovedChars = await q(`SELECT count(*) n FROM characters ch WHERE ch.project_id=$1 AND NOT EXISTS (
      SELECT 1 FROM identity_versions v JOIN approvals a ON a.subject_version_id=v.artifact_version_id AND a.decision='APPROVED' AND (a.expires_at IS NULL OR a.expires_at > now())
        AND NOT EXISTS (SELECT 1 FROM approval_events e WHERE e.approval_id=a.id)
       WHERE v.character_id=ch.id AND v.version_no=(SELECT max(version_no) FROM identity_versions WHERE character_id=ch.id))`);
  const histFacts = await q("SELECT count(*) n FROM continuity_facts WHERE project_id=$1 AND attribute='historical_context'");
  const histOpen = await q(`SELECT count(*) n FROM continuity_facts f WHERE f.project_id=$1 AND f.attribute='historical_context' AND NOT EXISTS (SELECT 1 FROM continuity_fact_decisions d WHERE d.fact_id=f.id AND d.decision='APPROVED')`);
  const locFacts = await q("SELECT count(*) n FROM continuity_facts f WHERE f.project_id=$1 AND (f.subject_kind='location' OR f.attribute IN ('environment','location')) AND EXISTS (SELECT 1 FROM continuity_fact_decisions d WHERE d.fact_id=f.id AND d.decision='APPROVED')");
  const shots = await q("SELECT count(*) n FROM shots sh JOIN scenes sc ON sc.id=sh.scene_id WHERE sc.project_id=$1");
  const scenesWithoutShots = await q("SELECT count(*) n FROM scenes s WHERE s.project_id=$1 AND NOT EXISTS (SELECT 1 FROM shots sh WHERE sh.scene_id=s.id)");
  const specs = await q("SELECT count(*) n FROM shot_specs WHERE project_id=$1");
  const currentShotVersions = `SELECT av.id, av.hash FROM shots sh JOIN scenes sc ON sc.id=sh.scene_id JOIN artifact_versions av ON av.logical_id=sh.id AND av.version_no=(SELECT max(version_no) FROM artifact_versions WHERE logical_id=sh.id) WHERE sc.project_id=$1`;
  const approved = await q(`WITH cur AS (${currentShotVersions}) SELECT count(*) n FROM cur WHERE EXISTS (SELECT 1 FROM approvals a WHERE a.subject_version_id=cur.id AND a.decision='APPROVED' AND a.hash=cur.hash AND (a.expires_at IS NULL OR a.expires_at > now()) AND NOT EXISTS (SELECT 1 FROM approval_events e WHERE e.approval_id=a.id))`);
  const unapprovedShots = shots - approved;
  // A shot is rendered only when a succeeded simulated request bound by the server to that shot's CURRENT version exists.
  const rendered = await q(`SELECT count(*) n FROM shots sh JOIN scenes sc ON sc.id=sh.scene_id WHERE sc.project_id=$1 AND EXISTS (
      SELECT 1 FROM inference_shot_bindings b JOIN inference_requests r ON r.id=b.request_id AND r.tenant_id=b.tenant_id
       WHERE b.shot_id=sh.id AND r.status='succeeded' AND r.mode='simulation'
         AND b.shot_version_id=(SELECT id FROM artifact_versions WHERE logical_id=sh.id ORDER BY version_no DESC LIMIT 1))`);
  // Imported means a recorded server-side import receipt for a render of the current shot version, whose media is still verified.
  const imported = await q(`SELECT count(DISTINCT b.shot_id) n FROM media_imports i JOIN inference_shot_bindings b ON b.request_id=i.request_id AND b.tenant_id=i.tenant_id
      JOIN media_verifications m ON m.asset_version_id=i.asset_version_id AND m.status='verified'
     WHERE i.project_id=$1 AND b.shot_version_id=(SELECT id FROM artifact_versions WHERE logical_id=b.shot_id ORDER BY version_no DESC LIMIT 1)`);
  const tl = await q("SELECT count(*) n FROM timeline_revisions WHERE project_id=$1");
  const tlClips = await q("SELECT coalesce(max(jsonb_array_length(coalesce(edl->'tracks'->0->'items','[]'::jsonb))),0) n FROM timeline_revisions WHERE project_id=$1 AND revision_no=(SELECT max(revision_no) FROM timeline_revisions WHERE project_id=$1)");
  const renderLatest = await q("SELECT count(*) n FROM renders r JOIN timeline_revisions t ON t.id=r.timeline_revision_id WHERE t.project_id=$1 AND r.status='succeeded' AND t.revision_no=(SELECT max(revision_no) FROM timeline_revisions WHERE project_id=$1)");
  const renderAny = await q("SELECT count(*) n FROM renders r JOIN timeline_revisions t ON t.id=r.timeline_revision_id WHERE t.project_id=$1 AND r.status='succeeded'");
  const conflicts = await q(`SELECT count(*) n FROM continuity_requests r JOIN scenes sc ON sc.id=r.scene_id WHERE sc.project_id=$1 AND NOT EXISTS (SELECT 1 FROM continuity_request_withdrawals w WHERE w.request_id=r.id)
      AND EXISTS (SELECT 1 FROM continuity_facts f WHERE f.project_id=sc.project_id AND f.subject_kind=r.subject_kind AND lower(f.subject_ref)=lower(r.subject_ref) AND f.attribute=r.attribute AND lower(f.value)<>lower(r.value)
        AND EXISTS (SELECT 1 FROM continuity_fact_decisions d WHERE d.fact_id=f.id AND d.decision='APPROVED'))`);
  const latest = (await c.query("SELECT id, edl_hash FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [projectId])).rows[0];
  const now = new Date();
  const { validDecision } = await import("./routes/production");
  const authorized = !!latest && !!(await validDecision(c, projectId, "render_authorization", latest.id, latest.edl_hash, now));
  const filmRow = latest ? (await c.query("SELECT id, output_sha256 FROM renders WHERE timeline_revision_id=$1 AND status='succeeded' AND output_sha256 IS NOT NULL ORDER BY created_at DESC", [latest.id])).rows as { id: string; output_sha256: string }[] : [];
  let filmApproved = false;
  for (const f of filmRow) if (await validDecision(c, projectId, "film_approval", f.id, f.output_sha256, now)) filmApproved = true;
  let exported = false;
  for (const f of filmRow) if (await validDecision(c, projectId, "private_export", f.id, f.output_sha256, now)) exported = true;
  const done: Record<StageId, boolean> = {
    brief: brief > 0, screenplay: rev > 0, script_review: rev > 0 && unreviewed === 0, historical_review: histFacts === 0 || histOpen === 0, scene_breakdown: scenes > 0 && untimed === 0,
    character_dna: chars > 0 && unapprovedChars === 0, locations: locFacts > 0, shot_planning: shots > 0 && scenesWithoutShots === 0, storyboard: specs > 0, human_approval: approved > 0,
    preview_render: shots > 0 && rendered >= shots, preview_review: imported > 0 && imported >= shots, final_authorization: authorized, hero_render: renderAny > 0, continuity_inspection: conflicts === 0 && scenes > 0,
    scene_assembly: tlClips > 0, post_production: tl > 1 || renderLatest > 0, final_review: filmApproved && shots > 0 && unapprovedShots === 0, export_authorization: exported && filmApproved,
  };
  const byId = new Map(STAGES.map((s) => [s.id, s]));
  const stages = STAGES.map((s) => {
    const blocked_by = s.needs.filter((n) => !done[n] && !byId.get(n)!.optional);
    return { id: s.id, n: s.n, title: s.title, owner: s.owner, output: s.output, criteria: s.criteria, done: done[s.id], blocked_by };
  });
  return { stages, next: stages.filter((s) => !s.done && !s.blocked_by.length).map((s) => s.id) };
}

// Whether a move from one stage to another is allowed by the pipeline's own definition. Moving back is always allowed (a revision
// reopens everything after it); skipping forward over an unfinished required stage is not.
export function canMove(from: StageId, to: StageId, done: Partial<Record<StageId, boolean>>): { ok: boolean; reason?: string } {
  const a = STAGES.find((s) => s.id === from), b = STAGES.find((s) => s.id === to);
  if (!a || !b) return { ok: false, reason: "Unknown stage" };
  if (b.n <= a.n) return { ok: true };
  if (!a.next.includes(to)) return { ok: false, reason: `${a.title} does not lead to ${b.title}` };
  const missing = b.needs.filter((n) => !done[n] && !STAGES.find((s) => s.id === n)!.optional);
  return missing.length ? { ok: false, reason: `Not finished: ${missing.join(", ")}` } : { ok: true };
}

// The current version of every shot in the project that has no valid approval (approved, not revoked, not expired, matching hash).
export async function currentShotsUnapproved(c: PoolClient, projectId: string): Promise<string[]> {
  const r = await c.query(`SELECT sh.id FROM shots sh JOIN scenes sc ON sc.id=sh.scene_id JOIN artifact_versions av ON av.logical_id=sh.id AND av.version_no=(SELECT max(version_no) FROM artifact_versions WHERE logical_id=sh.id)
      WHERE sc.project_id=$1 AND NOT EXISTS (SELECT 1 FROM approvals a WHERE a.subject_version_id=av.id AND a.decision='APPROVED' AND a.hash=av.hash AND (a.expires_at IS NULL OR a.expires_at > now()) AND NOT EXISTS (SELECT 1 FROM approval_events e WHERE e.approval_id=a.id)) ORDER BY sh.id`, [projectId]);
  return r.rows.map((x) => x.id as string);
}
