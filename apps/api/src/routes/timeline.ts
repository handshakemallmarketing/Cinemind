import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { decisionTime } from "../rights";
import { evaluate, record } from "../policy";
import { assemble, compare, edlHash, manifestOf, validateTimelineInput, type Edl, type SourceRecord } from "../timeline";
import { authorizeProject, requireSession, type Ctx } from "./projects";

const ALL = ["owner", "director", "editor"] as const;
const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
type Rev = { id: string; project_id: string; revision_no: number; edl: Edl; edl_hash: string; duration_frames: number; sources: SourceRecord[]; warnings: unknown[]; created_by: string; created_at: string };

export function registerTimeline(app: FastifyInstance, ctx: Ctx) {
  const project = async (req: import("fastify").FastifyRequest, c: import("pg").PoolClient, s: ReturnType<typeof requireSession>, id: string, roles: readonly ("owner" | "director" | "editor")[] = ALL) => {
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    const role = await authorizeProject(req, c, s, [...roles], { project: id });
    if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
    return role;
  };
  const revision = async (c: import("pg").PoolClient, id: string, n: number): Promise<Rev> => {
    const r = (await c.query("SELECT id, project_id, revision_no, edl, edl_hash, duration_frames, sources, warnings, created_by, created_at FROM timeline_revisions WHERE project_id=$1 AND revision_no=$2", [id, n])).rows[0];
    if (!r) throw new Problem(404, "NOT_FOUND", "Timeline revision not found");
    return r as Rev;
  };
  const num = (v: unknown, what: string) => { const n = Number(v); if (!Number.isInteger(n) || n < 1) throw new Problem(422, "INVALID", `${what} must be a revision number`); return n; };

  app.post("/v1/projects/:id/timeline/revisions", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      const role = await project(req, c, s, id);
      const checked = validateTimelineInput(req.body);
      if (!checked.ok) throw new Problem(422, "INVALID_TIMELINE", "The timeline is not valid", "Fix the listed items and save again.", { problems: checked.problems });
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`timeline:${id}`]);
      const e = await evaluate(c, { action: "timeline_assembly", subjectId: id, role, now: await decisionTime(c) });
      if (!e.eligible) throw new Problem(409, "NOT_READY", "This timeline cannot be assembled", "Fix the items listed, then try again.", { blockers: e.failed, policy_version: e.policy_version });
      const cur = (await c.query("SELECT revision_no, edl FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [id])).rows[0] as { revision_no: number; edl: Edl } | undefined;
      const n = cur?.revision_no ?? 0;
      if (n !== checked.doc.base_revision) throw new Problem(409, "REVISION_CONFLICT", "The timeline changed since you opened it", `Latest revision is ${n}`);
      const built = await assemble(c, id, checked.doc, cur?.edl ?? null);
      const hash = edlHash(built.edl);
      const row = (await c.query(
        "INSERT INTO timeline_revisions(tenant_id, project_id, revision_no, edl, edl_hash, duration_frames, sources, warnings, policy_evaluation_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id",
        [s.tenantId, id, n + 1, JSON.stringify(built.edl), hash, built.duration, JSON.stringify(built.sources), JSON.stringify(built.warnings), await record(c, s.tenantId, s.principalId, e), s.principalId])).rows[0];
      return { id: row.id as string, revision_no: n + 1, edl_hash: hash, duration_frames: built.duration, fps: built.edl.fps, warnings: built.warnings, edl: built.edl, changes: cur ? compare(cur.edl, built.edl) : null };
    });
    return reply.code(201).send(out);
  });

  app.get("/v1/projects/:id/timeline", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await project(req, c, s, id);
      const r = (await c.query("SELECT revision_no FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [id])).rows[0];
      if (!r) return { revision_no: 0, edl: null, warnings: [], duration_frames: 0 };
      const v = await revision(c, id, r.revision_no);
      return { revision_no: v.revision_no, edl_hash: v.edl_hash, duration_frames: v.duration_frames, fps: v.edl.fps, warnings: v.warnings, edl: v.edl, created_at: v.created_at };
    });
  });

  app.get("/v1/projects/:id/timeline/revisions", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await project(req, c, s, id);
      return (await c.query("SELECT revision_no, edl_hash, duration_frames, created_by, created_at FROM timeline_revisions WHERE project_id=$1 ORDER BY revision_no", [id])).rows;
    });
  });

  app.get("/v1/projects/:id/timeline/revisions/:n", async (req) => {
    const s = requireSession(req, ctx); const { id, n } = req.params as { id: string; n: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => { await project(req, c, s, id); const v = await revision(c, id, num(n, "The revision")); return { ...v, fps: v.edl.fps }; });
  });

  app.get("/v1/projects/:id/timeline/compare", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const q = req.query as { from?: string; to?: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await project(req, c, s, id);
      const a = await revision(c, id, num(q.from, "from")), b = await revision(c, id, num(q.to, "to"));
      return { from: a.revision_no, to: b.revision_no, ...compare(a.edl, b.edl) };
    });
  });

  // Rebuilt only from the saved revision: asking twice, or after later edits, gives the same answer.
  app.get("/v1/projects/:id/timeline/revisions/:n/manifest", async (req) => {
    const s = requireSession(req, ctx); const { id, n } = req.params as { id: string; n: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => { await project(req, c, s, id); return manifestOf(await revision(c, id, num(n, "The revision"))); });
  });
}
