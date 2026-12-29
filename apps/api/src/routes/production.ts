import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { decisionTime } from "../rights";
import { currentShotsUnapproved } from "../orchestrator";
import { unclearedInput } from "../inference/gateway";
import { isCleared, INTERNAL } from "../rights";
import { rightsLapsed } from "../media-rights";
import { verifyMedia } from "../media";
import type { Storage } from "../storage";
import { authorizeProject, requireSession, type Ctx } from "./projects";

const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

// Rendering authorization and final film approval. Both name the exact thing a person looked at (the edit's hash, the finished file's
// checksum) and both refuse while any current shot version lacks a valid approval, so neither can be satisfied by merely saving something.
export function registerProduction(app: FastifyInstance, ctx: Ctx, storage?: Storage) {
  const expiry = (v: unknown, now: Date) => {
    if (v === undefined || v === null) return null;
    const t = new Date(String(v)); if (Number.isNaN(t.getTime()) || t <= now) throw new Problem(422, "INVALID", "expires_at must be a date in the future");
    return t.toISOString();
  };
  const unapproved = async (c: PoolClient, project: string) => {
    const ids = await currentShotsUnapproved(c, project);
    if (ids.length) throw new Problem(409, "SHOTS_NOT_APPROVED", "Some shots have no valid approval", "Approve the current version of each listed shot, then try again.", { shots: ids });
  };

  app.post("/v1/projects/:id/production/render-authorizations", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { revision_no?: unknown; edl_hash?: unknown; expires_at?: unknown };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    if (!Number.isInteger(b.revision_no) || typeof b.edl_hash !== "string") throw new Problem(422, "INVALID", "revision_no and edl_hash are required");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      const role = await authorizeProject(req, c, s, ["owner", "director"], { project: id });
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`prod:${id}`]);
      const rev = (await c.query("SELECT id, edl_hash, revision_no FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [id])).rows[0];
      if (!rev) throw new Problem(409, "NO_TIMELINE", "There is no timeline to authorize");
      if (rev.revision_no !== b.revision_no) throw new Problem(409, "STATE_CONFLICT", "That timeline revision has been replaced", "Review the latest revision and authorize that one.");
      if (rev.edl_hash !== b.edl_hash) throw new Problem(409, "HASH_MISMATCH", "That edit has changed", "Review the current edit and authorize again.");
      await unapproved(c, id);
      const now = await decisionTime(c);
      // Asking again for an edit that is already authorized (the first answer may have been lost) returns that authorization; a second live one would only make revoking ambiguous.
      const live = await validDecision(c, id, "render_authorization", rev.id, rev.edl_hash, now);
      if (live) return { id: live.id as string, replayed: true, expires_at: (live.expires_at as Date | null)?.toISOString() ?? null };
      const r = await c.query("INSERT INTO production_decisions(tenant_id, project_id, kind, subject_id, subject_hash, decided_by, role, expires_at) VALUES ($1,$2,'render_authorization',$3,$4,$5,$6,$7) RETURNING id, expires_at", [s.tenantId, id, rev.id, rev.edl_hash, s.principalId, role, expiry(b.expires_at, now)]);
      return { id: r.rows[0].id as string, expires_at: (r.rows[0].expires_at as Date | null)?.toISOString() ?? null };
    });
    return reply.code((out as { replayed?: boolean }).replayed ? 200 : 201).send(out);
  });

  app.post("/v1/projects/:id/production/film-approvals", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { render_id?: unknown; sha256?: unknown; expires_at?: unknown };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    if (!isUuid(b.render_id) || typeof b.sha256 !== "string") throw new Problem(422, "INVALID", "render_id and sha256 are required");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      const role = await authorizeProject(req, c, s, ["owner", "director"], { project: id });
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`prod:${id}`]);
      const r = (await c.query("SELECT r.id, r.status, r.output_sha256, r.qc_status, r.edl_hash, r.timeline_revision_id, t.revision_no FROM renders r JOIN timeline_revisions t ON t.id=r.timeline_revision_id WHERE r.id=$1 AND r.project_id=$2", [b.render_id, id])).rows[0];
      if (!r) throw new Problem(404, "NOT_FOUND", "Render not found");
      if (r.status !== "succeeded" || !r.output_sha256) throw new Problem(409, "NOT_READY", "That render did not finish");
      if (r.qc_status === "fail") throw new Problem(409, "QC_FAILED", "That film failed its checks");
      if (r.output_sha256 !== b.sha256) throw new Problem(409, "HASH_MISMATCH", "That film is not the one you reviewed");
      const latest = (await c.query("SELECT revision_no FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [id])).rows[0];
      if (latest.revision_no !== r.revision_no) throw new Problem(409, "STATE_CONFLICT", "The timeline has changed since this film was made", "Render the latest revision and approve that film.");
      const newer = await c.query("SELECT 1 FROM shots sh JOIN scenes sc ON sc.id=sh.scene_id JOIN artifact_versions av ON av.logical_id=sh.id WHERE sc.project_id=$1 AND av.created_at > (SELECT created_at FROM renders WHERE id=$2) LIMIT 1", [id, r.id]);
      if (newer.rowCount) throw new Problem(409, "STALE_FILM", "A shot changed after this film was made", "Render the timeline again, authorize it and approve the new film.");
      const now = await decisionTime(c);
      const auth = await validDecision(c, id, "render_authorization", r.timeline_revision_id, r.edl_hash, now);
      if (!auth) throw new Problem(409, "NOT_AUTHORIZED", "Rendering was never authorized for this edit", "Authorize rendering of the exact timeline revision first.");
      await unapproved(c, id);
      const srcs = (await c.query("SELECT sources FROM timeline_revisions WHERE id=$1", [r.timeline_revision_id])).rows[0].sources as { asset_version_id: string }[];
      const missing = await shotsMissingFromFilm(c, id, srcs);
      if (missing.length) throw new Problem(409, "STALE_SOURCES", "The film does not use the current render of every shot", "Render and import the current version of each listed shot, edit them into the timeline and render again.", { shots: missing });
      if (!(await sourcesCleared(c, srcs, now))) throw new Problem(409, "RIGHTS_NOT_CLEARED", "Rights for a source of this film are no longer cleared");
      // The same film approved again while an approval of it is still in force is that approval, not a second one. Two live approvals of one film would mean a director
      // who revokes "the" approval has not withdrawn it, because the other still stands. (The project lock above makes two simultaneous requests take turns.)
      const live = await validDecision(c, id, "film_approval", r.id, r.output_sha256, now);
      if (live) return { id: live.id as string, replayed: true };
      const d = await c.query("INSERT INTO production_decisions(tenant_id, project_id, kind, subject_id, subject_hash, decided_by, role, expires_at) VALUES ($1,$2,'film_approval',$3,$4,$5,$6,$7) RETURNING id", [s.tenantId, id, r.id, r.output_sha256, s.principalId, role, expiry(b.expires_at, now)]);
      return { id: d.rows[0].id as string };
    });
    return reply.code((out as { replayed?: boolean }).replayed ? 200 : 201).send(out);
  });

  // Server-side import of a finished simulated render as a project asset, with a receipt. Repeating it returns the same asset.
  if (storage) app.post("/v1/projects/:id/inference/:rid/import", async (req, reply) => {
    const s = requireSession(req, ctx); const { id, rid } = req.params as { id: string; rid: string };
    if (!isUuid(id) || !isUuid(rid)) throw new Problem(404, "NOT_FOUND", "Request not found");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { project: id });
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`import:${rid}`]);
      const r = (await c.query("SELECT id, status, mode, output_key, output_sha256, output_bytes, output_mime, checkpoint_id, attempts FROM inference_requests WHERE id=$1 AND project_id=$2", [rid, id])).rows[0];
      if (!r) throw new Problem(404, "NOT_FOUND", "Request not found");
      const have = (await c.query("SELECT id, asset_version_id FROM media_imports WHERE request_id=$1", [rid])).rows[0];
      if (have) return { status: 200, body: { import_id: have.id, asset_version_id: have.asset_version_id, replayed: true } };
      if (r.status !== "succeeded" || !r.output_key) throw new Problem(409, "NOT_READY", "There is no finished result to import", `This request is ${r.status}.`);
      if (r.mode !== "simulation") throw new Problem(409, "NOT_SIMULATION", "Only simulated results are handled here");
      const bad = await unclearedInput(c, rid);
      if (bad) throw new Problem(409, "RIGHTS_NOT_CLEARED", "Rights for an input of this render are no longer cleared", "Renew the rights, then import again.");
      const bound = (await c.query("SELECT shot_version_id, shot_id FROM inference_shot_bindings WHERE request_id=$1", [rid])).rows[0];
      if (bound) {
        const cur = (await c.query("SELECT id FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no DESC LIMIT 1", [bound.shot_id])).rows[0];
        if (cur.id !== bound.shot_version_id) throw new Problem(409, "STALE_SOURCE", "The shot changed after this was rendered", "Render the current version of the shot.");
      }
      const verdict = await storage.withLocalFile(r.output_key, (p) => verifyMedia(p, r.output_mime));
      if (!verdict.ok) throw new Problem(422, "MEDIA_REJECTED", "The stored result is not valid media", verdict.reason);
      const a = await c.query("INSERT INTO assets(tenant_id,kind,created_by) VALUES ($1,$2,$3) RETURNING id", [s.tenantId, String(r.output_mime).split("/")[0], s.principalId]);
      const v = await c.query("INSERT INTO asset_versions(tenant_id,asset_id,object_key,sha256,bytes,mime,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id", [s.tenantId, a.rows[0].id, r.output_key, r.output_sha256, r.output_bytes, r.output_mime, s.principalId]);
      await c.query("INSERT INTO media_verifications(tenant_id,asset_version_id,object_key,status,decoder,probe,created_by) VALUES ($1,$2,$3,'verified',$4,$5,$6)", [s.tenantId, v.rows[0].id, r.output_key, verdict.decoder, JSON.stringify(verdict.probe), s.principalId]);
      const imp = await c.query("INSERT INTO media_imports(tenant_id, project_id, request_id, asset_version_id, source_sha256, checkpoint_id, attempts, synthetic, imported_by) VALUES ($1,$2,$3,$4,$5,$6,$7,true,$8) RETURNING id", [s.tenantId, id, rid, v.rows[0].id, r.output_sha256, r.checkpoint_id, r.attempts, s.principalId]);
      return { status: 201, body: { import_id: imp.rows[0].id, asset_version_id: v.rows[0].id, replayed: false, synthetic: true } };
    });
    return reply.code(out.status).send(out.body);
  });

  // Private export of an approved film. One export per approved film; every download re-checks that the approval, the authorization,
  // the stored file and the rights on every source are still good. Nothing here publishes anything.
  if (storage) {
    const exportOf = async (c: PoolClient, project: string, eid: string) => {
      const d = (await c.query("SELECT id, subject_id, subject_hash FROM production_decisions WHERE id=$1 AND project_id=$2 AND kind='private_export'", [eid, project])).rows[0];
      if (!d) throw new Problem(404, "NOT_FOUND", "Export not found");
      return d as { id: string; subject_id: string; subject_hash: string };
    };
    const stillGood = async (c: PoolClient, project: string, e: { id: string; subject_id: string; subject_hash: string }, now: Date) => {
      if (!(await validDecision(c, project, "private_export", e.subject_id, e.subject_hash, now))) throw new Problem(409, "EXPORT_REVOKED", "This export is no longer valid");
      const r = (await c.query("SELECT r.id, r.timeline_revision_id, r.edl_hash, r.output_key, r.output_sha256, t.sources FROM renders r JOIN timeline_revisions t ON t.id=r.timeline_revision_id WHERE r.id=$1", [e.subject_id])).rows[0];
      await unapproved(c, project);
      if (!(await validDecision(c, project, "film_approval", r.id, r.output_sha256, now))) throw new Problem(409, "FILM_NOT_APPROVED", "The film approval behind this export is no longer valid", "Approve the film again.");
      if (!(await sourcesCleared(c, r.sources, now))) throw new Problem(409, "RIGHTS_NOT_CLEARED", "Rights for a source of this film are no longer cleared");
      return r as { output_key: string; output_sha256: string };
    };
    app.post("/v1/projects/:id/production/exports", async (req, reply) => {
      const s = requireSession(req, ctx); const { id } = req.params as { id: string }; const b = (req.body ?? {}) as { film_approval_id?: unknown };
      if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
      if (!isUuid(b.film_approval_id)) throw new Problem(422, "INVALID", "film_approval_id is required");
      const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
        const role = await authorizeProject(req, c, s, ["owner", "director"], { project: id });
        await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`prod:${id}`]);
        const fa = (await c.query("SELECT id, subject_id, subject_hash FROM production_decisions WHERE id=$1 AND project_id=$2 AND kind='film_approval'", [b.film_approval_id, id])).rows[0];
        if (!fa) throw new Problem(404, "NOT_FOUND", "Film approval not found");
        const now = await decisionTime(c);
        if (!(await validDecision(c, id, "film_approval", fa.subject_id, fa.subject_hash, now))) throw new Problem(409, "FILM_NOT_APPROVED", "That film approval is no longer valid", "Approve the film again.");
        const dup = (await c.query("SELECT id FROM production_decisions WHERE kind='private_export' AND subject_id=$1 AND subject_hash=$2", [fa.subject_id, fa.subject_hash])).rows[0];
        if (dup) return { status: 200, body: { id: dup.id, replayed: true } };
        const r = await c.query("INSERT INTO production_decisions(tenant_id, project_id, kind, subject_id, subject_hash, decided_by, role) VALUES ($1,$2,'private_export',$3,$4,$5,$6) RETURNING id", [s.tenantId, id, fa.subject_id, fa.subject_hash, s.principalId, role]);
        const n = (await c.query("SELECT count(*)::int n FROM production_decisions WHERE project_id=$1 AND kind='private_export'", [id])).rows[0].n;
        await stillGood(c, id, { id: r.rows[0].id, subject_id: fa.subject_id, subject_hash: fa.subject_hash }, now);
        return { status: 201, body: { id: r.rows[0].id, export_version: `export-${n}`, synthetic: true, private: true } };
      });
      return reply.code(out.status).send(out.body);
    });
    app.get("/v1/projects/:id/production/exports/:eid/download", async (req) => {
      const s = requireSession(req, ctx); const { id, eid } = req.params as { id: string; eid: string };
      if (!isUuid(id) || !isUuid(eid)) throw new Problem(404, "NOT_FOUND", "Export not found");
      return withTenant(ctx.pool, s.tenantId, async (c) => {
        await authorizeProject(req, c, s, ["owner", "director"], { project: id });
        const e = await exportOf(c, id, eid);
        const r = await stillGood(c, id, e, await decisionTime(c));
        const intact = await storage.withLocalFile(r.output_key, async (p) => (await import("../render")).hashFile(p));
        if (intact !== r.output_sha256) throw new Problem(409, "ARTIFACT_CHECKSUM_MISMATCH", "The stored film does not match its checksum");
        return { url: await storage.signGet(r.output_key), expires_in: 300, sha256: r.output_sha256, synthetic: true, label: "SYNTHETIC SIMULATION. Private export; not for distribution." };
      });
    });
  }

  app.post("/v1/production/decisions/:id/revoke", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { reason?: unknown };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Decision not found");
    if (typeof b.reason !== "string" || !b.reason.trim()) throw new Problem(422, "INVALID", "A reason is required");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      const d = (await c.query("SELECT project_id FROM production_decisions WHERE id=$1", [id])).rows[0];
      if (!d) throw new Problem(404, "NOT_FOUND", "Decision not found");
      await authorizeProject(req, c, s, ["owner", "director"], { project: d.project_id });
      const r = await c.query("INSERT INTO production_decision_revocations(tenant_id, decision_id, reason, revoked_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [s.tenantId, id, b.reason, s.principalId]);
      if (!r.rowCount) throw new Problem(409, "STATE_CONFLICT", "Already revoked");
      return { revoked: true };
    });
  });
}

