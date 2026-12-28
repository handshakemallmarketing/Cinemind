import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { decisionTime } from "../rights";
import { currentShotsUnapproved } from "../orchestrator";
import { authorizeProject, requireSession, type Ctx } from "./projects";

const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

// Rendering authorization and final film approval. Both name the exact thing a person looked at (the edit's hash, the finished file's
// checksum) and both refuse while any current shot version lacks a valid approval, so neither can be satisfied by merely saving something.
export function registerProduction(app: FastifyInstance, ctx: Ctx) {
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
      const r = await c.query("INSERT INTO production_decisions(tenant_id, project_id, kind, subject_id, subject_hash, decided_by, role, expires_at) VALUES ($1,$2,'render_authorization',$3,$4,$5,$6,$7) RETURNING id", [s.tenantId, id, rev.id, rev.edl_hash, s.principalId, role, expiry(b.expires_at, now)]);
      return { id: r.rows[0].id as string };
    });
    return reply.code(201).send(out);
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
      const now = await decisionTime(c);
      const auth = await validDecision(c, id, "render_authorization", r.timeline_revision_id, r.edl_hash, now);
      if (!auth) throw new Problem(409, "NOT_AUTHORIZED", "Rendering was never authorized for this edit", "Authorize rendering of the exact timeline revision first.");
      await unapproved(c, id);
      const d = await c.query("INSERT INTO production_decisions(tenant_id, project_id, kind, subject_id, subject_hash, decided_by, role, expires_at) VALUES ($1,$2,'film_approval',$3,$4,$5,$6,$7) RETURNING id", [s.tenantId, id, r.id, r.output_sha256, s.principalId, role, expiry(b.expires_at, now)]);
      return { id: d.rows[0].id as string };
    });
    return reply.code(201).send(out);
  });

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

export async function validDecision(c: PoolClient, project: string, kind: string, subjectId: string, hash: string, now: Date) {
  return (await c.query(
    `SELECT d.id FROM production_decisions d WHERE d.project_id=$1 AND d.kind=$2 AND d.subject_id=$3 AND d.subject_hash=$4
       AND (d.expires_at IS NULL OR d.expires_at > $5) AND NOT EXISTS (SELECT 1 FROM production_decision_revocations r WHERE r.decision_id=d.id) LIMIT 1`, [project, kind, subjectId, hash, now])).rows[0];
}
