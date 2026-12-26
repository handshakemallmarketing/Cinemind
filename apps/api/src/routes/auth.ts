import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { DEFAULT_DAYS, MAX_DAYS, issueCredential } from "../credentials";
import { authorize, requireSession, type Ctx } from "./projects";

const uuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

// Service identities are machines (an importer, a render worker), not people. Only an owner creates, credentials or disables them.
// A service identity is always an editor with no projects until an owner assigns some, so it can neither decide nor issue anything.
export function registerAuth(app: FastifyInstance, ctx: Ctx) {
  app.post("/v1/service-identities", async (req, reply) => {
    const s = requireSession(req, ctx);
    // Answer only after the transaction has committed, so nobody is handed an identity that is not yet saved.
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      const id = randomUUID();
      await c.query("INSERT INTO members(tenant_id, principal_id, role, project_scope, is_service, created_by) VALUES ($1,$2,'editor','assigned',true,$3)", [s.tenantId, id, s.principalId]);
      return { principal_id: id, role: "editor", project_scope: "assigned" };
    });
    return reply.code(201).send(out);
  });

  app.post("/v1/service-identities/:principalId/credentials", async (req, reply) => {
    const s = requireSession(req, ctx); const { principalId } = req.params as { principalId: string };
    const b = (req.body ?? {}) as { label?: unknown; days?: unknown };
    if (!uuid(principalId)) throw new Problem(404, "NOT_FOUND", "Service identity not found");
    const label = typeof b.label === "string" ? b.label.trim() : "";
    if (!label || label.length > 80) throw new Problem(422, "INVALID", "Give the credential a short label", "It tells you later what the credential is for.", { problems: [{ path: "/label", message: "Needs 1 to 80 characters." }] });
    const days = b.days === undefined ? DEFAULT_DAYS : b.days;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > MAX_DAYS)
      throw new Problem(422, "INVALID", `A credential lasts from 1 to ${MAX_DAYS} days`, "", { problems: [{ path: "/days", message: `Whole days, 1 to ${MAX_DAYS}.` }] });
    // The token leaves the server only after the row that makes it work has committed.
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      const m = (await c.query("SELECT status, is_service FROM members WHERE principal_id=$1", [principalId])).rows[0];
      // A person's account is never reachable this way, so an owner cannot mint a sign-in as someone else.
      if (!m || !m.is_service) throw new Problem(404, "NOT_FOUND", "Service identity not found");
      if (m.status !== "active") throw new Problem(409, "STATE_CONFLICT", "This service identity is disabled");
      const k = await issueCredential(c, { tenantId: s.tenantId, principalId, label, days, createdBy: s.principalId });
      return { id: k.id, token: k.token, expires_at: k.expires_at, note: "This is the only time the token is shown." };
    });
    return reply.code(201).header("cache-control", "no-store").send(out);
  });

  app.get("/v1/credentials", async (req) => {
    const s = requireSession(req, ctx);
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      const r = await c.query(
        `SELECT k.id, k.principal_id, k.label, k.created_at, k.expires_at, k.revoked_at, k.last_used_at,
                CASE WHEN k.revoked_at IS NOT NULL THEN 'revoked' WHEN k.expires_at <= now() THEN 'expired' WHEN m.status <> 'active' THEN 'identity disabled' ELSE 'active' END AS state
         FROM auth_credentials k JOIN members m ON m.tenant_id=k.tenant_id AND m.principal_id=k.principal_id ORDER BY k.created_at DESC, k.id`);
      return { credentials: r.rows };
    });
  });

  app.post("/v1/credentials/:id/revoke", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!uuid(id)) throw new Problem(404, "NOT_FOUND", "Credential not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      // Revoking twice is not an error, and it keeps the first time and person.
      const r = await c.query("UPDATE auth_credentials SET revoked_at=COALESCE(revoked_at, now()), revoked_by=COALESCE(revoked_by, $2) WHERE id=$1 RETURNING id, revoked_at", [id, s.principalId]);
      if (!r.rows[0]) throw new Problem(404, "NOT_FOUND", "Credential not found");
      return r.rows[0];
    });
  });

  // Turns off the identity and every credential it has, at once. Its work already done stays on record.
  app.post("/v1/service-identities/:principalId/disable", async (req) => {
    const s = requireSession(req, ctx); const { principalId } = req.params as { principalId: string };
    if (!uuid(principalId)) throw new Problem(404, "NOT_FOUND", "Service identity not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      const u = await c.query("UPDATE members SET status='disabled' WHERE principal_id=$1 AND is_service RETURNING principal_id", [principalId]);
      if (!u.rows[0]) throw new Problem(404, "NOT_FOUND", "Service identity not found");
      const k = await c.query("UPDATE auth_credentials SET revoked_at=now(), revoked_by=$2 WHERE principal_id=$1 AND revoked_at IS NULL", [principalId, s.principalId]);
      return { principal_id: principalId, status: "disabled", credentials_revoked: k.rowCount };
    });
  });
}
