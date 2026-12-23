import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { sha256 } from "../idempotency";
import { registerVersion } from "../graph";
import { authorizeProject, requireSession, type Ctx } from "./projects";

function frames(v: unknown): number {
  if (!Number.isInteger(v) || (v as number) <= 0) throw new Problem(422, "INVALID", "duration_frames must be a whole number of frames above zero");
  return v as number;
}

export function registerShots(app: FastifyInstance, ctx: Ctx) {
  app.post("/v1/projects/:id/scenes", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const position = (req.body as { position?: number } | undefined)?.position;
    if (!Number.isInteger(position)) throw new Problem(422, "INVALID", "position is required");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { project: id });
      const p = await c.query("SELECT id FROM projects WHERE id=$1", [id]);
      if (!p.rows[0]) throw new Problem(404, "NOT_FOUND", "Project not found");
      const r = await c.query("INSERT INTO scenes(tenant_id, project_id, position, created_by) VALUES ($1,$2,$3,$4) RETURNING id", [s.tenantId, id, position, s.principalId]);
      return { id: r.rows[0].id as string };
    });
    return reply.code(201).send(out);
  });

  app.post("/v1/scenes/:id/shots", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { duration_frames?: unknown; instructions?: string };
    const d = frames(b.duration_frames);
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { scene: id });
      const sc = await c.query("SELECT id FROM scenes WHERE id=$1", [id]);
      if (!sc.rows[0]) throw new Problem(404, "NOT_FOUND", "Scene not found");
      // One creation at a time per scene, so the position counted here is not claimed twice.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`scene:${id}`]);
      const n = await c.query("SELECT count(*)::int AS n FROM shots WHERE scene_id=$1", [id]);
      const shot = await c.query("INSERT INTO shots(tenant_id, scene_id, position, created_by) VALUES ($1,$2,$3,$4) RETURNING id", [s.tenantId, id, n.rows[0].n + 1, s.principalId]);
      const instructions = b.instructions ?? "";
      await c.query("INSERT INTO shot_versions(tenant_id, shot_id, version_no, duration_frames, instructions, hash, created_by) VALUES ($1,$2,1,$3,$4,$5,$6)",
        [s.tenantId, shot.rows[0].id, d, instructions, sha256(`${d}:${instructions}`), s.principalId]);
      await registerVersion(c, { tenantId: s.tenantId, principalId: s.principalId, kind: "shot", logicalId: shot.rows[0].id, versionNo: 1, hash: sha256(`${d}:${instructions}`) });
      return { shot_id: shot.rows[0].id as string, version_no: 1, fps: 24 };
    });
    return reply.code(201).send(out);
  });

  // An edit adds a version; the earlier ones stay as they were.
  app.post("/v1/shots/:id/versions", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { duration_frames?: unknown; instructions?: string; base_version?: number };
    const d = frames(b.duration_frames);
    if (!Number.isInteger(b.base_version)) throw new Problem(422, "INVALID", "base_version is required");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { shot: id });
      // The app role cannot UPDATE shots (they are append-only), so serialise edits with an advisory lock instead of FOR UPDATE.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [id]);
      const sh = await c.query("SELECT id FROM shots WHERE id=$1", [id]);
      if (!sh.rows[0]) throw new Problem(404, "NOT_FOUND", "Shot not found");
      const cur = await c.query("SELECT max(version_no)::int AS v FROM shot_versions WHERE shot_id=$1", [id]);
      if (cur.rows[0].v !== b.base_version) throw new Problem(409, "REVISION_CONFLICT", "The shot changed since you opened it", `Latest version is ${cur.rows[0].v}`);
      const instructions = b.instructions ?? "";
      const next = cur.rows[0].v + 1;
      await c.query("INSERT INTO shot_versions(tenant_id, shot_id, version_no, duration_frames, instructions, hash, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [s.tenantId, id, next, d, instructions, sha256(`${d}:${instructions}`), s.principalId]);
      await registerVersion(c, { tenantId: s.tenantId, principalId: s.principalId, kind: "shot", logicalId: id, versionNo: next, hash: sha256(`${d}:${instructions}`) });
      return { version_no: next };
    });
    return reply.code(201).send(out);
  });

  app.get("/v1/shots/:id/versions", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { shot: id });
      const r = await c.query("SELECT version_no, duration_frames, instructions FROM shot_versions WHERE shot_id=$1 ORDER BY version_no", [id]);
      if (!r.rows.length) throw new Problem(404, "NOT_FOUND", "Shot not found");
      return r.rows;
    });
  });
}
