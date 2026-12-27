import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { exposure, micros } from "../gateway/budget";
import { SimulatedShotWriter, type SuggestScenario } from "../suggesting/provider";
import { buildSuggestRequest, SUGGEST_SENT_FIELDS } from "../suggesting/request";
import { cancelSuggestion, runSuggestion, scenesWithoutShots, startSuggestion, sweepStaleSuggestions } from "../suggesting/runner";
import { activeJob } from "./drafting";
import { LiveShotWriter, liveGate, liveInfo, refuseIfClosed } from "../live-writer";
import { authorize, authorizeProject, requireSession, type Ctx } from "./projects";

const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const SCENARIOS: SuggestScenario[] = ["succeed", "malformed", "too_big", "zero_shots", "fail_once", "always_fail", "lose_result"];

export function registerSuggesting(app: FastifyInstance, ctx: Ctx) {
  const writer = new SimulatedShotWriter(new Map(), ctx.writerDelayMs ?? 0);
  const live = new LiveShotWriter();
  const enabled = async (c: Parameters<typeof scenesWithoutShots>[0]) => (await c.query("SELECT shot_suggestions FROM tenant_features")).rows[0]?.shot_suggestions === true;

  // Only an owner switches shot suggestions on or off for the company.
  app.post("/v1/features/shot-suggestions", async (req) => {
    const s = requireSession(req, ctx);
    const on = (req.body as { on?: unknown } | undefined)?.on;
    if (typeof on !== "boolean") throw new Problem(422, "INVALID", "Say whether shot suggestions should be on or off");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      await c.query(
        `INSERT INTO tenant_features(tenant_id, shot_suggestions, set_by) VALUES (current_setting('app.tenant_id')::uuid, $1, $2)
         ON CONFLICT (tenant_id) DO UPDATE SET shot_suggestions=excluded.shot_suggestions, set_by=excluded.set_by, set_at=now()`, [on, s.principalId]);
      return { enabled: on };
    });
  });

  // Everything the Shots page needs to show before anyone presses the button.
  app.get("/v1/projects/:id/shots/suggesting", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      const role = await authorizeProject(req, c, s, ["owner", "director", "editor"], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      await sweepStaleSuggestions(c); // so the ceiling shown does not include spend held by a suggestion that was cut off
      const scenes = await scenesWithoutShots(c, id);
      let quote: number | null = null, blocked: string | null = null;
      if (scenes.length === 0) blocked = "Every scene already has shots, or this film has no screenplay scenes yet.";
      else { try { quote = writer.quote(buildSuggestRequest(scenes)); } catch (e) { blocked = e instanceof Problem ? e.title : "These scenes cannot be suggested for."; } }
      return {
        enabled: await enabled(c), can_suggest: true, can_switch: role === "owner",
        provider: writer.id, provider_label: "Simulated writer (not a real AI)", simulated: true, sends: [...SUGGEST_SENT_FIELDS],
        scene_count: scenes.length, quote_micros: quote, ceiling_available_micros: (await exposure(c)).available, blocked_reason: blocked,
        active: await activeJob(c, "shot_suggestions", id), live_writer: await liveInfo(c, ctx, role, id),
      };
    });
  });

  app.post("/v1/projects/:id/shots/suggestions", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string" || key.length < 8 || key.length > 100) throw new Problem(422, "INVALID", "An Idempotency-Key of 8 to 100 characters is required");
    const body = (req.body ?? {}) as { scenario?: unknown; writer?: unknown };
    const wantsLive = body.writer === "live";
    // A scenario is a test lever on the stand-in writer. It is ignored unless the server was started for tests.
    const scenario = ctx.allowTestSessions && typeof body.scenario === "string" && SCENARIOS.includes(body.scenario as SuggestScenario) ? (body.scenario as SuggestScenario) : "succeed";
    const made = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      if (!(await enabled(c))) throw new Problem(403, "SUGGESTING_OFF", "Shot suggestions are switched off for this company", "An owner can switch them on.");
      if (wantsLive) await refuseIfClosed(c, ctx, id);
      return startSuggestion(c, s.tenantId, s.principalId, id, { key, scenario }, wantsLive ? live : writer);
    });
    const chosen = wantsLive ? live : writer, gate = wantsLive ? (c: Parameters<typeof liveGate>[0]) => liveGate(c, !!ctx.writerKey, id) : undefined;
    if (!made.replay) { if (ctx.runner) ctx.runner.submit(() => runSuggestion(ctx.pool, s.tenantId, made.id, chosen, gate)); else await runSuggestion(ctx.pool, s.tenantId, made.id, chosen, gate); }
    return reply.code(made.replay ? 200 : ctx.runner ? 202 : 201).send(await readSuggestion(ctx, s.tenantId, made.id));
  });

  app.get("/v1/shots/suggestions/:id", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Suggestion not found");
    await withTenant(ctx.pool, s.tenantId, (c) => authorizeProject(req, c, s, ["owner", "director", "editor"], { suggestion: id }));
    return readSuggestion(ctx, s.tenantId, id);
  });

  app.post("/v1/shots/suggestions/:id/cancel", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Suggestion not found");
    await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { suggestion: id });
      if (!(await c.query("SELECT 1 FROM shot_suggestions WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Suggestion not found");
      await cancelSuggestion(c, id);
    });
    return readSuggestion(ctx, s.tenantId, id);
  });
}

async function readSuggestion(ctx: Ctx, tenantId: string, id: string) {
  return withTenant(ctx.pool, tenantId, async (c) => {
    const r = (await c.query(
      `SELECT d.id, d.project_id, d.status, d.provider, d.last_error, d.quote_micros, d.attempts, d.outcome_unknown,
              (SELECT count(*) FROM suggested_shots ss WHERE ss.suggestion_id=d.id)::int AS shots_added
         FROM shot_suggestions d WHERE d.id=$1`, [id])).rows[0];
    if (!r) throw new Problem(404, "NOT_FOUND", "Suggestion not found");
    return { id: r.id, project_id: r.project_id, status: r.status, provider: r.provider, simulated: r.provider !== "live_writer", last_error: r.last_error, attempts: r.attempts, outcome_unknown: r.outcome_unknown,
      quote_micros: r.quote_micros === null ? null : micros(r.quote_micros, "The quote"), shots_added: r.shots_added };
  });
}
