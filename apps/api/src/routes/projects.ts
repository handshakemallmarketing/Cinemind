import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool, PoolClient } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { sessionFromRequest, type Session } from "../auth";
import { Problem } from "../problem";
import { checkKey, storeKey, sha256 } from "../idempotency";
import { registerVersion } from "../graph";

export type Ctx = { pool: Pool; allowTestSessions: boolean };
export type Role = "owner" | "director" | "editor";

// Looks up the caller's role in the members table inside the tenant transaction.
export async function authorize(req: FastifyRequest, c: PoolClient, s: Session, allowed: Role[]): Promise<Role> {
  const r = await c.query("SELECT role FROM members WHERE principal_id=$1 AND status='active'", [s.principalId]);
  const role = r.rows[0]?.role as Role | undefined;
  if (!role) throw new Problem(403, "FORBIDDEN", "Not a member of this workspace");
  if (!allowed.includes(role)) throw new Problem(403, "FORBIDDEN", "Your role cannot do this", `Needs one of: ${allowed.join(", ")}`);
  return role;
}

export function requireSession(req: FastifyRequest, ctx: Ctx): Session {
  const s = sessionFromRequest(req, ctx.allowTestSessions);
  if (!s) throw new Problem(401, "UNAUTHENTICATED", "Sign in first");
  return s;
}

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
      await authorize(req, c, s, ["owner", "director", "editor"]);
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
      await authorize(req, c, s, ["owner", "director", "editor"]);
      return (await c.query("SELECT id, brief, status, revision FROM projects ORDER BY created_at DESC")).rows;
    });
  });
  app.get("/v1/projects/:id/scripts", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director", "editor"]);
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
      await authorize(req, c, s, ["owner", "director", "editor"]);
      return (await c.query("SELECT id, kind, version_no, hash FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no", [lid])).rows;
    });
  });
}
