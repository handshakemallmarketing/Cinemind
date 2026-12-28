import type { FastifyInstance, FastifyRequest } from "fastify";
import { Problem } from "../problem";
import type { Ctx } from "./projects";
import { verifyWorkerCall, recordAttestation, WorkerAuthRefused, type Keys, type Scope } from "../inference/worker-auth";
import { registerWorker, heartbeat } from "../inference/gateway";

// CM-008: the only door a worker outside the private network uses. It exists only when CM_WORKER_API=1 and a signing key is set; otherwise these
// paths are plain "not found". A worker token is not a person's sign-in and none of the people-facing routes accept it, and a person's
// credential is not accepted here. Every refusal is the same 401, whatever was wrong, so a guess learns nothing.
const isSeq = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
export function registerWorkerApi(app: FastifyInstance, ctx: Ctx, keys: Keys | null, o: { requireAttestation?: boolean } = {}) {
  const call = async (req: FastifyRequest, scope: Scope, extra: { requireAttestation?: boolean } = {}) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    try { return await verifyWorkerCall(ctx.pool, keys, req.headers.authorization, { scope, seq: isSeq(b.seq) ? b.seq : 0, ...extra }); }
    catch (e) {
      if (e instanceof WorkerAuthRefused) { req.log.warn({ reason: e.reason, scope }, "worker call refused"); throw new Problem(401, "WORKER_NOT_ACCEPTED", "The worker was not accepted."); }
      throw e;
    }
  };
  app.post("/internal/worker/v1/register", async (req) => {
    const v = await call(req, "register");
    return { identity: await registerWorker(ctx.pool, v.tenantId, v.workerBaseId) };
  });
  app.post("/internal/worker/v1/heartbeat", async (req) => {
    const v = await call(req, "heartbeat", { requireAttestation: o.requireAttestation });
    const identity = String((req.body as Record<string, unknown>).identity ?? "");
    // A worker may pulse only for its own name: a token for one worker cannot keep another one looking alive.
    if (!identity.startsWith(`${v.workerBaseId}#`)) throw new Problem(403, "WORKER_NOT_ACCEPTED", "The worker was not accepted.");
    return { alive: await heartbeat(ctx.pool, v.tenantId, identity) };
  });
  app.post("/internal/worker/v1/attest", async (req) => {
    const v = await call(req, "attest");
    const ok = (req.body as Record<string, unknown>).ok === true;
    await recordAttestation(ctx.pool, v, ok);
    return { recorded: true, ok };
  });
}