// Current shots whose current version is not represented in the film: no imported render of that exact version is among the timeline's
// sources. An old render of a revised shot does not stand in for the new one.
export async function shotsMissingFromFilm(c: PoolClient, project: string, sources: { asset_version_id: string }[]): Promise<string[]> {
  const ids = sources.map((x) => x.asset_version_id);
  const r = await c.query(`SELECT sh.id FROM shots sh JOIN scenes sc ON sc.id=sh.scene_id WHERE sc.project_id=$1 AND NOT EXISTS (
      SELECT 1 FROM media_imports i JOIN inference_shot_bindings b ON b.request_id=i.request_id AND b.tenant_id=i.tenant_id
       WHERE i.asset_version_id = ANY($2::uuid[]) AND b.shot_id=sh.id AND b.shot_version_id=(SELECT id FROM artifact_versions WHERE logical_id=sh.id ORDER BY version_no DESC LIMIT 1)) ORDER BY sh.id`, [project, ids]);
  return r.rows.map((x) => x.id as string);
}
// Synthetic imports need no rights record unless one exists (then it must be cleared); any other media must be cleared.
export async function sourcesCleared(c: PoolClient, sources: { asset_version_id: string }[], now: Date): Promise<boolean> {
  for (const src of sources) {
    const imported = (await c.query("SELECT 1 FROM media_imports WHERE asset_version_id=$1", [src.asset_version_id])).rowCount;
    const hasRights = (await c.query("SELECT 1 FROM rights_records WHERE asset_version_id=$1", [src.asset_version_id])).rowCount;
    if ((!imported || hasRights) && !(await isCleared(c, { kind: "asset_version", id: src.asset_version_id }, now, null, INTERNAL))) return false;
  }
  // A clip made from other media is also held back when the rights for what it was made from were withdrawn (media-rights.ts).
  return !(await rightsLapsed(c, sources.map((x) => ({ kind: "asset_version" as const, id: x.asset_version_id })), now));
}

