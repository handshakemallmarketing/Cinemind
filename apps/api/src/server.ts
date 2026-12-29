import { JobRunner } from "./runner";
import { egressIsolation } from "./media";
import { databaseAnswers } from "../../../packages/db/src/pool";
import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { Problem, problemBody } from "./problem";
import { registerProjects, registerProjectLists, registerRegistryRoutes } from "./routes/projects";
import { registerScripts } from "./routes/scripts";
import { registerDependencies } from "./routes/dependencies";
import { registerApprovals } from "./routes/approvals";
import { registerShots } from "./routes/shots";
import { registerAssets } from "./routes/assets";
import { registerRights } from "./routes/rights";
import { registerCast } from "./routes/cast";
import { registerProductionContexts } from "./routes/production-contexts";
import { registerContextApprovals } from "./routes/context-approvals";
import { registerAccess } from "./routes/access";
import { registerContinuity } from "./routes/continuity";
import { registerProduction } from "./routes/production";
import { registerScreenplay } from "./routes/screenplay";
import { registerDrafting } from "./routes/drafting";
import { registerSuggesting } from "./routes/suggesting";
import { registerSecondFactor } from "./routes/second-factor";
import { registerPolicy } from "./routes/policy";
import { registerJobs } from "./routes/jobs";
import { registerTimeline } from "./routes/timeline";
import { registerMediaLibrary } from "./routes/media-library";
import { registerBoard } from "./routes/board";
import { registerRender } from "./routes/render";
import { registerInference } from "./routes/inference";
import { registerAuth } from "./routes/auth";
import { registerRightsConsent } from "./routes/rights-consent";
import { rememberSession } from "./auth";
import { looksLikeCredential, sessionForCredential } from "./credentials";
import type { Storage } from "./storage";
import type { Oidc } from "./oidc";
import { registerPeopleHook } from "./people";
import { registerPeopleAuth } from "./routes/people-auth";
import { registerMembers } from "./routes/members";

