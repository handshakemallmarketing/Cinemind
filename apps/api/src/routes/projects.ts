import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { sessionFromRequest, type Session } from "../auth";
import { Problem } from "../problem";
import { checkKey, storeKey, sha256 } from "../idempotency";
import { registerVersion } from "../graph";

import type { JobRunner } from "../runner";
// `runner` is set only when drafts and suggestions run behind the reply. `writerDelayMs` is a test lever for the stand-in writer.
export type Ctx = { pool: Pool; allowTestSessions: boolean; runner?: JobRunner | null; writerDelayMs?: number; writerKey?: string };
export type Role = "owner" | "director" | "editor";

type Member = { role: Role; scope: "all" | "assigned" };
async function memberOf(c: PoolClient, s: Session): Promise<Member> {
  const r = await c.query("SELECT role, project_scope FROM members WHERE principal_id=$1 AND status='active'", [s.principalId]);
  if (!r.rows[0]) throw new Problem(403, "FORBIDDEN", "Not a member of this workspace");
  return { role: r.rows[0].role as Role, scope: r.rows[0].project_scope };
}
function requireRole(m: Member, allowed: Role[]) {
  if (!allowed.includes(m.role)) throw new Problem(403, "FORBIDDEN", "Your role cannot do this", `Needs one of: ${allowed.join(", ")}`);
}

// For anything that is not inside one project (assets, actors, rights, creating
// projects). A member limited to assigned projects is refused, so a route that
// has not been given a project check stays closed to them.
export async function authorize(_req: FastifyRequest, c: PoolClient, s: Session, allowed: Role[]): Promise<Role> {
  const m = await memberOf(c, s);
  requireRole(m, allowed);
  if (m.scope !== "all") throw new Problem(403, "FORBIDDEN", "This needs access to all projects", "Ask a workspace owner to widen your access.");
  return m.role;
}

export type Target =
  | { project: string } | { script: string } | { scene: string } | { shot: string } | { version: string }
  | { character: string } | { context: string } | { approval: string } | { contextApproval: string }
  | { fact: string } | { request: string } | { snapshot: string } | { element: string } | { evaluation: string } | { take: string } | { job: string } | { draft: string } | { suggestion: string };

const TARGET_SQL: Record<string, string> = {
  project: "SELECT id AS p FROM projects WHERE id=$1",
  script: "SELECT project_id AS p FROM scripts WHERE id=$1",
  scene: "SELECT project_id AS p FROM scenes WHERE id=$1",
  shot: "SELECT sc.project_id AS p FROM shots sh JOIN scenes sc ON sc.tenant_id=sh.tenant_id AND sc.id=sh.scene_id WHERE sh.id=$1",
  version: "SELECT cm_artifact_project(tenant_id,kind,logical_id) AS p FROM artifact_versions WHERE id=$1",
  character: "SELECT project_id AS p FROM characters WHERE id=$1",
  context: "SELECT project_id AS p FROM production_contexts WHERE id=$1",
  approval: "SELECT cm_artifact_project(av.tenant_id,av.kind,av.logical_id) AS p FROM approvals a JOIN artifact_versions av ON av.tenant_id=a.tenant_id AND av.id=a.subject_version_id WHERE a.id=$1",
  fact: "SELECT project_id AS p FROM continuity_facts WHERE id=$1",
  request: "SELECT sc.project_id AS p FROM continuity_requests r JOIN scenes sc ON sc.tenant_id=r.tenant_id AND sc.id=r.scene_id WHERE r.id=$1",
  snapshot: "SELECT project_id AS p FROM continuity_snapshots WHERE id=$1",
  element: "SELECT project_id AS p FROM sp_elements WHERE id=$1",
  evaluation: "SELECT project_id AS p FROM policy_evaluations WHERE id=$1",
  take: "SELECT project_id AS p FROM takes WHERE id=$1",
  job: "SELECT project_id AS p FROM gen_jobs WHERE id=$1",
  draft: "SELECT project_id AS p FROM screenplay_drafts WHERE id=$1",
  suggestion: "SELECT project_id AS p FROM shot_suggestions WHERE id=$1",
  contextApproval: "SELECT pc.project_id AS p FROM context_approvals ca JOIN production_contexts pc ON pc.tenant_id=ca.tenant_id AND pc.id=ca.context_id WHERE ca.id=$1",
};
export async function projectOfTarget(c: PoolClient, t: Target): Promise<string | null> {
  const [kind, id] = Object.entries(t)[0] as [string, string];
  if (typeof id !== "string") return null;
  const r = await c.query(TARGET_SQL[kind]!, [id]);
  return (r.rows[0]?.p as string | undefined) ?? null;
}

// For anything inside a project. Members with access to all projects behave as
// before. Members limited to assigned projects need an active assignment to
// every project the request touches; otherwise the answer is the same 404 as a
// project that does not exist, so another project's existence is not revealed.
export async function authorizeProject(_req: FastifyRequest, c: PoolClient, s: Session, allowed: Role[], ...targets: Target[]): Promise<Role> {
  const m = await memberOf(c, s);
  requireRole(m, allowed);
  if (m.scope === "all") return m.role;
  for (const t of targets) {
    const p = await projectOfTarget(c, t);
    const ok = p && (await c.query("SELECT 1 FROM project_assignments WHERE project_id=$1 AND principal_id=$2 AND revoked_at IS NULL", [p, s.principalId])).rowCount;
    if (!ok) throw new Problem(404, "NOT_FOUND", "Not found");
  }
  return m.role;
}

