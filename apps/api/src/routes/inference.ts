import { requireRights, inputsOfRequest } from "../media-rights";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PoolClient } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import type { Storage } from "../storage";
import { authorize, authorizeProject, requireSession, type Ctx } from "./projects";
import { stopReport } from "../inference/worker-jobs";
import { housekeepingStatus } from "../inference/housekeeping";
import { cancel, workerStatus, suspendInference, resumeInference, isSuspended, GatewayRefused, progressOf, type Failure, type Kind } from "../inference/gateway";
import { NoRoute, routeAndSubmit } from "../inference/router";

// CM-R11: the HTTP door to the inference gateway. The gateway checks the company; this file checks the person and the project.
// Every route names a project, the caller must be a member who may work on that project (assigned members only on their own),
// and a request id is only ever looked up inside the project in the path, so a request of another project in the same company
// answers "not found", the same as one that does not exist.
const KINDS: readonly Kind[] = ["text", "image", "image_edit", "text_to_video", "image_to_video", "video_extension"];
const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);
const STATUS: Partial<Record<Failure, number>> = { LIVE_INFERENCE_DISABLED: 403, INFERENCE_SUSPENDED: 503, EXTERNAL_TRANSMISSION_REFUSED: 422, UNKNOWN_PROJECT: 404, MODEL_UNKNOWN: 404, IDEMPOTENCY_CONFLICT: 409, BAD_REQUEST: 422 };

