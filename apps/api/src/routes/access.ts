import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { authorize, requireSession, type Ctx } from "./projects";

const uuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

// Who may reach which projects. Only an owner changes it, and every grant and
// removal keeps who did it and when. Removal takes effect on the next request.
export function registerAccess(app: FastifyInstance, ctx: Ctx) {
  app.get("/v1/members/:principalId/project-access", async (req) => {
    const s = requireSession(req, ctx); const { principalId } = req.params as { principalId: string };
    if (!uuid(principalId)) throw new Problem(404, "NOT_FOUND", "Member not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      return state(c, principalId);
    });
  });

  app.put("/v1/members/:principalId/project-access", async (req) => {
    const s = requireSession(req, ctx); const { principalId } = req.params as { principalId: string };
    const b = (req.body ?? {}) as { scope?: string; project_ids?: unknown };
    if (!uuid(principalId)) throw new Problem(404, "NOT_FOUND", "Member not found");
    if (b.scope !== "all" && b.scope !== "assigned") throw new Problem(422, "INVALID", "scope must be all or assigned");
    const ids = b.project_ids ?? [];
    if (!Array.isArray(ids) || !ids.every(uuid) || new Set(ids.map((x) => x.toLowerCase())).size !== ids.length) throw new Problem(422, "INVALID", "project_ids must be a list of unique project IDs");
    if (b.scope === "all" && ids.length) throw new Problem(422, "INVALID", "project_ids only applies to assigned access");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`access:${s.tenantId}`]);
      const m = (await c.query("SELECT role FROM members WHERE principal_id=$1", [principalId])).rows[0];
      if (!m) throw new Problem(404, "NOT_FOUND", "Member not found");
      if (m.role === "owner" && b.scope !== "all") throw new Problem(422, "INVALID", "Owners always have access to every project");
      if (ids.length && (await c.query("SELECT id FROM projects WHERE id = ANY($1::uuid[])", [ids])).rowCount !== ids.length) throw new Problem(404, "NOT_FOUND", "A project was not found");
      await c.query("UPDATE members SET project_scope=$2 WHERE principal_id=$1", [principalId, b.scope]);
      // Assignments only mean something for an assigned member; end any that no longer apply.
      await c.query(
        `UPDATE project_assignments SET revoked_at=now(), revoked_by=$2
         WHERE principal_id=$1 AND revoked_at IS NULL AND NOT (project_id = ANY($3::uuid[]))`, [principalId, s.principalId, b.scope === "assigned" ? ids : []]);
      for (const p of b.scope === "assigned" ? ids : []) {
        await c.query("INSERT INTO project_assignments(tenant_id,project_id,principal_id,created_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [s.tenantId, p, principalId, s.principalId]);
      }
      return state(c, principalId);
    });
  });
}

async function state(c: import("pg").PoolClient, principalId: string) {
  const m = (await c.query("SELECT role, project_scope FROM members WHERE principal_id=$1", [principalId])).rows[0];
  if (!m) throw new Problem(404, "NOT_FOUND", "Member not found");
  const a = (await c.query("SELECT project_id, created_at, created_by FROM project_assignments WHERE principal_id=$1 AND revoked_at IS NULL ORDER BY created_at", [principalId])).rows;
  return { principal_id: principalId, role: m.role, scope: m.project_scope, projects: a };
}
