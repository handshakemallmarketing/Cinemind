import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { ACTIONS, POLICY_VERSION, evaluate, record, type Action } from "../policy";
import { authorizeProject, requireSession, type Ctx } from "./projects";

const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

export function registerPolicy(app: FastifyInstance, ctx: Ctx) {
  app.get("/v1/policy", async (req) => {
    requireSession(req, ctx);
    return { policy_version: POLICY_VERSION, actions: Object.entries(ACTIONS).map(([action, d]) => ({ action, subject: d.subject, roles: d.roles })) };
  });

  // Ask whether an action is allowed now, and keep the answer. Anyone on the project may ask;
  // the answer names the caller's own role if it is not enough.
  app.post("/v1/policy/evaluations", async (req, reply) => {
    const s = requireSession(req, ctx);
    const b = (req.body ?? {}) as { action?: string; subject_id?: unknown };
    if (!b.action || !(b.action in ACTIONS) || !isUuid(b.subject_id)) throw new Problem(422, "INVALID", `action (one of ${Object.keys(ACTIONS).join(", ")}) and subject_id are required`);
    const action = b.action as Action;
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      const kind = ACTIONS[action].subject;
      const role = await authorizeProject(req, c, s, ["owner", "director", "editor"], kind === "project" ? { project: b.subject_id as string } : { context: b.subject_id as string });
      const exists = kind === "project" ? await c.query("SELECT 1 FROM projects WHERE id=$1", [b.subject_id]) : await c.query("SELECT 1 FROM production_contexts WHERE id=$1", [b.subject_id]);
      if (!exists.rowCount) throw new Problem(404, "NOT_FOUND", "Subject not found");
      const e = await evaluate(c, { action, subjectId: b.subject_id as string, role, now: new Date() });
      return { id: await record(c, s.tenantId, s.principalId, e), ...e };
    });
    return reply.code(201).send(out);
  });

  app.get("/v1/policy/evaluations/:id", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Evaluation not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { evaluation: id });
      const r = (await c.query("SELECT id, project_id, action, subject_kind, subject_id, policy_version, eligible, failed, evaluated, evaluated_by, role, evaluated_at FROM policy_evaluations WHERE id=$1", [id])).rows[0];
      if (!r) throw new Problem(404, "NOT_FOUND", "Evaluation not found");
      return r;
    });
  });
}