export function registerInference(app: FastifyInstance, ctx: Ctx, storage: Storage) {
  const project = async (req: FastifyRequest, c: PoolClient, s: ReturnType<typeof requireSession>, id: string) => {
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    await authorizeProject(req, c, s, ["owner", "director", "editor"], { project: id });
    if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
  };
  const asProblem = (e: unknown): never => {
    if (e instanceof GatewayRefused) throw new Problem(STATUS[e.code] ?? 409, e.code, e.message, "", { simulated: true });
    if (e instanceof NoRoute) throw new Problem(409, "NO_MODEL_AVAILABLE", "No approved model can do this work", "Every candidate was refused; none is used instead.", { considered: e.considered });
    throw e;
  };

  app.post("/v1/projects/:id/inference", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as Record<string, unknown>;
    const key = req.headers["idempotency-key"];
    if (typeof key !== "string") throw new Problem(400, "IDEMPOTENCY_KEY_REQUIRED", "An Idempotency-Key header is required");
    if (!KINDS.includes(b.kind as Kind)) throw new Problem(422, "INVALID", "Say what kind of work this is", `Use one of: ${KINDS.join(", ")}.`);
    if (b.role !== undefined && !["draft", "suggest", "critique"].includes(b.role as string)) throw new Problem(422, "INVALID", "A text request may ask for the role draft, suggest or critique");
    if (b.quality !== undefined && !["preview", "cinematic"].includes(b.quality as string)) throw new Problem(422, "INVALID", "quality is preview or cinematic");
    if (typeof b.territory !== "string" || typeof b.use !== "string") throw new Problem(422, "INVALID", "Say where the result will be used and for what");
    const payload = b.payload && typeof b.payload === "object" && !Array.isArray(b.payload) ? b.payload as Record<string, unknown> : {};
    const inputs = Array.isArray(b.inputs) ? (b.inputs as { kind: "asset_version" | "actor"; id: string }[]).filter((x) => x && (x.kind === "asset_version" || x.kind === "actor") && isUuid(x.id)) : [];
    if (Array.isArray(b.inputs) && inputs.length !== b.inputs.length) throw new Problem(422, "INVALID", "An input must name an asset version or an actor by id");
    await withTenant(ctx.pool, s.tenantId, (c) => project(req, c, s, id));
    // The shot a render is for is named at the top of the request and checked here; a shot id inside the payload proves nothing.
    if (b.shot_id !== undefined && !isUuid(b.shot_id)) throw new Problem(422, "INVALID", "shot_id must be a shot id");
    if (b.shot_id) {
      const ok = await withTenant(ctx.pool, s.tenantId, async (c) => (await c.query("SELECT 1 FROM shots sh JOIN scenes sc ON sc.id=sh.scene_id WHERE sh.id=$1 AND sc.project_id=$2", [b.shot_id, id])).rowCount);
      if (!ok) throw new Problem(404, "NOT_FOUND", "That shot is not in this project");
    }
    try {
      const r = await routeAndSubmit(ctx.pool, { tenantId: s.tenantId, principalId: s.principalId, projectId: id, kind: b.kind as Kind, role: b.role as never, quality: b.quality as never,
        mode: typeof b.mode === "string" ? b.mode : "simulation", territory: b.territory, use: b.use as never, idempotencyKey: key, payload, inputs, shotId: b.shot_id as string | undefined });
      // The binding is part of the ORIGINAL acceptance. A replay never writes one (the router already refused a replay that names a different shot).
      if (b.shot_id && !r.accepted.replayed) await withTenant(ctx.pool, s.tenantId, async (c) => {
        const cur = (await c.query("SELECT id FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no DESC LIMIT 1", [b.shot_id])).rows[0];
        if (cur) await c.query("INSERT INTO inference_shot_bindings(tenant_id, request_id, project_id, shot_id, shot_version_id, bound_by) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING", [s.tenantId, r.accepted.id, id, b.shot_id, cur.id, s.principalId]);
      });
      reply.code(r.accepted.replayed ? 200 : 202);
      return { id: r.accepted.id, status: r.accepted.status, replayed: r.accepted.replayed, estimate_micros: r.accepted.estimateMicros, simulated: true,
        model: { checkpoint_id: r.decision.chosen.checkpointId, family: r.decision.chosen.family, role: r.decision.chosen.role }, considered: r.decision.considered };
    } catch (e) { return asProblem(e); }
  });

  // Whether anything is alive to run the waiting work. Owners and directors only.
  app.get("/v1/inference/workers", async (req) => {
    const s = requireSession(req, ctx);
    await withTenant(ctx.pool, s.tenantId, (c) => authorize(req, c, s, ["owner", "director"]));
    return workerStatus(ctx.pool, s.tenantId);
  });

  // Whether the two housekeeping jobs (close abandoned uploads; escalate unacknowledged stops) are running and succeeding. Owners and directors only.
  app.get("/v1/inference/housekeeping", async (req) => {
    const s = requireSession(req, ctx);
    await withTenant(ctx.pool, s.tenantId, (c) => authorize(req, c, s, ["owner", "director"]));
    return housekeepingStatus(ctx.pool);
  });

  // What is and is not known about a stop on one request. Seven separate facts; "the provider stopped charging" is never among the true ones.
  app.get("/v1/inference/requests/:id/stop-report", async (req) => {
    const s = requireSession(req, ctx);
    await withTenant(ctx.pool, s.tenantId, (c) => authorize(req, c, s, ["owner", "director"]));
    const id = (req.params as { id: string }).id;
    if (!/^[0-9a-f-]{36}$/.test(id)) return asProblem(new GatewayRefused("BAD_REQUEST", "No such request."));
    const r = await stopReport(ctx.pool, s.tenantId, id);
    return r ?? asProblem(new GatewayRefused("BAD_REQUEST", "No such request."));
  });

  // Emergency stop and restart for the whole company. Owners only: it is the one switch that halts every film at once.
  app.get("/v1/inference/suspension", async (req) => {
    const s = requireSession(req, ctx);
    await withTenant(ctx.pool, s.tenantId, (c) => authorize(req, c, s, ["owner", "director"]));
    return { suspended: await isSuspended(ctx.pool, s.tenantId) };
  });
  app.post("/v1/inference/suspension", async (req) => {
    const s = requireSession(req, ctx);
    await withTenant(ctx.pool, s.tenantId, (c) => authorize(req, c, s, ["owner"]));
    const b = (req.body ?? {}) as { suspended?: unknown; reason?: unknown };
    if (typeof b.suspended !== "boolean") throw new Problem(422, "INVALID", "Say whether inference should be suspended (true) or resumed (false).");
    if (b.suspended) {
      if (typeof b.reason !== "string" || !b.reason.trim()) throw new Problem(422, "INVALID", "Give a reason; it is kept with the stop.");
      const r = await suspendInference(ctx.pool, s.tenantId, s.principalId, b.reason.trim());
      return { suspended: true, revoked_worker_grants: r.revokedGrants };
    }
    await resumeInference(ctx.pool, s.tenantId, s.principalId);
    return { suspended: false };
  });

  const found = async (req: FastifyRequest, id: string, rid: string) => {
    const s = requireSession(req, ctx);
    await withTenant(ctx.pool, s.tenantId, (c) => project(req, c, s, id));
    if (!isUuid(rid)) throw new Problem(404, "NOT_FOUND", "Request not found");
    const row = await progressOf(ctx.pool, s.tenantId, rid, id);
    if (!row) throw new Problem(404, "NOT_FOUND", "Request not found");
    return { s, row };
  };

  app.get("/v1/projects/:id/inference/:rid", async (req) => {
    const { id, rid } = req.params as { id: string; rid: string }; const { s, row } = await found(req, id, rid);
    const receipts = await withTenant(ctx.pool, s.tenantId, async (c) => (await c.query("SELECT event, code, created_at FROM inference_receipts WHERE request_id=$1 ORDER BY id", [rid])).rows);
    return { id: rid, status: row.status, progress: row.progress, error_code: row.error_code, error_message: row.error_message, kind: row.kind, estimate_micros: Number(row.estimate_micros),
      simulated: true, label: row.simulated_label, artifact: row.status === "succeeded" ? { mime: row.output_mime, sha256: row.output_sha256, bytes: Number(row.output_bytes), seconds: row.output_seconds === null ? null : Number(row.output_seconds) } : null, receipts };
  });

  app.post("/v1/projects/:id/inference/:rid/cancel", async (req) => {
    const { id, rid } = req.params as { id: string; rid: string }; const { s } = await found(req, id, rid);
    return { id: rid, status: await cancel(ctx.pool, s.tenantId, rid, id) };
  });

  // Delivery: a short-lived link to the stored file, only for a request that succeeded, only inside its own project.
  app.get("/v1/projects/:id/inference/:rid/artifact", async (req) => {
    const { id, rid } = req.params as { id: string; rid: string }; const { s, row } = await found(req, id, rid);
    if (row.status !== "succeeded") throw new Problem(409, "NOT_READY", "There is no result to collect yet", `This request is ${row.status}.`);
    const key = (await withTenant(ctx.pool, s.tenantId, async (c) => { await requireRights(c, await inputsOfRequest(c, rid)); return (await c.query("SELECT output_key FROM inference_requests WHERE id=$1", [rid])).rows[0].output_key; })) as string;   // CM-DEC-RIGHTS-001: judged against what the result was made from
    return { url: await storage.signGet(key), expires_in: 300, mime: row.output_mime, sha256: row.output_sha256, synthetic: true };
  });
}