export async function validDecision(c: PoolClient, project: string, kind: string, subjectId: string, hash: string, now: Date) {
  // A decision made before any current shot version existed is stale: revising a shot, then approving the new version, must not bring an
  // earlier authorization or film approval back to life. The film has to be authorized and approved again after the change.
  return (await c.query(
    `SELECT d.id, d.expires_at FROM production_decisions d WHERE d.project_id=$1 AND d.kind=$2 AND d.subject_id=$3 AND d.subject_hash=$4
       AND (d.expires_at IS NULL OR d.expires_at > $5)
       AND d.created_at >= COALESCE((SELECT max(av.created_at) FROM shots sh JOIN scenes sc ON sc.id=sh.scene_id JOIN artifact_versions av ON av.logical_id=sh.id WHERE sc.project_id=d.project_id), '-infinity'::timestamptz)
       AND d.created_at >= COALESCE((SELECT max(a.created_at) FROM approvals a JOIN artifact_versions av ON av.id=a.subject_version_id JOIN shots sh ON sh.id=av.logical_id JOIN scenes sc ON sc.id=sh.scene_id WHERE sc.project_id=d.project_id AND a.decision <> 'APPROVED'), '-infinity'::timestamptz)
       AND NOT EXISTS (SELECT 1 FROM production_decision_revocations r WHERE r.decision_id=d.id)
       AND d.manifest_hash = encode(sha256(convert_to(production_manifest(d.project_id, d.kind, d.subject_id, d.subject_hash, $5::timestamptz)::text, 'UTF8')), 'hex') LIMIT 1`, [project, kind, subjectId, hash, now])).rows[0];
}
