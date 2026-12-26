import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { impactOfRevision, latestElements, validateDoc, writeRevision } from "../screenplay";
import { compileSpec, specStatus, validateSpecInput } from "../shot-spec";
import { authorizeProject, requireSession, type Ctx } from "./projects";

const ALL = ["owner", "director", "editor"] as const;
const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

export function registerScreenplay(app: FastifyInstance, ctx: Ctx) {
  app.post("/v1/projects/:id/screenplay/revisions", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      const checked = validateDoc(req.body);
      if (!checked.ok) throw new Problem(422, "INVALID_SCREENPLAY", "The screenplay is not valid", "Fix the listed items and save again.", { problems: checked.problems });
      const r = await writeRevision(c, s.tenantId, s.principalId, id, checked.doc);
      return { ...r, impact: await impactOfRevision(c, id, r.revision_id) };
    });
    return reply.code(201).send(out);
  });

  // The current screenplay as a tree, with each element's stable ID and the version a shot would cite.
  app.get("/v1/projects/:id/screenplay", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      const role = await authorizeProject(req, c, s, [...ALL], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      const latest = (await c.query("SELECT revision_no, source FROM screenplay_revisions WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [id])).rows[0];
      const rev = (latest?.revision_no as number | undefined) ?? 0;
      const live = (await latestElements(c, id)).filter((e) => !e.removed);
      const content = new Map((await c.query("SELECT id, content FROM sp_element_versions WHERE id = ANY($1::uuid[])", [live.map((e) => e.version_id)])).rows.map((r) => [r.id as string, r.content]));
      const node = (e: typeof live[number]) => ({ id: e.element_id, version_id: e.version_id, version_no: e.version_no, ...(e.scene_id ? { scene_id: e.scene_id } : {}), ...content.get(e.version_id) });
      const kids = (p: string, kind: string) => live.filter((e) => e.kind === kind && e.parent_element_id === p).sort((a, b) => a.position - b.position);
      return {
        revision: rev,
        // Where the latest revision came from: a person (manual), a draft, or a paste. The studio marks the last two as not yet reviewed.
        source: (latest?.source as string | undefined) ?? "manual",
        // Where the screenplay began, for as long as nobody has said they checked it. Unlike `source`, this survives later edits.
        provenance: await provenanceOf(c, id, s.principalId, role),
        scenes: live.filter((e) => e.kind === "scene").sort((a, b) => a.position - b.position).map((sc) => ({ ...node(sc),
          beats: kids(sc.element_id, "beat").map((b) => ({ ...node(b), dialogue: kids(b.element_id, "dialogue").map(node) })) })),
      };
    });
  });

  // "I have checked every scene." Only a person's own statement ends the not-reviewed mark; saving an edit never does.
  // It approves nothing and changes no revision.
  app.post("/v1/projects/:id/screenplay/review", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      const role = await authorizeProject(req, c, s, ["owner", "editor"], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      const origin = await originOf(c, id);
      if (!origin) throw new Problem(409, "NOTHING_TO_REVIEW", "There is nothing to review", "Only an AI draft or a pasted screenplay needs a review.");
      await c.query("INSERT INTO screenplay_reviews(tenant_id, project_id, revision_id, reviewed_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [s.tenantId, id, origin.id, s.principalId]);
      return (await provenanceOf(c, id, s.principalId, role))!;
    });
  });

  app.get("/v1/projects/:id/screenplay/revisions/:n", async (req) => {
    const s = requireSession(req, ctx); const { id, n } = req.params as { id: string; n: string };
    if (!isUuid(id) || !/^\d{1,9}$/.test(n)) throw new Problem(404, "NOT_FOUND", "Revision not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { project: id });
      const r = (await c.query("SELECT id, revision_no, doc_hash, created_at, created_by FROM screenplay_revisions WHERE project_id=$1 AND revision_no=$2", [id, Number(n)])).rows[0];
      if (!r) throw new Problem(404, "NOT_FOUND", "Revision not found");
      const ch = (await c.query("SELECT element_id, change FROM sp_element_versions WHERE revision_id=$1 ORDER BY change, element_id", [r.id])).rows;
      const of = (k: string) => ch.filter((x) => x.change === k).map((x) => x.element_id as string);
      return { revision_no: r.revision_no, doc_hash: r.doc_hash, created_at: r.created_at, created_by: r.created_by, added: of("added"), changed: of("changed"), moved: of("moved"), removed: of("removed"), impact: await impactOfRevision(c, id, r.id) };
    });
  });

  app.get("/v1/screenplay/elements/:id/history", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Element not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { element: id });
      const rows = (await c.query(
        "SELECT v.id AS version_id, v.version_no, v.change, v.removed, v.content, r.revision_no, r.created_at FROM sp_element_versions v JOIN screenplay_revisions r ON r.tenant_id=v.tenant_id AND r.id=v.revision_id WHERE v.element_id=$1 ORDER BY v.version_no", [id])).rows;
      if (!rows.length) throw new Problem(404, "NOT_FOUND", "Element not found");
      return { element_id: id, versions: rows };
    });
  });

  // ---- Shot specifications ----
  app.post("/v1/shots/:id/specs", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Shot not found");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { shot: id });
      const project = (await c.query("SELECT sc.project_id FROM shots sh JOIN scenes sc ON sc.tenant_id=sh.tenant_id AND sc.id=sh.scene_id WHERE sh.id=$1", [id])).rows[0]?.project_id as string | undefined;
      if (!project) throw new Problem(404, "NOT_FOUND", "Shot not found");
      const checked = validateSpecInput(req.body);
      if (!checked.ok) throw new Problem(422, "INVALID_SPEC", "The shot specification is not valid", "Fix the listed items and save again.", { problems: checked.problems });
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`screenplay:${project}`]);
      const r = await compileSpec(c, s.tenantId, project, id, checked.value, checked.unsupported);
      const row = (await c.query(
        "INSERT INTO shot_specs(tenant_id, project_id, shot_id, context_id, revision, spec, spec_hash, source_element_version_ids, unsupported, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id",
        [s.tenantId, project, id, r.contextId, r.revision, JSON.stringify(r.spec), r.hash, r.sources, JSON.stringify(checked.unsupported), s.principalId])).rows[0];
      return { id: row.id as string, revision: r.revision, spec_hash: r.hash, spec: r.spec, unsupported: checked.unsupported, generation_ready: false };
    });
    return reply.code(201).send(out);
  });

  app.get("/v1/shots/:id/specs", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Shot not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { shot: id });
      if (!(await c.query("SELECT 1 FROM shots WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Shot not found");
      const rows = (await c.query("SELECT id, shot_id, context_id, revision, spec, spec_hash, source_element_version_ids, unsupported, created_at FROM shot_specs WHERE shot_id=$1 ORDER BY revision", [id])).rows;
      const out = [];
      for (const r of rows) out.push({ ...r, source_element_version_ids: undefined, status: await specStatus(c, r) });
      return out;
    });
  });

  // ---- Takes: planned only. Nothing here calls a provider or spends anything. ----
  app.post("/v1/shots/:id/takes", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { spec_id?: unknown };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Shot not found");
    if (!isUuid(b.spec_id)) throw new Problem(422, "INVALID", "spec_id is required");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { shot: id });
      const sp = (await c.query("SELECT id, project_id, shot_id, context_id, revision, source_element_version_ids FROM shot_specs WHERE id=$1 AND shot_id=$2", [b.spec_id, id])).rows[0];
      if (!sp) throw new Problem(404, "NOT_FOUND", "Specification not found for this shot");
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`take:${id}`]);
      const st = await specStatus(c, sp);
      if (!st.current) throw new Problem(409, "SPEC_STALE", "That specification is out of date", "Compile a new specification first.", { reasons: st.reasons });
      const n = (await c.query("SELECT COALESCE(max(take_no),0)::int + 1 AS n FROM takes WHERE shot_id=$1", [id])).rows[0].n as number;
      const r = (await c.query("INSERT INTO takes(tenant_id, project_id, shot_id, spec_id, take_no, status, created_by) VALUES ($1,$2,$3,$4,$5,'planned',$6) RETURNING id", [s.tenantId, sp.project_id, id, sp.id, n, s.principalId])).rows[0];
      return { id: r.id as string, take_no: n, status: "planned", spec_id: sp.id };
    });
    return reply.code(201).send(out);
  });
  app.get("/v1/shots/:id/takes", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Shot not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { shot: id });
      if (!(await c.query("SELECT 1 FROM shots WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Shot not found");
      return (await c.query("SELECT id, take_no, status, spec_id, created_at FROM takes WHERE shot_id=$1 ORDER BY take_no", [id])).rows;
    });
  });
}

// The newest revision that did not start with a person typing it: the draft or paste the screenplay descends from.
async function originOf(c: PoolClient, projectId: string) {
  return (await c.query("SELECT id, revision_no, source FROM screenplay_revisions WHERE project_id=$1 AND source <> 'manual' ORDER BY revision_no DESC LIMIT 1", [projectId])).rows[0] as { id: string; revision_no: number; source: string } | undefined;
}
async function provenanceOf(c: PoolClient, projectId: string, principalId: string, role: string) {
  const o = await originOf(c, projectId);
  if (!o) return null;
  const r = (await c.query("SELECT reviewed_by, reviewed_at FROM screenplay_reviews WHERE revision_id=$1", [o.id])).rows[0];
  return { source: o.source, revision_no: o.revision_no, reviewed: !!r, reviewed_at: r ? (r.reviewed_at as Date).toISOString() : null, reviewed_by_you: r ? r.reviewed_by === principalId : false, can_review: role === "owner" || role === "editor" };
}
