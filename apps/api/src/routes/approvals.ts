import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { isCurrentApproval, isOpenApproval } from "../graph";
import { decisionTime, unclearedApprovalRights } from "../rights";
import { dnaApprovalBlockers } from "../dna-checks";
import { authorizeProject, requireSession, type Ctx } from "./projects";

export function registerApprovals(app: FastifyInstance, ctx: Ctx) {
  app.post("/v1/approvals", async (req, reply) => {
    const s = requireSession(req, ctx);
    const b = (req.body ?? {}) as { subject_version_id?: string; hash?: string; decision?: string; scope?: string; expires_at?: string };
    if (!b.subject_version_id || !b.hash || !["APPROVED", "REJECTED", "HELD"].includes(b.decision ?? "")) throw new Problem(422, "INVALID", "subject_version_id, hash and a valid decision are required");
    let expiresAt: string | null = null;
    if (b.expires_at) {
      const t = new Date(b.expires_at);
      if (Number.isNaN(t.getTime()) || t.getTime() <= Date.now()) throw new Problem(422, "INVALID", "expires_at must be a date in the future");
      expiresAt = t.toISOString();
    }
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      const role = await authorizeProject(req, c, s, ["owner", "director"], { version: b.subject_version_id as string });
      const v = await c.query("SELECT hash, tenant_id, logical_id, version_no FROM artifact_versions WHERE id=$1", [b.subject_version_id]);
      if (!v.rows[0]) throw new Problem(404, "NOT_FOUND", "Version not found");
      // Same lock as saving a new version, so an approval cannot land between a change and its stale marks.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`deps:${s.tenantId}`]);
      const newer = await c.query("SELECT 1 FROM artifact_versions WHERE logical_id=$1 AND version_no>$2 LIMIT 1", [v.rows[0].logical_id, v.rows[0].version_no]);
      if (newer.rowCount) throw new Problem(409, "STATE_CONFLICT", "That version has been replaced", "Review the latest version and approve that one.");
      if (v.rows[0].hash !== b.hash) throw new Problem(409, "HASH_MISMATCH", "That version has changed", "Review the current version and approve again.");
      const now = await decisionTime(c);
      // Reject expiry that elapsed while the request waited on the tenant lock.
      if (expiresAt && new Date(expiresAt) <= now) throw new Problem(422, "INVALID", "expires_at must be later than the effective decision time");
      if (b.decision === "APPROVED") {
        const bad = await unclearedApprovalRights(c, b.subject_version_id as string, now);
        if (bad.length) throw new Problem(409, "RIGHTS_NOT_CLEARED", "Rights are not cleared for this version", bad.some((u) => u.reason === "purpose_not_granted") ? "Rights exist for some items but do not allow internal review. Add a rights record that names it, then approve again." : "Add or renew rights for the items listed, then approve again.", { uncleared: bad });
        const dnaBad = await dnaApprovalBlockers(c, b.subject_version_id as string);
        if (dnaBad.length) throw new Problem(409, "DNA_NOT_READY", "This character is not complete enough to approve", "Fix the listed items and save a new version.", { problems: dnaBad });
      }
      const r = await c.query(
        "INSERT INTO approvals(tenant_id, subject_version_id, hash, decision, reviewer_id, role, scope, expires_at, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id",
        [s.tenantId, b.subject_version_id, b.hash, b.decision, s.principalId, role, b.scope ?? null, expiresAt, now]);
      if (b.decision !== "APPROVED") {
        // A later rejection or hold cancels any earlier approval of the same version.
        await c.query(
          `INSERT INTO approval_events(tenant_id, approval_id, kind, reason, created_by)
           SELECT $1, a.id, 'REVOKED', $3, $4 FROM approvals a
           WHERE a.subject_version_id = $2 AND a.decision = 'APPROVED' AND a.id <> $5
             AND NOT EXISTS (SELECT 1 FROM approval_events e WHERE e.approval_id = a.id)`,
          [s.tenantId, b.subject_version_id, `later decision: ${b.decision}`, s.principalId, r.rows[0].id]);
      }
      return { id: r.rows[0].id as string };
    });
    return reply.code(201).send(out);
  });

  app.post("/v1/approvals/:id/revoke", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const reason = ((req.body ?? {}) as { reason?: string }).reason;
    if (!reason) throw new Problem(422, "INVALID", "A reason is required");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director"], { approval: id });
      // Same tenant lock as saves and decisions, so only one of them can end an approval.
      const a = await c.query("SELECT id FROM approvals WHERE id=$1", [id]);
      if (!a.rows[0]) throw new Problem(404, "NOT_FOUND", "Approval not found");
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`deps:${s.tenantId}`]);
      if (!(await isOpenApproval(c, id, new Date()))) throw new Problem(409, "STATE_CONFLICT", "This approval is not current", "It may already be revoked, stale or expired.");
      await c.query("INSERT INTO approval_events(tenant_id, approval_id, kind, reason, created_by) VALUES ($1,$2,'REVOKED',$3,$4)", [s.tenantId, id, reason, s.principalId]);
      return { revoked: true };
    });
  });

  app.get("/v1/artifact-versions/:id/approvals", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { version: id });
      const rows = (await c.query("SELECT id, decision, reviewer_id, role, scope, expires_at, created_at FROM approvals WHERE subject_version_id=$1 ORDER BY created_at", [id])).rows;
      const now = new Date();
      return Promise.all(rows.map(async (r) => ({ ...r, current: await isCurrentApproval(c, r.id, now) })));
    });
  });
}
