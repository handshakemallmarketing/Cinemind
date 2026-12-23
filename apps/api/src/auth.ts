import type { FastifyRequest } from "fastify";

export type Session = { tenantId: string; principalId: string };

// Tenant and principal come only from the authenticated session, never from the body or other headers.
// The role is read from the members table on every request so a revoked member loses access at once.
// A signed-in person (OIDC) is not built yet. What exists is the service credential: the server checks it before the route runs
// and leaves the answer here. The test resolver is enabled only by an explicit option and never in production.
const resolved = new WeakMap<FastifyRequest, Session>();
export const rememberSession = (req: FastifyRequest, s: Session) => { resolved.set(req, s); };

export function sessionFromRequest(req: FastifyRequest, allowTestSessions: boolean): Session | null {
  const known = resolved.get(req);
  if (known) return known;
  const h = req.headers.authorization ?? "";
  const m = /^Bearer test:([0-9a-f-]{36}):([0-9a-f-]{36})$/.exec(h);
  if (m && allowTestSessions && process.env.NODE_ENV !== "production") return { tenantId: m[1]!, principalId: m[2]! };
  return null;
}
