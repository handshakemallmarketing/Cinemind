import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { addDependency, impactOf } from "../graph";
import { authorizeProject, visibleProjects, requireSession, type Ctx } from "./projects";

export function registerDependencies(app: FastifyInstance, ctx: Ctx) {
  app.post("/v1/dependencies", async (req, reply) => {
    const s = requireSession(req, ctx);
    const b = (req.body ?? {}) as { from?: string; to?: string; edge_type?: string; reason?: string };
    if (!b.from || !b.to || !b.edge_type || !b.reason) throw new Problem(422, "INVALID", "from, to, edge_type and reason are required");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { version: b.from! }, { version: b.to! });
      return addDependency(c, { tenantId: s.tenantId, principalId: s.principalId, fromVersionId: b.from!, toVersionId: b.to!, edgeType: b.edge_type!, reason: b.reason! });
    });
    return reply.code(201).send(out);
  });

  // Read-only: who would go stale if this version were superseded.
  app.get("/v1/artifact-versions/:id/impact", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { version: id });
      const v = await c.query("SELECT id FROM artifact_versions WHERE id=$1", [id]);
      if (!v.rows[0]) throw new Problem(404, "NOT_FOUND", "Version not found");
      const rows = await impactOf(c, id);
      // Someone limited to some projects must not learn about versions in the others.
      const vis = await visibleProjects(c, s);
      if (!vis) return rows;
      const keep = new Set((await c.query("SELECT id FROM artifact_versions WHERE id = ANY($1::uuid[]) AND cm_artifact_project(tenant_id,kind,logical_id) = ANY($2::uuid[])", [rows.map((r) => r.versionId), vis])).rows.map((r) => r.id as string));
      return rows.filter((r) => keep.has(r.versionId));
    });
  });
}
