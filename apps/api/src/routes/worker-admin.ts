import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { authorize, requireSession, type Ctx } from "./projects";
import { asQuarantineRefusal, listQuarantined, refusedReceipt, releaseQuarantine, QuarantineRefused } from "../inference/quarantine";
import { issueReplacementToken, SCOPES, type Keys, type Scope } from "../inference/worker-auth";

// CM-009A: the owner's side of a worker's quarantine. Owners only (the same person who can stop the whole company), and the database checks it again.
// A worker never reaches these paths: they take a person's session, not a worker token.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function registerWorkerAdmin(app: FastifyInstance, ctx: Ctx, keys: Keys) {
  const refuse = (e: unknown): never => { if (e instanceof QuarantineRefused) throw new Problem(e.status, e.code, e.message); const r = asQuarantineRefusal(e); if (r) throw new Problem(r.status, r.code, r.message); throw e; };
  const owner = async (req: Parameters<typeof requireSession>[0], worker?: string) => {
    const s = requireSession(req, ctx);
    try { await withTenant(ctx.pool, s.tenantId, (c) => authorize(req, c, s, ["owner"])); }
    catch (e) { if (worker) await refusedReceipt(ctx.pool, s.tenantId, worker, s.principalId, "NOT_AN_OWNER"); throw e; }       // a refused attempt is recorded, naming who tried
    return s;
  };

  app.get("/v1/inference/workers/quarantined", async (req) => {
    const s = await owner(req);
    return { workers: (await listQuarantined(ctx.pool, s.tenantId)).map((q) => ({ worker: q.worker, case: q.case, since: q.since, unsettled_requests: q.unsettled })) };
  });

  app.post("/v1/inference/workers/:worker/quarantine-release", async (req) => {
    const { worker } = req.params as { worker: string };
    const s = await owner(req, worker);
    const b = (req.body ?? {}) as { case?: unknown; reason?: unknown; machine_replaced?: unknown };
    if (typeof b.case !== "string" || !b.case || typeof b.reason !== "string") throw new Problem(422, "INVALID", "Name the quarantine you looked at (case), say why you are releasing it (reason), and confirm the old machine was replaced (machine_replaced: true).");
    try { const r = await releaseQuarantine(ctx.pool, s.tenantId, s.principalId, worker, b.case, b.reason, b.machine_replaced === true); return { released: true, release_id: r.releaseId, next: "A new credential must be issued for this release; the old ones no longer work." }; }
    catch (e) { return refuse(e); }
  });

  // The new credential is shown once, in this answer, and only one can ever be issued for a release.
  app.post("/v1/inference/workers/quarantine-release/:release/credential", async (req) => {
    const { release } = req.params as { release: string };
    const s = await owner(req);
    if (!UUID.test(release)) throw new Problem(404, "NO_SUCH_RELEASE", "No such release.");
    const b = (req.body ?? {}) as { scopes?: unknown; ttl_seconds?: unknown };
    const scopes = Array.isArray(b.scopes) && b.scopes.every((x) => typeof x === "string" && (SCOPES as readonly string[]).includes(x)) && b.scopes.length ? (b.scopes as Scope[]) : null;
    if (!scopes) throw new Problem(422, "INVALID", "Say which of these the worker may do.", `Allowed: ${SCOPES.join(", ")}`);
    const ttl = typeof b.ttl_seconds === "number" ? b.ttl_seconds : 900;
    try {
      const t = await issueReplacementToken(ctx.pool, keys, { tenantId: s.tenantId, releaseId: release, scopes, ttlSeconds: ttl, issuedBy: s.principalId });
      return { worker: t.workerBaseId, credential: t.token, expires_at: t.expiresAt, shown_once: true };
    } catch (e) {
      if ((e as Error).message === "NO_SUCH_RELEASE") throw new Problem(404, "NO_SUCH_RELEASE", "No such release.");
      if (/lives between|needs at least/.test((e as Error).message)) throw new Problem(422, "INVALID", (e as Error).message);
      return refuse(e);
    }
  });
}
