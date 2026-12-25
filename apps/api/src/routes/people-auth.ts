import type { FastifyInstance } from "fastify";
import { createHash, randomUUID, randomBytes, timingSafeEqual } from "node:crypto";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { Oidc, OidcFailure, newSecret, sha256hex } from "../oidc";
import { COOKIE, createPersonSession, needsSecondFactor, requirePerson, secondFactorProblem, setCookie } from "../people";
import { authorize, requireSession, type Ctx } from "./projects";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (s: unknown): s is string => typeof s === "string" && UUID.test(s);
export const MAX_COMPANIES_PER_PERSON = 3;
const MAX_OPEN_ATTEMPTS = 2000, MAX_PENDING_INVITES = 200;
const GENERIC = () => new Problem(401, "UNAUTHENTICATED", "Sign-in did not complete", "Start again from the sign-in page.");
const NO_INVITE = () => new Problem(404, "NOT_FOUND", "This invitation is not valid", "It may have expired, been withdrawn, or been sent to a different email address.");

// Only a path on this site, so a sign-in cannot be used to send someone to another website.
export const safeReturn = (v: unknown) => typeof v === "string" && /^\/(?![/\\])[\x21-\x7e]*$/.test(v) && v.length <= 300 ? v : "/";

export function registerPeopleAuth(app: FastifyInstance, ctx: Ctx & { oidc?: Oidc }) {
  const off = () => new Problem(404, "NOT_FOUND", "Sign-in is not set up on this server");
  const oidc = () => { if (!ctx.oidc) throw off(); return ctx.oidc; };

  // Lets the studio say plainly whether signing in is possible here, instead of sending someone to an error page.
  app.get("/v1/auth/status", async (_req, reply) => reply.header("cache-control", "no-store").send({ configured: !!ctx.oidc }));

  app.get("/v1/auth/sign-in", async (req, reply) => {
    const o = oidc();
    const q = req.query as { return_to?: string };
    const state = newSecret(), nonce = newSecret(), verifier = newSecret();
    await ctx.pool.query("DELETE FROM sign_in_attempts WHERE expires_at < clock_timestamp() - interval '1 day'");
    // Anyone can start a sign-in, so the number waiting is capped; otherwise a script could fill the table.
    const open = (await ctx.pool.query("SELECT count(*)::int AS n FROM sign_in_attempts WHERE consumed_at IS NULL AND expires_at > clock_timestamp()")).rows[0].n;
    if (open >= MAX_OPEN_ATTEMPTS) throw new Problem(429, "RATE_LIMITED", "Too many people are signing in right now", "Wait a minute and try again.");
    await ctx.pool.query("INSERT INTO sign_in_attempts(state_hash, nonce, code_verifier, return_to) VALUES ($1,$2,$3,$4)", [sha256hex(state), nonce, verifier, safeReturn(q.return_to)]);
    return reply.redirect(await o.authorizationUrl({ state, nonce, verifier }), 302);
  });

  // A browser that comes back from the provider with something that did not work is sent to the studio's sign-in page with a plain
  // note, rather than shown a block of machine text. Anything else that calls this address (a test, a script) still gets the
  // 401 answer. Nothing is signed in either way, and no cookie is set.
  app.get("/v1/auth/callback", async (req, reply) => {
    try { return await callback(req, reply); }
    catch (e) {
      if (e instanceof Problem && e.code === "UNAUTHENTICATED" && String(req.headers.accept ?? "").includes("text/html"))
        return reply.header("cache-control", "no-store").redirect("/?sign_in=failed", 302);
      throw e;
    }
  });
  const callback = async (req: import("fastify").FastifyRequest, reply: import("fastify").FastifyReply) => {
    const o = oidc();
    const q = req.query as { code?: unknown; state?: unknown; error?: unknown };
    // The provider's short error word (for example access_denied) is kept for the logs; its longer description is not, since
    // it can carry details about the person.
    if (q.error) req.log.warn({ reason: `provider returned ${String(q.error).replace(/[^a-z_]/gi, "").slice(0, 40)}` }, "sign-in refused");
    if (typeof q.state !== "string" || typeof q.code !== "string" || q.error) throw GENERIC();
    // The state is used once: the row is claimed before anything else happens, so a replayed link finds nothing.
    const a = (await ctx.pool.query(
      `UPDATE sign_in_attempts SET consumed_at=clock_timestamp()
       WHERE state_hash=$1 AND consumed_at IS NULL AND expires_at > clock_timestamp() RETURNING nonce, code_verifier, return_to`, [sha256hex(q.state)])).rows[0];
    if (!a) throw GENERIC();
    let who;
    try { who = await o.exchange(q.code, a.code_verifier, a.nonce); }
    catch (e) { req.log.warn({ reason: e instanceof OidcFailure ? e.reason : "provider error" }, "sign-in refused"); throw GENERIC(); }
    // People are matched on the provider's own stable user ID, never on an email address, which can change hands.
    const ident = (await ctx.pool.query(
      `INSERT INTO person_identities(issuer, subject, email, email_verified, last_sign_in_at) VALUES ($1,$2,$3,$4,clock_timestamp())
       ON CONFLICT (issuer, subject) DO UPDATE SET email=EXCLUDED.email, email_verified=EXCLUDED.email_verified, last_sign_in_at=clock_timestamp()
       RETURNING principal_id`, [o.cfg.issuer, who.subject, who.email, who.emailVerified])).rows[0];
    const companies = (await ctx.pool.query("SELECT tenant_id FROM cm_companies_of($1) WHERE status='active'", [ident.principal_id])).rows;
    const s = await createPersonSession(ctx.pool, { principalId: ident.principal_id, mfa: who.secondFactor, amr: who.amr, activeTenantId: companies.length === 1 ? companies[0].tenant_id : null });
    return reply.header("set-cookie", s.cookie).header("cache-control", "no-store").redirect(a.return_to, 302);
  };

  // The studio's session is ended first and for certain. Then, if the provider has a logout address, the browser is told to go
  // there so the provider forgets this person as well; the studio does that with the address in the answer.
  const providerSignOut = async () => ctx.oidc ? await ctx.oidc.endSessionUrl() : null;
  app.post("/v1/auth/sign-out", async (req, reply) => {
    const p = requirePerson(req);
    await ctx.pool.query("UPDATE person_sessions SET revoked_at=clock_timestamp() WHERE id=$1 AND revoked_at IS NULL", [p.sessionId]);
    return reply.header("set-cookie", setCookie("", 0)).header("cache-control", "no-store").send({ provider_sign_out_url: await providerSignOut() });
  });
  app.post("/v1/auth/sign-out-everywhere", async (req, reply) => {
    const p = requirePerson(req);
    await ctx.pool.query("UPDATE person_sessions SET revoked_at=clock_timestamp() WHERE principal_id=$1 AND revoked_at IS NULL", [p.principalId]);
    return reply.header("set-cookie", setCookie("", 0)).header("cache-control", "no-store").send({ provider_sign_out_url: await providerSignOut() });
  });

  const companiesOf = async (principalId: string, mfa: boolean) => {
    // A company that has switched the second step off is named by the database for this person's own companies only.
    const waived = new Set((await ctx.pool.query("SELECT tenant_id FROM cm_second_factor_waived_for($1)", [principalId])).rows.map((r: { tenant_id: string }) => r.tenant_id));
    return (await ctx.pool.query("SELECT tenant_id, name, role FROM cm_companies_of($1) WHERE status='active'", [principalId])).rows
      .map((r: { tenant_id: string; name: string; role: string }) => ({ ...r, needs_second_factor: needsSecondFactor(r.role, !waived.has(r.tenant_id)) && !mfa }));
  };

  app.get("/v1/me", async (req, reply) => {
    const p = requirePerson(req);
    const id = (await ctx.pool.query("SELECT email, email_verified FROM person_identities WHERE principal_id=$1", [p.principalId])).rows[0];
    return reply.header("cache-control", "no-store").send({ principal_id: p.principalId, email: id?.email ?? null, email_verified: !!id?.email_verified, second_factor: p.mfa,
      // Only a count, so the sign-in screen can offer "Join" first to someone who was invited. It never says who invited them.
      waiting_invitations: id?.email_verified ? (await ctx.pool.query("SELECT cm_waiting_invitations_for($1) AS n", [p.principalId])).rows[0].n as number : 0,
      active_tenant_id: p.activeTenantId, companies: await companiesOf(p.principalId, p.mfa) });
  });

  app.post("/v1/auth/active-company", async (req) => {
    const p = requirePerson(req);
    const b = (req.body ?? {}) as { tenant_id?: unknown };
    if (!uuid(b.tenant_id)) throw new Problem(404, "NOT_FOUND", "Company not found");
    // The list is built from this person's own memberships, so naming another company's ID finds nothing.
    const c = (await companiesOf(p.principalId, p.mfa)).find((x) => x.tenant_id === String(b.tenant_id).toLowerCase());
    if (!c) throw new Problem(404, "NOT_FOUND", "Company not found");
    if (c.needs_second_factor) throw secondFactorProblem();
    await ctx.pool.query("UPDATE person_sessions SET active_tenant_id=$2 WHERE id=$1", [p.sessionId, c.tenant_id]);
    return { active_tenant_id: c.tenant_id, name: c.name, role: c.role };
  });

  // Anyone with a verified email and a second step may start a company, a few at most. The new company's first owner is them.
  app.post("/v1/companies", async (req, reply) => {
    const p = requirePerson(req);
    const b = (req.body ?? {}) as { name?: unknown };
    const name = typeof b.name === "string" ? b.name.trim() : "";
    if (!name || name.length > 120) throw new Problem(422, "INVALID", "Give the company a name", "", { problems: [{ path: "/name", message: "Needs 1 to 120 characters." }] });
    const id = (await ctx.pool.query("SELECT email_verified FROM person_identities WHERE principal_id=$1", [p.principalId])).rows[0];
    if (!id?.email_verified) throw new Problem(403, "FORBIDDEN", "Confirm your email address with your sign-in provider first", "A company can only be started by someone whose email address has been verified.");
    if (!p.mfa) throw secondFactorProblem();
    let tenant: string;
    try { tenant = (await ctx.pool.query("SELECT cm_create_company($1,$2,$3) AS id", [name, p.principalId, MAX_COMPANIES_PER_PERSON])).rows[0].id; }
    catch (e: any) {
      if (e.code === "53400") throw new Problem(409, "STATE_CONFLICT", `You can start up to ${MAX_COMPANIES_PER_PERSON} companies`, "Ask an owner to invite you to another, or use one you already have.");
      throw e;
    }
    await ctx.pool.query("UPDATE person_sessions SET active_tenant_id=$2 WHERE id=$1", [p.sessionId, tenant]);
    return reply.code(201).send({ tenant_id: tenant, name, role: "owner" });
  });

  // ---- invitations ----
  const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");
  const TOKEN = /^cmi_([0-9a-f-]{36})\.([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})$/;

  app.post("/v1/invitations", async (req, reply) => {
    const s = requireSession(req, ctx);
    const b = (req.body ?? {}) as { email?: unknown; role?: unknown; project_scope?: unknown; project_ids?: unknown; days?: unknown };
    const email = typeof b.email === "string" ? b.email.trim().toLowerCase() : "";
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) || email.length > 320) throw new Problem(422, "INVALID", "Enter the person's email address", "", { problems: [{ path: "/email", message: "Needs a full email address." }] });
    if (b.role !== "owner" && b.role !== "director" && b.role !== "editor") throw new Problem(422, "INVALID", "Choose a role", "", { problems: [{ path: "/role", message: "Owner, director or editor." }] });
    const scope = b.role === "owner" ? "all" : (b.project_scope ?? "assigned");
    if (scope !== "all" && scope !== "assigned") throw new Problem(422, "INVALID", "Choose which films they can open", "", { problems: [{ path: "/project_scope", message: "All films, or only the ones you pick." }] });
    const ids = b.project_ids === undefined ? [] : b.project_ids;
    if (!Array.isArray(ids) || !ids.every(uuid) || new Set(ids.map((x) => x.toLowerCase())).size !== ids.length || (scope === "all" && ids.length))
      throw new Problem(422, "INVALID", "Pick films by their IDs, only when access is limited", "", { problems: [{ path: "/project_ids", message: "A list of unique film IDs, used only for limited access." }] });
    const days = b.days === undefined ? 7 : b.days;
    if (typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 30) throw new Problem(422, "INVALID", "An invitation lasts from 1 to 30 days", "", { problems: [{ path: "/days", message: "Whole days, 1 to 30." }] });
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      if (ids.length && (await c.query("SELECT id FROM projects WHERE id = ANY($1::uuid[])", [ids])).rowCount !== ids.length) throw new Problem(404, "NOT_FOUND", "A film was not found");
      if ((await c.query("SELECT count(*)::int AS n FROM invitations WHERE accepted_at IS NULL AND revoked_at IS NULL AND expires_at > clock_timestamp()")).rows[0].n >= MAX_PENDING_INVITES)
        throw new Problem(409, "STATE_CONFLICT", "There are too many open invitations", "Withdraw some you no longer need.");
      const secret = randomBytes(32).toString("base64url");
      const r = (await c.query(
        `INSERT INTO invitations(tenant_id, email, role, project_scope, project_ids, secret_hash, created_by, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7, clock_timestamp() + make_interval(days => $8)) RETURNING id, expires_at`,
        [s.tenantId, email, b.role, scope, ids, hashOf(secret), s.principalId, days])).rows[0];
      return { id: r.id as string, email, role: b.role, project_scope: scope, expires_at: r.expires_at as Date, token: `cmi_${s.tenantId}.${r.id}.${secret}` };
    });
    // No email is sent: sending is not connected. The owner passes the code on, and it is shown only here.
    return reply.code(201).header("cache-control", "no-store").send(out);
  });

  app.get("/v1/invitations", async (req) => {
    const s = requireSession(req, ctx);
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      const r = await c.query(
        `SELECT id, email, role, project_scope, expires_at, created_at,
           CASE WHEN accepted_at IS NOT NULL THEN 'accepted' WHEN revoked_at IS NOT NULL THEN 'withdrawn' WHEN expires_at <= clock_timestamp() THEN 'expired' ELSE 'open' END AS status
         FROM invitations ORDER BY created_at DESC, id LIMIT 200`);
      return { invitations: r.rows };
    });
  });

  app.post("/v1/invitations/:id/revoke", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!uuid(id)) throw new Problem(404, "NOT_FOUND", "Invitation not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      const r = await c.query("UPDATE invitations SET revoked_at=clock_timestamp(), revoked_by=$2 WHERE id=$1 AND accepted_at IS NULL AND revoked_at IS NULL RETURNING id", [id, s.principalId]);
      if (!r.rowCount) throw new Problem(404, "NOT_FOUND", "Invitation not found", "It may already have been accepted or withdrawn.");
      return { id, status: "withdrawn" };
    });
  });

  app.post("/v1/invitations/accept", async (req, reply) => {
    const p = requirePerson(req);
    const b = (req.body ?? {}) as { token?: unknown };
    const m = typeof b.token === "string" ? TOKEN.exec(b.token) : null;
    if (!m || !uuid(m[1]) || !uuid(m[2])) throw NO_INVITE();
    const [, tenantId, id, secret] = m as unknown as [string, string, string, string];
    const me = (await ctx.pool.query("SELECT email, email_verified FROM person_identities WHERE principal_id=$1", [p.principalId])).rows[0];
    const out = await withTenant(ctx.pool, tenantId, async (c) => {
      const inv = (await c.query("SELECT * FROM invitations WHERE id=$1 FOR UPDATE", [id])).rows[0];
      // Compare a hash even when nothing was found, so a wrong ID costs the same as a wrong secret. Every refusal reads the same.
      const same = timingSafeEqual(Buffer.from(inv?.secret_hash ?? "0".repeat(64), "hex"), Buffer.from(hashOf(secret), "hex"));
      const now = new Date((await c.query("SELECT clock_timestamp() AS n")).rows[0].n).getTime();
      if (!inv || !same || inv.accepted_at || inv.revoked_at || new Date(inv.expires_at).getTime() <= now) throw NO_INVITE();
      // The invitation was written for one address, and only someone the provider says controls it may use it.
      if (!me?.email_verified || me.email !== inv.email) throw NO_INVITE();
      const had = (await c.query("SELECT status FROM members WHERE principal_id=$1", [p.principalId])).rows[0];
      if (had && had.status !== "removed") throw new Problem(409, "STATE_CONFLICT", "You already belong to this company");
      // Someone who was removed and is invited again comes back as the invitation says, with none of what they had before.
      if (had) await c.query("UPDATE members SET status='active', role=$2, project_scope=$3 WHERE principal_id=$1", [p.principalId, inv.role, inv.project_scope]);
      else await c.query("INSERT INTO members(tenant_id, principal_id, role, project_scope, created_by) VALUES ($1,$2,$3,$4,$5)", [tenantId, p.principalId, inv.role, inv.project_scope, inv.created_by]);
      if (inv.project_scope === "assigned") {
        const ok = (await c.query("SELECT id FROM projects WHERE id = ANY($1::uuid[])", [inv.project_ids])).rows.map((r: { id: string }) => r.id);
        for (const pid of ok) await c.query("INSERT INTO project_assignments(tenant_id, project_id, principal_id, created_by) VALUES ($1,$2,$3,$4)", [tenantId, pid, p.principalId, inv.created_by]);
      }
      await c.query("UPDATE invitations SET accepted_at=clock_timestamp(), accepted_by=$2 WHERE id=$1", [id, p.principalId]);
      const requires = (await c.query("SELECT require_second_factor FROM tenant_features")).rows[0]?.require_second_factor !== false;
      return { tenant_id: tenantId, role: inv.role as string, requires, name: (await c.query("SELECT name FROM tenants WHERE id=$1", [tenantId])).rows[0]?.name as string | undefined };
    });
    if (!p.activeTenantId && (!needsSecondFactor(out.role, out.requires) || p.mfa)) await ctx.pool.query("UPDATE person_sessions SET active_tenant_id=$2 WHERE id=$1", [p.sessionId, tenantId]);
    return reply.code(201).send(out);
  });
}
