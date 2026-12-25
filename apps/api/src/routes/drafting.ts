import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { exposure, micros } from "../gateway/budget";
import { SimulatedWriter, type DraftScenario } from "../drafting/provider";
import { buildDraftRequest, SENT_FIELDS } from "../drafting/request";
import { cancelDraft, hasScenes, latestScript, runDraft, startDraft } from "../drafting/runner";
import { authorize, authorizeProject, requireSession, type Ctx } from "./projects";

const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const SCENARIOS: DraftScenario[] = ["succeed", "malformed", "too_big", "zero_scenes", "fail_once", "always_fail", "lose_result"];

export function registerDrafting(app: FastifyInstance, ctx: Ctx) {
  const writer = new SimulatedWriter();
  const enabled = async (c: Parameters<typeof hasScenes>[0]) => (await c.query("SELECT screenplay_drafting FROM tenant_features")).rows[0]?.screenplay_drafting === true;

  // Only an owner switches drafting on or off for the company.
  app.post("/v1/features/screenplay-drafting", async (req) => {
    const s = requireSession(req, ctx);
    const on = (req.body as { on?: unknown } | undefined)?.on;
    if (typeof on !== "boolean") throw new Problem(422, "INVALID", "Say whether drafting should be on or off");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      await c.query(
        `INSERT INTO tenant_features(tenant_id, screenplay_drafting, set_by) VALUES (current_setting('app.tenant_id')::uuid, $1, $2)
         ON CONFLICT (tenant_id) DO UPDATE SET screenplay_drafting=excluded.screenplay_drafting, set_by=excluded.set_by, set_at=now()`, [on, s.principalId]);
      return { enabled: on };
    });
  });

  // Everything the Screenplay page needs to show before anyone presses the button.
  app.get("/v1/projects/:id/screenplay/drafting", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      const role = await authorizeProject(req, c, s, ["owner", "director", "editor"], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      const script = await latestScript(c, id);
      let quote: number | null = null, blocked: string | null = null;
      if (!script) blocked = "This film has no script text to draft from.";
      else { try { quote = writer.quote(buildDraftRequest(script.body)); } catch (e) { blocked = e instanceof Problem ? e.title : "This script cannot be drafted."; } }
      const scenes = await hasScenes(c, id);
      if (scenes && !blocked) blocked = "This film already has a screenplay. Drafting only starts a film with no scenes.";
      return {
        enabled: await enabled(c), can_draft: role === "owner" || role === "editor", can_switch: role === "owner",
        provider: writer.id, provider_label: "Simulated writer (not a real AI)", simulated: true, sends: [...SENT_FIELDS],
        script_revision: script?.revision ?? null, quote_micros: quote, ceiling_available_micros: (await exposure(c)).available,
        has_scenes: scenes, blocked_reason: blocked,
      };
    });
  });

  app.post("/v1/projects/:id/screenplay/drafts", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || key.length < 8 || key.length > 100) throw new Problem(422, "INVALID", "An Idempotency-Key of 8 to 100 characters is required");
    const body = (req.body ?? {}) as { script_version_id?: unknown; scenario?: unknown };
    if (body.script_version_id !== undefined && !isUuid(body.script_version_id)) throw new Problem(422, "INVALID", "script_version_id must be an ID");
    // A scenario is a test lever on the stand-in writer. It is ignored unless the server was started for tests.
    const scenario = ctx.allowTestSessions && typeof body.scenario === "string" && SCENARIOS.includes(body.scenario as DraftScenario) ? (body.scenario as DraftScenario) : "succeed";
    const made = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "editor"], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      if (!(await enabled(c))) throw new Problem(403, "DRAFTING_OFF", "Screenplay drafting is switched off for this company", "An owner can switch it on.");
      return startDraft(c, s.tenantId, s.principalId, id, { key, scriptVersionId: body.script_version_id as string | undefined, scenario }, writer);
    });
    if (!made.replay) await runDraft(ctx.pool, s.tenantId, made.id, writer);
    return reply.code(made.replay ? 200 : 201).send(await readDraft(ctx, s.tenantId, made.id));
  });

  app.get("/v1/screenplay/drafts/:id", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Draft not found");
    await withTenant(ctx.pool, s.tenantId, (c) => authorizeProject(req, c, s, ["owner", "director", "editor"], { draft: id }));
    return readDraft(ctx, s.tenantId, id);
  });

  app.post("/v1/screenplay/drafts/:id/cancel", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Draft not found");
    await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "editor"], { draft: id });
      if (!(await c.query("SELECT 1 FROM screenplay_drafts WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Draft not found");
      await cancelDraft(c, id);
    });
    return readDraft(ctx, s.tenantId, id);
  });
}

async function readDraft(ctx: Ctx, tenantId: string, id: string) {
  return withTenant(ctx.pool, tenantId, async (c) => {
    const r = (await c.query(
      `SELECT d.id, d.project_id, d.status, d.provider, d.last_error, d.quote_micros, d.attempts, rv.revision_no AS result_revision_no
       FROM screenplay_drafts d LEFT JOIN screenplay_revisions rv ON rv.tenant_id=d.tenant_id AND rv.id=d.result_revision_id WHERE d.id=$1`, [id])).rows[0];
    if (!r) throw new Problem(404, "NOT_FOUND", "Draft not found");
    return { id: r.id, project_id: r.project_id, status: r.status, provider: r.provider, simulated: true, last_error: r.last_error, attempts: r.attempts,
      quote_micros: r.quote_micros === null ? null : micros(r.quote_micros, "The quote"), result_revision_no: r.result_revision_no };
  });
}
