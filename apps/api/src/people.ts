import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Pool } from "pg";
import { withTenant } from "../../../packages/db/src/withTenant";
import { rememberSession } from "./auth";
import { Problem } from "./problem";
import { sha256hex } from "./oidc";

// A signed-in person. The cookie holds <session id>.<secret>; only a hash of the secret is stored, so a copy of the database
// cannot be turned into a signed-in browser. A cookie is only used when the request carries no Authorization header, so a
// service credential or test sign-in is never mixed with a browser's cookie.
export const COOKIE = "cm_session";
export const SESSION_DAYS = 7, IDLE_HOURS = 12;
const TOUCH_EVERY_MS = 5 * 60 * 1000;
export type Person = { sessionId: string; principalId: string; mfa: boolean; activeTenantId: string | null };
const people = new WeakMap<FastifyRequest, Person>();
export const personOf = (req: FastifyRequest) => people.get(req) ?? null;
export const requirePerson = (req: FastifyRequest): Person => {
  const p = personOf(req);
  if (!p) throw new Problem(401, "UNAUTHENTICATED", "Sign in first");
  return p;
};

// Owners and directors need a second step unless their company has switched that off. A company that never chose is treated as requiring it.
export const needsSecondFactor = (role: string, companyRequires = true) => companyRequires && (role === "owner" || role === "director");
export const secondFactorProblem = () => new Problem(403, "SECOND_FACTOR_REQUIRED", "This workspace needs a second sign-in step",
  "Owners and directors must sign in with a security key, an authenticator code or another second step. Sign in again and complete it.");

export function readCookie(header: string | undefined, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}
export const setCookie = (value: string, maxAgeSeconds: number) =>
  `${COOKIE}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;

export async function createPersonSession(pool: Pool, a: { principalId: string; mfa: boolean; amr: string[]; activeTenantId: string | null }) {
  const id = randomUUID(), secret = randomBytes(32).toString("base64url");
  await pool.query(
    `INSERT INTO person_sessions(id, principal_id, secret_hash, mfa, amr, active_tenant_id, expires_at)
     VALUES ($1,$2,$3,$4,$5,$6, clock_timestamp() + make_interval(days => $7))`,
    [id, a.principalId, sha256hex(secret), a.mfa, a.amr, a.activeTenantId, SESSION_DAYS]);
  return { id, cookie: setCookie(`${id}.${secret}`, SESSION_DAYS * 86400) };
}

async function personFromCookie(pool: Pool, raw: string): Promise<Person | null> {
  const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/.exec(raw);
  if (!m) return null;
  const r = (await pool.query(
    `SELECT principal_id, secret_hash, mfa, active_tenant_id, expires_at, last_seen_at, revoked_at, clock_timestamp() AS db_now
     FROM person_sessions WHERE id=$1`, [m[1]])).rows[0];
  // Compare against a hash even when no row matched, so a wrong id costs the same as a wrong secret.
  const same = timingSafeEqual(Buffer.from(r?.secret_hash ?? "0".repeat(64), "hex"), Buffer.from(sha256hex(m[2]!), "hex"));
  if (!r || !same || r.revoked_at) return null;
  const now = new Date(r.db_now).getTime();
  if (new Date(r.expires_at).getTime() <= now || now - new Date(r.last_seen_at).getTime() > IDLE_HOURS * 3_600_000) return null;
  if (now - new Date(r.last_seen_at).getTime() > TOUCH_EVERY_MS) await pool.query("UPDATE person_sessions SET last_seen_at=clock_timestamp() WHERE id=$1", [m[1]]);
  return { sessionId: m[1]!, principalId: r.principal_id, mfa: r.mfa, activeTenantId: r.active_tenant_id };
}

// These answer a signed-in person even before they have picked a company, or while a second step is still owed,
// because they are how a person fixes that.
const PERSON_ONLY = /^\/v1\/(auth\/|me(\?|$)|companies(\?|$)|invitations\/accept(\?|$))/;

export function registerPeopleHook(app: FastifyInstance, pool: Pool, opts: { appOrigin?: string }) {
  app.addHook("onRequest", async (req) => {
    if (req.headers.authorization) return;
    const raw = readCookie(req.headers.cookie, COOKIE);
    if (!raw) return;
    const unsafe = !["GET", "HEAD", "OPTIONS"].includes(req.method);
    // A browser attaches its cookie to requests that another website starts. A page on another site cannot add this header
    // without our permission, and the origin, when the browser sends one, must be ours.
    if (unsafe && !PERSON_SIGN_IN_START.test(req.url)) {
      const o = req.headers.origin;
      if (req.headers["x-cinemind-request"] !== "1" || (o && opts.appOrigin && o !== opts.appOrigin))
        throw new Problem(403, "FORBIDDEN", "This request did not come from the studio", "Reload the page and try again.");
    }
    const person = await personFromCookie(pool, raw);
    if (!person) return;
    people.set(req, person);
    if (!person.activeTenantId) return;
    const found = await withTenant(pool, person.activeTenantId, async (c) => {
      const m = (await c.query("SELECT role FROM members WHERE principal_id=$1 AND status='active' AND NOT is_service", [person.principalId])).rows[0] as { role: string } | undefined;
      const f = (await c.query("SELECT require_second_factor FROM tenant_features")).rows[0] as { require_second_factor: boolean } | undefined;
      return { member: m, requires: f ? f.require_second_factor : true };
    });
    const member = found.member;
    // A person removed from a company keeps their sign-in but loses that company at once; the next request has no company.
    if (!member) return;
    if (needsSecondFactor(member.role, found.requires) && !person.mfa) {
      if (PERSON_ONLY.test(req.url)) return;
      throw secondFactorProblem();
    }
    rememberSession(req, { tenantId: person.activeTenantId, principalId: person.principalId });
  });
}
const PERSON_SIGN_IN_START = /^\/v1\/auth\/sign-in(\?|$)/;
