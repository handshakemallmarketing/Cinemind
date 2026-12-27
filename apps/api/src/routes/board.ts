import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { authorizeProject, requireSession, type Ctx } from "./projects";

const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

// One read for the studio's shot board: every shot of the project with its length, its newest specification
// and each take with the state of its simulated job. It only reads; nothing here can start, retry or cancel work.
export function registerBoard(app: FastifyInstance, ctx: Ctx) {
  app.get("/v1/projects/:id/shots", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      const shots = (await c.query(
        `SELECT sh.id, sh.scene_id, sh.position,
                (SELECT v.duration_frames FROM shot_versions v WHERE v.shot_id=sh.id ORDER BY v.version_no DESC LIMIT 1) AS duration_frames,
                (SELECT v.version_no FROM shot_versions v WHERE v.shot_id=sh.id ORDER BY v.version_no DESC LIMIT 1) AS version_no,
                (SELECT v.instructions FROM shot_versions v WHERE v.shot_id=sh.id ORDER BY v.version_no DESC LIMIT 1) AS instructions,
                -- A suggested shot keeps its mark only while nobody has changed it: any later version means a person has been at it.
                (EXISTS (SELECT 1 FROM suggested_shots ss WHERE ss.shot_id=sh.id)
                 AND (SELECT count(*) FROM shot_versions v WHERE v.shot_id=sh.id) = 1) AS suggested
           FROM shots sh JOIN scenes sc ON sc.tenant_id=sh.tenant_id AND sc.id=sh.scene_id
          WHERE sc.project_id=$1 ORDER BY sc.position, sh.position, sh.created_at`, [id])).rows;
      const specs = (await c.query("SELECT DISTINCT ON (shot_id) shot_id, id, revision, spec FROM shot_specs WHERE project_id=$1 ORDER BY shot_id, revision DESC", [id])).rows;
      const takes = (await c.query("SELECT id, shot_id, take_no, status, spec_id FROM takes WHERE project_id=$1 ORDER BY shot_id, take_no", [id])).rows;
      const jobs = (await c.query("SELECT id, take_id, status, attempts, max_attempts, simulated, last_error FROM gen_jobs WHERE project_id=$1 ORDER BY created_at", [id])).rows;
      return {
        shots: shots.map((sh) => {
          const sp = specs.find((x) => x.shot_id === sh.id);
          return {
            shot_id: sh.id, scene_id: sh.scene_id, position: sh.position, duration_frames: sh.duration_frames, version_no: sh.version_no, suggested: sh.suggested, instructions: sh.instructions,
            spec: sp ? { id: sp.id, revision: sp.revision, narrative_purpose: sp.spec?.narrative_purpose ?? null, framing: sp.spec?.framing ?? null } : null,
            takes: takes.filter((t) => t.shot_id === sh.id).map((t) => ({
              id: t.id, take_no: t.take_no, status: t.status,
              job: (() => { const j = jobs.filter((x) => x.take_id === t.id).at(-1); return j ? { id: j.id, status: j.status, attempts: j.attempts, max_attempts: j.max_attempts, simulated: j.simulated, last_error: j.last_error } : null; })(),
            })),
          };
        }),
      };
    });
  });
}
