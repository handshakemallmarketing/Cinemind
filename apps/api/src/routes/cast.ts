import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { insertRights, type RightsInput } from "../rights";
import { authorize, requireSession, type Ctx } from "./projects";

export function registerCast(app: FastifyInstance, ctx: Ctx) {
  app.post("/v1/actors", async (req, reply) => {
    const s = requireSession(req, ctx);
    const b = (req.body ?? {}) as { identity_type?: string; name?: string; description?: string; rights?: RightsInput };
    if (!["synthetic", "licensed"].includes(b.identity_type ?? "")) throw new Problem(422, "INVALID", "identity_type must be synthetic or licensed");
    if (!b.name || !b.name.trim()) throw new Problem(422, "INVALID", "A name is required");
    if (b.identity_type === "licensed" && !b.rights) throw new Problem(422, "INVALID", "A licensed actor needs a rights record", "Add the licence or consent that lets you use this person.");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director", "editor"]);
      const a = await c.query("INSERT INTO actors(tenant_id, identity_type, name, description, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id", [s.tenantId, b.identity_type, b.name, b.description ?? null, s.principalId]);
      const id = a.rows[0].id as string;
      if (b.rights) await insertRights(c, s.tenantId, s.principalId, { kind: "actor", id }, b.rights);
      return { id };
    });
    return reply.code(201).send(out);
  });

  app.post("/v1/projects/:id/characters", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { actor_id?: string; role_name?: string; motivation?: string; narrative_age?: string; constraints?: object };
    if (!b.actor_id || !b.role_name || !b.role_name.trim()) throw new Problem(422, "INVALID", "actor_id and role_name are required");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director", "editor"]);
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      if (!(await c.query("SELECT 1 FROM actors WHERE id=$1", [b.actor_id])).rowCount) throw new Problem(404, "NOT_FOUND", "Actor not found");
      const r = await c.query(
        "INSERT INTO characters(tenant_id, project_id, actor_id, role_name, motivation, narrative_age, constraints, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
        [s.tenantId, id, b.actor_id, b.role_name, b.motivation ?? null, b.narrative_age ?? null, b.constraints ?? {}, s.principalId]);
      return { id: r.rows[0].id as string };
    });
    return reply.code(201).send(out);
  });
}