// `oidc` switches people's sign-in on; without it the sign-in routes answer that sign-in is not set up. `appOrigin` is the studio's own address.
export type Server = FastifyInstance & { idle(): Promise<void> };
import { accessConfigFrom, type AccessConfig } from "./inference/access-verify";
import { originConfigFrom, type OriginConfig } from "./inference/origin-guard";
import { registerWorkerApi } from "./routes/worker-api";
import { registerWorkerAdmin } from "./routes/worker-admin";
import { Housekeeping, housekeepingStatus, type Options as HousekeepingOptions } from "./inference/housekeeping";
import { keysFrom, type Keys } from "./inference/worker-auth";
export async function buildServer(opts: { pool: Pool; allowTestSessions?: boolean; storage?: Storage; oidc?: Oidc; appOrigin?: string; runInBackground?: boolean; simulatedWriterDelayMs?: number; writerKey?: string; workerKeys?: Keys | null; workerApi?: boolean; access?: AccessConfig | null; requireAccess?: boolean; requireWorkerAttestation?: boolean; origin?: OriginConfig | null; requireOrigin?: boolean; housekeeping?: boolean | HousekeepingOptions }): Promise<Server> {
  if (process.env.NODE_ENV === "production" && opts.allowTestSessions) throw new Error("Test authentication is disabled in production");
  const app = Fastify({ bodyLimit: 12 * 1024 * 1024, genReqId: () => randomUUID() });
  // Drafts and suggestions run behind the reply only when asked (the real server asks); tests otherwise keep the one-call behaviour.
  const runner = opts.runInBackground ? new JobRunner() : null;
  const ctx = { writerKey: opts.writerKey, pool: opts.pool, allowTestSessions: opts.allowTestSessions === true, runner, writerDelayMs: opts.allowTestSessions === true ? (opts.simulatedWriterDelayMs ?? 0) : 0 };
  // The two housekeeping jobs run inside the real server (and in a test that asks), never as a separate service. Closing the server stops them cleanly.
  const hk = (opts.housekeeping ?? (opts.runInBackground && process.env.CM_HOUSEKEEPING !== "0")) ? new Housekeeping(opts.pool, opts.storage, typeof opts.housekeeping === "object" ? opts.housekeeping : {
    intervals: { sweep_uploads: Number(process.env.CM_SWEEP_UPLOADS_SECONDS) || undefined, escalate_cancellations: Number(process.env.CM_ESCALATE_CANCELLATIONS_SECONDS) || undefined }, graceSeconds: Number(process.env.CM_CANCEL_GRACE_SECONDS) || undefined }) : null;
  hk?.start();
  app.addHook("onClose", async () => { await hk?.stop(); await runner?.close(); });
  // A service credential is checked before any route runs. One that does not check out leaves the request unauthenticated.
  app.addHook("onRequest", async (req) => {
    const h = req.headers.authorization ?? "";
    if (!looksLikeCredential(h)) return;
    const s = await sessionForCredential(opts.pool, h);
    if (s) rememberSession(req, s);
  });
  // Three separate questions a host can ask, none needing a sign-in and none carrying company data, worker names or settings.
  //   /v1/health/live     this process is running (restart it if not). Never looks at the database, so a database outage does not restart the API.
  //   /v1/health/ready    this process should receive traffic: database answers, storage answers, and isolation holds where it is required.
  //   /v1/health/capacity whether queued work has a live worker. Informational for an alert; it should not take the API out of service.
  // /v1/health is kept as the readiness answer for hosts already pointed at it.
  let storageSeen = { at: 0, ok: true };
  const storageUp = async () => {
    if (Date.now() - storageSeen.at < 5000) return storageSeen.ok;                 // a short memory, so a probe loop cannot hammer the bucket
    let ok = true; try { await opts.storage?.ready?.(); } catch { ok = false; }
    storageSeen = { at: Date.now(), ok }; return ok;
  };
  const readiness = async () => {
    const db = await databaseAnswers(opts.pool), storage = await storageUp(), iso = await egressIsolation(), need = process.env.CM_REQUIRE_EGRESS_ISOLATION === "1";
    const isolation = need && iso === "none" ? "down" : "up";
    return { ok: db && storage && isolation === "up", checks: { database: db ? "up" : "down", storage: storage ? "up" : "down", media_isolation: isolation }, media_network_isolation: iso, media_isolation_required: need };
  };
  app.get("/v1/health/live", async () => ({ ok: true }));
  const ready = async (_req: unknown, reply: { code: (n: number) => { send: (b: unknown) => unknown } }) => { const r = await readiness(); return reply.code(r.ok ? 200 : 503).send({ ...r, database: r.checks.database }); };
  app.get("/v1/health/ready", ready as never);
  app.get("/v1/health", ready as never);
  app.get("/v1/health/capacity", async (_req, reply) => {
    let verdict = "unknown";
    try { verdict = (await opts.pool.query("SELECT fleet_capacity() AS v")).rows[0].v; } catch { return reply.code(503).send({ status: "unknown" }); }
    // Whether the two housekeeping jobs are keeping up. A verdict only: no company, worker or count. It is informational and never changes the status code.
    const housekeeping = await housekeepingStatus(opts.pool).then((h) => h.verdict).catch(() => "unknown");
    return reply.code(verdict === "stalled" ? 503 : 200).send({ status: verdict, housekeeping });
  });
  registerPeopleHook(app, opts.pool, { appOrigin: opts.appOrigin });
  app.setErrorHandler((err: any, req, reply) => {
    const p = err instanceof Problem ? err
      : err.code === "23505" ? new Problem(409, /revision|version_no/.test(err.constraint ?? "") ? "REVISION_CONFLICT" : "STATE_CONFLICT", "That change collided with another edit")
      // The database refuses a production decision whose evidence changed between the route's checks and the insert (a shot edited, the timeline replaced, a second live approval).
      // That is a lost race, not a fault, so the person is told to look again.
      : err.code === "P0001" && /^DECISION_(CHAIN_BROKEN|SUBJECT_INVALID|DUPLICATE):/.test(String(err.message)) ? new Problem(409, "STATE_CONFLICT", "The film changed while it was being decided", "Check the shots and the edit, then decide again.")
      : err.code === "22P02" ? new Problem(404, "NOT_FOUND", "Not found")
      : err.code === "22021" ? new Problem(422, "INVALID", "Text contains a character that cannot be stored")
      : err.statusCode && err.statusCode < 500 ? new Problem(err.statusCode, "INVALID", err.message)
      : new Problem(500, "INTERNAL", "Something went wrong");
    if (p.status === 500) { req.log.error(err); }
    reply.code(p.status).type("application/problem+json").send(problemBody(p, req.id));
  });
  registerPeopleAuth(app, { ...ctx, oidc: opts.oidc });
  registerMembers(app, ctx);
  registerProjects(app, ctx);
  registerProjectLists(app, ctx);
  registerRegistryRoutes(app, ctx);
  registerScripts(app, ctx);
  registerShots(app, ctx);
  registerDependencies(app, ctx);
  registerApprovals(app, ctx);
  registerRights(app, ctx);
  registerRightsConsent(app, ctx);
  registerCast(app, ctx);
  registerProductionContexts(app, ctx);
  registerContextApprovals(app, ctx);
  registerAccess(app, ctx);
  registerAuth(app, ctx);
  registerContinuity(app, ctx);
  registerProduction(app, ctx, opts.storage);
  registerScreenplay(app, ctx);
  registerDrafting(app, ctx);
  registerSuggesting(app, ctx);
  registerSecondFactor(app, ctx);
  registerPolicy(app, ctx);
  registerJobs(app, ctx);
  registerTimeline(app, ctx);
  registerMediaLibrary(app, ctx);
  registerBoard(app, ctx);
  if (opts.storage) registerAssets(app, ctx, opts.storage);
  if (opts.storage) registerRender(app, ctx, opts.storage);
  if (opts.storage) registerInference(app, ctx, opts.storage);
  // The worker door is off unless asked for twice (the switch and a key): a deployment that has neither has no such paths at all.
  const adminKeys = (opts.workerApi ?? process.env.CM_WORKER_API === "1") ? (opts.workerKeys ?? keysFrom(process.env.CM_WORKER_SIGNING_KEYS)) : null;
  if (adminKeys) registerWorkerAdmin(app, ctx, adminKeys);                       // the owner's side of a quarantine exists only where the worker door does
  if ((opts.workerApi ?? process.env.CM_WORKER_API === "1") && (opts.workerKeys ?? keysFrom(process.env.CM_WORKER_SIGNING_KEYS))) registerWorkerApi(app, ctx, opts.workerKeys ?? keysFrom(process.env.CM_WORKER_SIGNING_KEYS), { requireAttestation: opts.requireWorkerAttestation ?? process.env.CM_REQUIRE_WORKER_ATTESTATION === "1", storage: opts.storage, access: opts.access !== undefined ? opts.access : accessConfigFrom({ issuer: process.env.CM_ACCESS_ISSUER, aud: process.env.CM_ACCESS_AUD, jwks: process.env.CM_ACCESS_JWKS, clients: process.env.CM_ACCESS_CLIENTS }), requireAccess: opts.requireAccess ?? process.env.CM_REQUIRE_ACCESS === "1", origin: opts.origin !== undefined ? opts.origin : originConfigFrom(process.env.CM_ORIGIN_SECRETS), requireOrigin: opts.requireOrigin ?? process.env.CM_REQUIRE_ORIGIN_SECRET === "1" });
  await app.ready();
  // `idle` lets a test wait until every background run has finished.
  const withIdle: Server = Object.assign(app, { idle: (): Promise<void> => runner?.idle() ?? Promise.resolve() });
  return withIdle;
}
