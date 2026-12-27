import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { checkKey, storeKey, sha256 } from "../idempotency";
import { registerVersion } from "../graph";
import { authorizeProject, requireSession, type Ctx } from "./projects";

type Tx = Parameters<Parameters<typeof withTenant>[2]>[0];

// Writes the next script version only if the caller's base revision is still the latest.
async function writeScript(c: Tx, tenantId: string, principal: string, projectId: string, content: string, base: number) {
  const p = await c.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [projectId]);
  if (!p.rows[0]) throw new Problem(404, "NOT_FOUND", "Project not found");
  await c.query("INSERT INTO scripts(tenant_id, project_id, created_by) VALUES ($1,$2,$3) ON CONFLICT (project_id, language) DO NOTHING", [tenantId, projectId, principal]);
  const s = await c.query("SELECT id FROM scripts WHERE project_id=$1 AND language='en'", [projectId]);
  const cur = await c.query("SELECT coalesce(max(revision),0)::int AS r FROM script_versions WHERE script_id=$1", [s.rows[0].id]);
  if (cur.rows[0].r !== base) throw new Problem(409, "REVISION_CONFLICT", "The script changed since you opened it", `Latest revision is ${cur.rows[0].r}`);
  const next = base + 1;
  const hash = sha256(content);
  await c.query("INSERT INTO script_versions(tenant_id, script_id, revision, body, hash, created_by) VALUES ($1,$2,$3,$4,$5,$6)", [tenantId, s.rows[0].id, next, content, hash, principal]);
  await registerVersion(c, { tenantId, principalId: principal, kind: "script", logicalId: s.rows[0].id, versionNo: next, hash });
  await c.query("UPDATE projects SET revision = revision + 1 WHERE id=$1", [projectId]);
  const pr = await c.query("SELECT revision FROM projects WHERE id=$1", [projectId]);
  return { script_revision: next, revision: pr.rows[0].revision as number, hash };
}

export function registerScripts(app: FastifyInstance, ctx: Ctx) {
  app.post("/v1/projects/:id/scripts", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const b = req.body as { content?: string; base_revision?: number };
    if (typeof b?.content !== "string" || b.content.length === 0) throw new Problem(422, "INVALID", "Script content cannot be empty");
    if (!Number.isInteger(b.base_revision) || (b.base_revision as number) < 0) throw new Problem(422, "INVALID", "base_revision is required");
    const key = req.headers["idempotency-key"] as string | undefined;
    const reqHash = sha256(`POST /v1/projects/${id}/scripts` + b.content + ":" + b.base_revision);
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { project: id });
      const k = await checkKey(c, s.tenantId, key, reqHash);
      if ("conflict" in k) throw new Problem(409, "IDEMPOTENCY_CONFLICT", "That Idempotency-Key was used for a different request");
      if ("replay" in k) return k.replay;
      const resp = await writeScript(c, s.tenantId, s.principalId, id, b.content!, b.base_revision!);
      await storeKey(c, s.tenantId, s.principalId, key, reqHash, 201, resp);
      return { status: 201, body: resp };
    });
    return reply.code(out.status).send(out.body);
  });

  // Restoring copies an older version forward as a new one, so history is never rewritten.
  app.post("/v1/projects/:id/restore", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const v = (req.body as { version?: number })?.version;
    if (!Number.isInteger(v)) throw new Problem(422, "INVALID", "version is required");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director"], { project: id });
      const old = await c.query(
        `SELECT sv.body FROM script_versions sv JOIN scripts s ON s.id=sv.script_id WHERE s.project_id=$1 AND sv.revision=$2`, [id, v]);
      if (!old.rows[0]) throw new Problem(404, "NOT_FOUND", "That version does not exist");
      const cur = await c.query(
        `SELECT max(sv.revision)::int AS r FROM script_versions sv JOIN scripts s ON s.id=sv.script_id WHERE s.project_id=$1`, [id]);
      return writeScript(c, s.tenantId, s.principalId, id, old.rows[0].body, cur.rows[0].r);
    });
    return reply.code(201).send(out);
  });
}
