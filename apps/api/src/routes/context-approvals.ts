import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { decisionTime } from "../rights";
import { creativeBlockers, scopeBlockers } from "../context-readiness";
import { POLICY_VERSION, SCOPE_ACTION, evaluate, guide, record } from "../policy";
import { authorizeProject, requireSession, type Ctx } from "./projects";

const SCOPES = ["creative_review", "generation_authorization", "take_selection", "final_export"];
const uuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

// Approvals of a whole frozen production context, by scope. Only creative review
// can be granted today; generation authorization is wired to the readiness list
// from the mandate and stays refused while parts of that list are unbuilt.
export function registerContextApprovals(app: FastifyInstance, ctx: Ctx) {
  app.get("/v1/production-contexts/:id/readiness", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!uuid(id)) throw new Problem(404, "NOT_FOUND", "Production context not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      const role = await authorizeProject(req, c, s, ["owner", "director", "editor"], { context: id });
      if (!(await c.query("SELECT 1 FROM production_contexts WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Production context not found");
      const now = new Date();
      const creative = await evaluate(c, { action: "creative_approval", subjectId: id, role, now }), gen = await evaluate(c, { action: "generation_readiness", subjectId: id, role, now });
      const view = (e: Awaited<ReturnType<typeof evaluate>>) => ({ ready: e.eligible, blockers: e.failed, policy_version: e.policy_version, evaluated_at: e.evaluated_at, evaluated: e.evaluated });
      return { creative_review: view(creative), generation_authorization: view(gen) };
    });
  });

  app.post("/v1/production-contexts/:id/approvals", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { scope?: string; decision?: string; context_hash?: string; expires_at?: string };
    if (!uuid(id) || !SCOPES.includes(b.scope ?? "") || !["APPROVED", "REJECTED", "HELD"].includes(b.decision ?? "") || !/^[0-9a-f]{64}$/.test(b.context_hash ?? ""))
      throw new Problem(422, "INVALID", "scope, decision and the context_hash being decided on are required");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      const role = await authorizeProject(req, c, s, ["owner", "director"], { context: id });
      // The tenant lock that saves and approvals use, so an input cannot change between the checks and the write.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`deps:${s.tenantId}`]);
      const row = (await c.query("SELECT shot_id, context_hash FROM production_contexts WHERE id=$1", [id])).rows[0];
      if (!row) throw new Problem(404, "NOT_FOUND", "Production context not found");
      if (row.context_hash !== b.context_hash) throw new Problem(409, "HASH_MISMATCH", "That context has a different manifest", "Review the context again.");
      const now = await decisionTime(c);
      let expiresAt: Date | null = null;
      if (b.expires_at) {
        expiresAt = new Date(b.expires_at);
        if (Number.isNaN(expiresAt.getTime()) || expiresAt <= now) throw new Problem(422, "INVALID", "expires_at must be a date in the future");
      }
      // The policy layer decides; this route only carries the answer. The database refuses an approval without it.
      let evaluationId: string | null = null; let decidedAt = now;
      if (b.decision === "APPROVED") {
        // A final export is decided for a project, not one context, and is not built: say so with guidance.
        if (b.scope === "final_export") throw new Problem(409, "NOT_READY", "This context is not ready for that decision", "Final export decisions are not implemented yet.", { blockers: (await scopeBlockers(c, id, "final_export", now)).map(guide), policy_version: POLICY_VERSION });
        const e = await evaluate(c, { action: SCOPE_ACTION[b.scope as string]!, subjectId: id, role, now });
        if (!e.eligible) throw new Problem(409, "NOT_READY", "This context is not ready for that decision", "Fix the items listed, then decide again.", { blockers: e.failed, policy_version: e.policy_version });
        evaluationId = await record(c, s.tenantId, s.principalId, e);
        // The approval is made at the instant the checks were made, which is after any wait for locks.
        decidedAt = new Date(e.evaluated_at);
        if (expiresAt && expiresAt <= decidedAt) throw new Problem(422, "INVALID", "expires_at must be a date in the future");
      }
      const r = await c.query(
        "INSERT INTO context_approvals(tenant_id,shot_id,context_id,context_hash,scope,decision,approver_id,role,expires_at,created_at,policy_evaluation_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id",
        [s.tenantId, row.shot_id, id, row.context_hash, b.scope, b.decision, s.principalId, role, expiresAt, decidedAt, evaluationId]);
      if (b.decision !== "APPROVED") {
        await c.query(
          `INSERT INTO context_approval_events(tenant_id,approval_id,kind,reason,created_by)
           SELECT $1,a.id,'REVOKED',$4,$5 FROM context_approvals a WHERE a.context_id=$2 AND a.scope=$3 AND a.decision='APPROVED' AND a.id<>$6
             AND NOT EXISTS (SELECT 1 FROM context_approval_events e WHERE e.approval_id=a.id)`,
          [s.tenantId, id, b.scope, `later decision: ${b.decision}`, s.principalId, r.rows[0].id]);
      }
      return { id: r.rows[0].id as string, policy_evaluation_id: evaluationId };
    });
    return reply.code(201).send(out);
  });

  app.get("/v1/production-contexts/:id/approvals", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!uuid(id)) throw new Problem(404, "NOT_FOUND", "Production context not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { context: id });
      if (!(await c.query("SELECT 1 FROM production_contexts WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Production context not found");
      const now = new Date();
      const blockers = await creativeBlockers(c, id, now);
      const rows = (await c.query(
        `SELECT a.id, a.scope, a.decision, a.approver_id, a.role, a.context_hash, a.expires_at, a.created_at,
           EXISTS (SELECT 1 FROM context_approval_events e WHERE e.approval_id=a.id) AS revoked
         FROM context_approvals a WHERE a.context_id=$1 ORDER BY a.created_at, a.id`, [id])).rows;
      return rows.map((r) => {
        const expired = r.expires_at !== null && new Date(r.expires_at) <= now;
        const reasons = [r.decision !== "APPROVED" && "not an approval", r.revoked && "revoked", expired && "expired",
          r.decision === "APPROVED" && r.scope === "creative_review" && blockers.length > 0 && "inputs or rights changed"].filter(Boolean);
        return { ...r, current: r.decision === "APPROVED" && reasons.length === 0, not_current_because: reasons };
      });
    });
  });

  app.post("/v1/context-approvals/:id/revoke", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const reason = ((req.body ?? {}) as { reason?: string }).reason;
    if (!uuid(id)) throw new Problem(404, "NOT_FOUND", "Approval not found");
    if (!reason) throw new Problem(422, "INVALID", "A reason is required");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director"], { contextApproval: id });
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`deps:${s.tenantId}`]);
      const a = (await c.query("SELECT decision FROM context_approvals WHERE id=$1", [id])).rows[0];
      if (!a) throw new Problem(404, "NOT_FOUND", "Approval not found");
      if (a.decision !== "APPROVED" || (await c.query("SELECT 1 FROM context_approval_events WHERE approval_id=$1", [id])).rowCount) throw new Problem(409, "STATE_CONFLICT", "This approval is not current", "It may already be revoked.");
      await c.query("INSERT INTO context_approval_events(tenant_id,approval_id,kind,reason,created_by) VALUES ($1,$2,'REVOKED',$3,$4)", [s.tenantId, id, reason, s.principalId]);
      return { revoked: true };
    });
  });
}
