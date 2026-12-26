import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { personOf } from "../people";
import { authorize, requireSession, type Ctx } from "./projects";

// Whether owners and directors of this company must sign in with a second step. Required unless an owner switches it off.
export function registerSecondFactor(app: FastifyInstance, ctx: Ctx) {
  const current = async (c: Parameters<typeof authorize>[1]) => (await c.query("SELECT require_second_factor FROM tenant_features")).rows[0]?.require_second_factor !== false;

  app.get("/v1/security/second-factor", async (req) => {
    const s = requireSession(req, ctx);
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      return { required: await current(c), can_change: true, session_has_second_factor: personOf(req)?.mfa === true };
    });
  });

  app.post("/v1/security/second-factor", async (req) => {
    const s = requireSession(req, ctx);
    const required = (req.body as { required?: unknown } | undefined)?.required;
    if (typeof required !== "boolean") throw new Problem(422, "INVALID", "Say whether a second step is required or not");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
        await authorize(req, c, s, ["owner"]);
        // Switching it on while signed in without a second step would lock this very person out of their own company.
        if (required && personOf(req)?.mfa !== true) throw new Problem(409, "SECOND_FACTOR_REQUIRED", "Sign in with a second step before switching this on",
          "Switching it on while you are signed in without one would lock you out of this company. Sign in again, complete the second step, then switch it on.");
        await c.query(
          `INSERT INTO tenant_features(tenant_id, require_second_factor, set_by) VALUES (current_setting('app.tenant_id')::uuid, $1, $2)
           ON CONFLICT (tenant_id) DO UPDATE SET require_second_factor=excluded.require_second_factor, set_by=excluded.set_by, set_at=now()`, [required, s.principalId]);
        return { required };
      });
  });
}
