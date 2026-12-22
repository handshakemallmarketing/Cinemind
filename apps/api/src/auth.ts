import type { FastifyRequest } from "fastify";

export type Session = { tenantId: string; principalId: string };

// Tenant and principal come only from the authenticated session, never from the body or other headers.
// The role is read from the members table on every request so a revoked member loses access at once.
// Real sign-in (OIDC) is outside M1; the test resolver is enabled only by an explicit option.
export function sessionFromRequest(req: FastifyRequest, allowTestSessions: boolean): Session | null {
  const h = req.headers.authorization ?? "";
  const m = /^Bearer test:([0-9a-f-]{36}):([0-9a-f-]{36})$/.exec(h);
  if (m && allowTestSessions && process.env.NODE_ENV !== "production") return { tenantId: m[1]!, principalId: m[2]! };
  return null;
}
