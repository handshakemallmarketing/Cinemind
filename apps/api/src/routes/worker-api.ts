import type { FastifyInstance, FastifyRequest } from "fastify";
import { Problem } from "../problem";
import type { Ctx } from "./projects";
import type { Storage } from "../storage";
import { verifyWorkerCall, recordAttestation, WorkerAuthRefused, type Keys, type Scope } from "../inference/worker-auth";
import { heartbeat } from "../inference/gateway";
import { verifyAccessAssertion, AccessRefused, type AccessConfig } from "../inference/access-verify";
import { verifyOrigin, OriginRefused, ORIGIN_HEADER, type OriginConfig } from "../inference/origin-guard";
import * as jobs from "../inference/worker-jobs";

// CM-008/CM-009: the only door a worker outside the private network uses. It exists only when CM_WORKER_API=1 and a signing key is set; otherwise these
// paths are plain "not found". A worker token is not a person's sign-in and none of the people-facing routes accept it, and a person's credential is
// not accepted here. Every refusal of who the caller is is the same 401, whatever was wrong, so a guess learns nothing.
// Order of checks: (1) when required, a valid Cloudflare Access assertion (network identity), (2) a worker token with the right scope and a fresh
// call number (application identity), (3) the database's own rules for the thing asked. Passing one never stands in for the next.
// The company never comes from the request. It comes from the token, which the database holds.
const isSeq = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 1;
const NO = () => new Problem(401, "WORKER_NOT_ACCEPTED", "The worker was not accepted.");

export function registerWorkerApi(app: FastifyInstance, ctx: Ctx, keys: Keys | null, o: { requireAttestation?: boolean; storage?: Storage; access?: AccessConfig | null; requireAccess?: boolean; origin?: OriginConfig | null; requireOrigin?: boolean } = {}) {
  const call = async (req: FastifyRequest, scope: Scope, extra: { requireAttestation?: boolean } = {}) => {
    if (o.requireOrigin) {
      try { verifyOrigin(o.origin ?? null, req.headers[ORIGIN_HEADER]); }
      catch (e) { if (e instanceof OriginRefused) { req.log.warn({ reason: e.reason }, "worker call that did not come through the front door"); throw NO(); } throw e; }
    }
    if (o.requireAccess) {
      try { if (!o.access) throw new AccessRefused("MISSING"); verifyAccessAssertion(o.access, req.headers["cf-access-jwt-assertion"]); }
      catch (e) { if (e instanceof AccessRefused) { req.log.warn({ reason: e.reason }, "worker call without valid Access assertion"); throw NO(); } throw e; }
    }
    const b = (req.body ?? {}) as Record<string, unknown>;
    try { return await verifyWorkerCall(ctx.pool, keys, req.headers.authorization, { scope, seq: isSeq(b.seq) ? b.seq : 0, ...extra }); }
    catch (e) {
      if (e instanceof WorkerAuthRefused) { req.log.warn({ reason: e.reason, scope }, "worker call refused"); throw NO(); }
      throw e;
    }
  };
  const run = async <T>(f: () => Promise<T>): Promise<T> => {
    try { return await f(); }
    catch (e) { if (e instanceof jobs.JobRefused) throw new Problem(e.status, e.code, e.message); throw e; }
  };
  const body = (req: FastifyRequest) => (req.body ?? {}) as Record<string, unknown>;
  const need = () => { if (!o.storage) throw new Problem(503, "STORAGE_NOT_CONFIGURED", "No storage is configured."); return o.storage; };
  const base = "/internal/worker/v1";

  app.post(`${base}/register`, async (req) => { const v = await call(req, "register"); return run(() => jobs.registerHttp(ctx.pool, v)); });
  app.post(`${base}/rollover`, async (req) => { const v = await call(req, "register"); return run(() => jobs.rolloverHttp(ctx.pool, v, body(req).identity)); });
  app.post(`${base}/capabilities`, async (req) => { const v = await call(req, "register"); return run(() => jobs.declareCapabilities(ctx.pool, v, body(req).identity, body(req))); });
  app.post(`${base}/heartbeat`, async (req) => {
    const v = await call(req, "heartbeat", { requireAttestation: o.requireAttestation });
    const identity = String(body(req).identity ?? "");
    // A worker may pulse only for its own name: a token for one worker cannot keep another one looking alive.
    if (!identity.startsWith(`${v.workerBaseId}#`)) throw new Problem(403, "WORKER_NOT_ACCEPTED", "The worker was not accepted.");
    return { alive: await heartbeat(ctx.pool, v.tenantId, identity) };
  });
  app.post(`${base}/attest`, async (req) => { const v = await call(req, "attest"); const ok = body(req).ok === true; await recordAttestation(ctx.pool, v, ok); return { recorded: true, ok }; });
  app.post(`${base}/deregister`, async (req) => { const v = await call(req, "register"); return run(() => jobs.deregisterHttp(ctx.pool, v, body(req).identity)); });

  app.post(`${base}/claim`, async (req) => { const v = await call(req, "claim", { requireAttestation: o.requireAttestation }); return run(() => jobs.claimHttp(ctx.pool, v, body(req).identity, body(req))); });
  app.post(`${base}/renew`, async (req) => { const v = await call(req, "claim"); return run(() => jobs.renewHttp(ctx.pool, v, body(req).identity, body(req))); });
  app.post(`${base}/cancel-ack`, async (req) => { const v = await call(req, "claim"); return run(() => jobs.ackCancelHttp(ctx.pool, v, body(req).identity, body(req))); });

  app.post(`${base}/termination`, async (req) => { const v = await call(req, "claim"); return run(() => jobs.reportTermination(ctx.pool, v, body(req).identity, body(req))); });
  app.post(`${base}/uploads`, async (req) => { const v = await call(req, "settle"); return run(() => jobs.authorizeUpload(ctx.pool, need(), v, body(req).identity, body(req))); });
  app.post(`${base}/artifacts`, async (req) => { const v = await call(req, "settle"); return run(() => jobs.registerArtifact(ctx.pool, need(), v, body(req).identity, body(req))); });
  app.post(`${base}/settle`, async (req) => { const v = await call(req, "settle"); return run(() => jobs.settleSuccess(ctx.pool, v, body(req).identity, body(req))); });
  app.post(`${base}/fail`, async (req) => { const v = await call(req, "settle"); return run(() => jobs.settleFailure(ctx.pool, v, body(req).identity, body(req))); });
}
