import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { authorizeProject, requireSession, type Ctx } from "./projects";

const uuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const projection = "id, project_id, shot_id, shot_version_id, revision, parent_context_id, manifest, context_hash, created_at, created_by";
// A persisted context is always draft-only until separate readiness, production
// approvals, rights scope and memory policy exist. It cannot authorize a job.
export function registerProductionContexts(app: FastifyInstance, ctx: Ctx) {
  app.post("/v1/shots/:id/production-contexts", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { shot_version_id?: unknown; input_version_ids?: unknown; base_revision?: unknown };
    if (!uuid(id) || !uuid(b.shot_version_id) || !Array.isArray(b.input_version_ids) || b.input_version_ids.length > 256 || !b.input_version_ids.every(uuid) ||
        new Set(b.input_version_ids.map(v=>v.toLowerCase())).size !== b.input_version_ids.length || b.input_version_ids.some(v=>v.toLowerCase() === String(b.shot_version_id).toLowerCase()) ||
        !Number.isSafeInteger(b.base_revision) || (b.base_revision as number)<0) throw new Problem(422,"INVALID","A shot version, unique input version IDs and a nonnegative base context revision are required");
    const out = await withTenant(ctx.pool, s.tenantId, async c => {
      // Every input is authorized like the shot, so a version in a project the caller cannot reach
      // answers exactly as a version that does not exist.
      await authorizeProject(req, c, s, ["owner","director","editor"], { shot: id }, ...(b.input_version_ids as string[]).map(v => ({ version: v })));
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`production-context:${s.tenantId}:${id.toLowerCase()}`]);
      const shot = (await c.query(`SELECT av.id, cm_artifact_project(av.tenant_id,av.kind,av.logical_id) AS project_id
        FROM artifact_versions av WHERE av.id=$1 AND av.kind='shot' AND av.logical_id=$2`,[b.shot_version_id,id])).rows[0];
      if (!shot?.project_id) throw new Problem(404,"NOT_FOUND","Shot version not found");
      const inputs = await c.query(`SELECT av.id,cm_artifact_project(av.tenant_id,av.kind,av.logical_id) AS project_id FROM artifact_versions av WHERE av.id=ANY($1::uuid[])`,[b.input_version_ids]);
      if (inputs.rowCount !== (b.input_version_ids as string[]).length) throw new Problem(404,"NOT_FOUND","An input version was not found");
      if (inputs.rows.some(r=>r.project_id!==shot.project_id)) throw new Problem(409,"STATE_CONFLICT","An input belongs to another project or unsupported artifact kind");
      const previous = (await c.query("SELECT id,revision FROM production_contexts WHERE shot_id=$1 ORDER BY revision DESC LIMIT 1",[id])).rows[0];
      const actual = previous?.revision ?? 0;
      if (actual!==b.base_revision) throw new Problem(409,"REVISION_CONFLICT","Production context changed; reload the latest revision");
      const result = await c.query(`INSERT INTO production_contexts(tenant_id,project_id,shot_id,shot_version_id,revision,parent_context_id,input_version_ids,created_by)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING ${projection}`, [s.tenantId,shot.project_id,id,b.shot_version_id,actual+1,previous?.id??null,b.input_version_ids,s.principalId]);
      return {...result.rows[0],state:"DRAFT_ONLY",generation_ready:false};
    });
    return reply.code(201).send(out);
  });
  app.get("/v1/production-contexts/:id", async req => {
    const s = requireSession(req,ctx); const {id}=req.params as {id:string};
    if (!uuid(id)) throw new Problem(404,"NOT_FOUND","Production context not found");
    return withTenant(ctx.pool,s.tenantId,async c => {
      await authorizeProject(req, c, s, ["owner","director","editor"], { context: id });
      const row=(await c.query(`SELECT ${projection} FROM production_contexts WHERE id=$1`,[id])).rows[0];
      if (!row) throw new Problem(404,"NOT_FOUND","Production context not found");
      return {...row,state:"DRAFT_ONLY",generation_ready:false};
    });
  });
}