// Projects this caller may see: null means all of them.
export async function visibleProjects(c: PoolClient, s: Session): Promise<string[] | null> {
  const m = await memberOf(c, s);
  if (m.scope === "all") return null;
  return (await c.query("SELECT project_id FROM project_assignments WHERE principal_id=$1 AND revoked_at IS NULL", [s.principalId])).rows.map((r) => r.project_id as string);
}

export function requireSession(req: FastifyRequest, ctx: Ctx): Session {
  const s = sessionFromRequest(req, ctx.allowTestSessions);
  if (!s) throw new Problem(401, "UNAUTHENTICATED", "Sign in first");
  return s;
}

const isUuid = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(x);

export function registerProjects(app: FastifyInstance, ctx: Ctx) {
  app.post("/v1/projects", async (req, reply) => {
    const s = requireSession(req, ctx);
    const brief = (req.body as { brief?: string } | undefined)?.brief;
    if (!brief || !brief.trim()) throw new Problem(422, "INVALID", "A brief is required");
    const key = req.headers["idempotency-key"] as string | undefined;
    const reqHash = sha256("POST /v1/projects" + JSON.stringify({ brief }));
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director", "editor"]);
      const k = await checkKey(c, s.tenantId, key, reqHash);
      if ("conflict" in k) throw new Problem(409, "IDEMPOTENCY_CONFLICT", "That Idempotency-Key was used for a different request");
      if ("replay" in k) return k.replay;
      const p = await c.query("INSERT INTO projects(tenant_id, brief, created_by) VALUES ($1,$2,$3) RETURNING id, revision", [s.tenantId, brief, s.principalId]);
      await c.query("INSERT INTO project_versions(tenant_id, project_id, version_no, brief, hash, created_by) VALUES ($1,$2,1,$3,$4,$5)",
        [s.tenantId, p.rows[0].id, brief, sha256(brief), s.principalId]);
      await registerVersion(c, { tenantId: s.tenantId, principalId: s.principalId, kind: "project", logicalId: p.rows[0].id, versionNo: 1, hash: sha256(brief) });
      const resp = { id: p.rows[0].id as string, revision: p.rows[0].revision as number };
      await storeKey(c, s.tenantId, s.principalId, key, reqHash, 201, resp);
      return { status: 201, body: resp };
    });
    return reply.code(out.status).send(out.body);
  });

  app.get("/v1/projects/:id", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { project: id });
      const p = await c.query("SELECT id, brief, delivery, status, revision FROM projects WHERE id=$1", [id]);
      if (!p.rows[0]) throw new Problem(404, "NOT_FOUND", "Project not found");
      const sc = await c.query(
        `SELECT sv.revision, sv.body, sv.hash, av.id AS version_id FROM script_versions sv JOIN scripts s ON s.id=sv.script_id
         LEFT JOIN artifact_versions av ON av.logical_id = s.id AND av.version_no = sv.revision
         WHERE s.project_id=$1 ORDER BY sv.revision DESC LIMIT 1`, [id]);
      return { ...p.rows[0], script: sc.rows[0] ?? null };
    });
    return reply.header("etag", `"${out.revision}"`).send(out);
  });
}

export function registerProjectLists(app: FastifyInstance, ctx: Ctx) {
  app.get("/v1/projects", async (req) => {
    const s = requireSession(req, ctx);
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"]);
      const vis = await visibleProjects(c, s);
      return (await c.query("SELECT id, brief, status, revision FROM projects WHERE ($1::uuid[] IS NULL OR id = ANY($1::uuid[])) ORDER BY created_at DESC", [vis])).rows;
    });
  });
  app.get("/v1/projects/:id/scripts", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { project: id });
      // A member who may see every project is not checked per project above, and row security hides another company's project. Without this the answer would be an empty list, the same as for a project that does not exist, instead of "not found".
      if (!isUuid(id) || !(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Not found");
      return (await c.query(`SELECT sv.revision, sv.hash, sv.created_at FROM script_versions sv JOIN scripts s ON s.id=sv.script_id WHERE s.project_id=$1 ORDER BY sv.revision`, [id])).rows;
    });
  });
}

export function registerRegistryRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get("/v1/artifact-versions", async (req) => {
    const s = requireSession(req, ctx);
    const lid = (req.query as { logical_id?: string }).logical_id;
    if (!lid) throw new Problem(422, "INVALID", "logical_id is required");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"]);
      const vis = await visibleProjects(c, s);
      return (await c.query("SELECT id, kind, version_no, hash FROM artifact_versions WHERE logical_id=$1 AND ($2::uuid[] IS NULL OR cm_artifact_project(tenant_id,kind,logical_id) = ANY($2::uuid[])) ORDER BY version_no", [lid, vis])).rows;
    });
  });
}
