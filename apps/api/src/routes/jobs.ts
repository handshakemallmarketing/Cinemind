import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { decisionTime } from "../rights";
import { simulatedRunBlockers } from "../context-readiness";
import { guide, POLICY_VERSION } from "../policy";
import { specStatus } from "../shot-spec";
import { exposure, micros, reserve } from "../gateway/budget";
import { SCENARIOS, SIMULATED_LABEL, dispatchKeyOf, simulated, type Scenario } from "../gateway/provider";
import { cancel, reconcile } from "../gateway/jobs";
import { authorize, authorizeProject, requireSession, type Ctx } from "./projects";

const ALL = ["owner", "director", "editor"] as const;
const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

// What a person sees. Every job says plainly that it is simulated.
async function view(c: import("pg").PoolClient, id: string) {
  const j = (await c.query("SELECT id, project_id, shot_id, take_id, spec_id, context_id, provider, simulated, scenario, quote_micros::text AS quote_micros, status, attempts, max_attempts, next_attempt_at, lease_expires_at, last_error, created_at, finished_at FROM gen_jobs WHERE id=$1", [id])).rows[0];
  if (!j) return null;
  const events = (await c.query("SELECT kind, fence::text AS fence, detail, created_at FROM job_events WHERE job_id=$1 ORDER BY seq", [id])).rows;
  const output = (await c.query("SELECT output_hash, descriptor, created_at FROM job_outputs WHERE job_id=$1", [id])).rows[0] ?? null;
  const spend = (await c.query("SELECT kind, amount_micros::text AS amount_micros FROM spend_entries WHERE job_id=$1 ORDER BY created_at, kind", [id])).rows;
  return { ...j, quote_micros: j.quote_micros === null ? null : micros(j.quote_micros, "Quote"), label: SIMULATED_LABEL, events, output, spend };
}

export function registerJobs(app: FastifyInstance, ctx: Ctx) {
  // What is switched on. Only the simulated provider exists; nothing live can be enabled from here.
  app.get("/v1/gateway/providers", async (req) => {
    requireSession(req, ctx);
    return { providers: [{ ...simulated.capabilities(), enabled: true }], live_providers_enabled: 0, note: "Every live provider is disabled. Simulated results are labelled and never count as real generation." };
  });

  app.get("/v1/budget", async (req) => {
    const s = requireSession(req, ctx);
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, [...ALL]);
      const e = await exposure(c);
      return { unit: "micro-units", ceiling_micros: e.ceiling, committed_micros: e.committed, reserved_micros: e.reserved, available_micros: e.available, note: "The ceiling starts at zero and can only be raised outside this application." };
    });
  });

  app.post("/v1/takes/:id/jobs", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { idempotency_key?: unknown; scenario?: unknown; sim_cost_micros?: unknown; unknown_cost?: unknown };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Take not found");
    if (typeof b.idempotency_key !== "string" || b.idempotency_key.length < 8 || b.idempotency_key.length > 100) throw new Problem(422, "INVALID", "idempotency_key is required (8 to 100 characters)");
    const scenario = (b.scenario ?? "succeed") as Scenario;
    if (!SCENARIOS.includes(scenario)) throw new Problem(422, "INVALID", `scenario must be one of ${SCENARIOS.join(", ")}`);
    if (b.sim_cost_micros !== undefined && (typeof b.sim_cost_micros !== "number" || !Number.isSafeInteger(b.sim_cost_micros) || b.sim_cost_micros < 0)) throw new Problem(422, "INVALID", "sim_cost_micros must be a whole, non-negative number");
    if (b.unknown_cost !== undefined && typeof b.unknown_cost !== "boolean") throw new Problem(422, "INVALID", "unknown_cost must be true or false");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director"], { take: id });
      // One lock for the tenant's spending, so two requests cannot both fit under the same ceiling.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`spend:${s.tenantId}`]);
      const take = (await c.query("SELECT id, project_id, shot_id, spec_id FROM takes WHERE id=$1", [id])).rows[0];
      if (!take) throw new Problem(404, "NOT_FOUND", "Take not found");
      const again = (await c.query("SELECT id, take_id FROM gen_jobs WHERE idempotency_key=$1", [b.idempotency_key])).rows[0];
      if (again) {
        if (again.take_id !== id) throw new Problem(409, "IDEMPOTENCY_KEY_REUSED", "That idempotency key was used for a different take");
        return { replayed: true, job: await view(c, again.id) };
      }
      const spec = (await c.query("SELECT id, project_id, shot_id, context_id, revision, spec_hash, source_element_version_ids, spec FROM shot_specs WHERE id=$1", [take.spec_id])).rows[0];
      const dispatchKey = dispatchKeyOf(id, spec.spec_hash);
      const dup = (await c.query("SELECT id FROM gen_jobs WHERE dispatch_key=$1", [dispatchKey])).rows[0];
      if (dup) throw new Problem(409, "JOB_EXISTS", "This take already has a job", "A take is generated once. Plan a new take for another attempt.", { job_id: dup.id });
      const st = await specStatus(c, spec);
      if (!st.current) throw new Problem(409, "SPEC_STALE", "That specification is out of date", "Compile a new specification and plan a new take.", { reasons: st.reasons });
      const now = await decisionTime(c);
      const blockers = await simulatedRunBlockers(c, spec.context_id, now);
      if (blockers.length) throw new Problem(409, "NOT_READY", "This shot is not ready for a simulated run", "Fix the items listed, then try again.", { blockers: blockers.map(guide), policy_version: POLICY_VERSION });
      const fit = simulated.validate({ durationFrames: Number(spec.spec.duration.frames) });
      if (!fit.ok) throw new Problem(422, "INVALID", fit.problems.join("; "));
      const quote = simulated.quote({ simCostMicros: b.sim_cost_micros as number | undefined, unknownCost: b.unknown_cost === true });
      const job = (await c.query(
        `INSERT INTO gen_jobs(tenant_id, project_id, shot_id, take_id, spec_id, context_id, provider, scenario, quote_micros, idempotency_key, dispatch_key, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,'simulated',$7,$8,$9,$10,$11) RETURNING id`,
        [s.tenantId, take.project_id, take.shot_id, id, take.spec_id, spec.context_id, scenario, quote, b.idempotency_key, dispatchKey, s.principalId])).rows[0];
      await reserve(c, job.id, quote);
      await c.query("INSERT INTO job_events(tenant_id, job_id, kind, detail) VALUES ($1,$2,'created',$3)", [s.tenantId, job.id, JSON.stringify({ scenario, quote_micros: quote, simulated: true })]);
      return { replayed: false, job: await view(c, job.id) };
    });
    return reply.code(out.replayed ? 200 : 201).send(out);
  });

  app.get("/v1/jobs/:id", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Job not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { job: id });
      const v = await view(c, id);
      if (!v) throw new Problem(404, "NOT_FOUND", "Job not found");
      return v;
    });
  });

  app.get("/v1/shots/:id/jobs", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Shot not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { shot: id });
      if (!(await c.query("SELECT 1 FROM shots WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Shot not found");
      const ids = (await c.query("SELECT id FROM gen_jobs WHERE shot_id=$1 ORDER BY created_at", [id])).rows;
      const out = [];
      for (const r of ids) out.push(await view(c, r.id));
      return out;
    });
  });

  app.post("/v1/jobs/:id/cancel", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Job not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director"], { job: id });
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`spend:${s.tenantId}`]);
      await cancel(c, id, await decisionTime(c));
      return view(c, id);
    });
  });

  app.post("/v1/jobs/:id/reconcile", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Job not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director"], { job: id });
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`spend:${s.tenantId}`]);
      const r = await reconcile(c, id, await decisionTime(c));
      return { ...r, job: await view(c, id) };
    });
  });
}
