import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { FsStorage } from "../src/storage";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { FakeProvider, ISSUER, CLIENT } from "./helpers-oidc";
import { oidcFromEnv } from "../src/oidc";

// People signing in through an identity provider. The provider here is a stand-in inside the test: no network, no vendor account,
// no real key. These tests are about what the server does with what a provider sends, including when it sends something wrong.
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, idp: FakeProvider, A: string, B: string;
const ORIGIN = "https://studio.test.invalid", CSRF = { "x-cinemind-request": "1", origin: ORIGIN };
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('Company A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('Company B') RETURNING id")).rows[0].id;
  idp = new FakeProvider();
  srv = await buildServer({ pool: app, storage: new FsStorage(mkdtempSync(join(tmpdir(), "cm-people-"))), oidc: idp.oidc(), appOrigin: ORIGIN });
});
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

const hit = (cookie: string, method: "GET" | "POST", url: string, payload?: object, headers: Record<string, string> = method === "GET" ? {} : CSRF) =>
  srv.inject({ method, url, headers: { cookie, ...headers }, payload });
const principalOf = async (sub: string) => (await owner.query("SELECT principal_id FROM person_identities WHERE issuer=$1 AND subject=$2", [ISSUER, sub])).rows[0]?.principal_id as string;
// A person who signs in, then is made a member by the database owner (as the first owner of a company would be).
async function member(sub: string, tenant: string, role: "owner" | "director" | "editor", o: { amr?: string[]; email?: string; scope?: "all" | "assigned" } = {}) {
  const first = await idp.signIn(srv, { sub, email: o.email ?? `${sub}@example.test`, amr: o.amr });
  const p = await principalOf(sub);
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [tenant, p, role, o.scope ?? (role === "editor" ? "assigned" : "all")]);
  // Sign in again, so the session starts after the membership exists and a company is chosen for it.
  const again = await idp.signIn(srv, { sub, email: o.email ?? `${sub}@example.test`, amr: o.amr });
  return { p, cookie: again.cookie, first: first.cookie };
}

describe("signing in", () => {
  it("sends the browser to the provider with a fresh state, nonce and PKCE challenge, and lands it back with a locked cookie", async () => {
    const start = await srv.inject({ method: "GET", url: "/v1/auth/sign-in?return_to=/projects/x" });
    expect(start.statusCode).toBe(302);
    const u = new URL(start.headers.location as string);
    expect(u.origin + u.pathname).toBe(`${ISSUER}/authorize`);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("scope")).toBe("openid email profile");
    // So a provider that still remembers this browser cannot sign someone straight back in as the previous person.
    expect(u.searchParams.get("prompt")).toBe("login");
    for (const k of ["state", "nonce", "code_challenge"]) expect(u.searchParams.get(k)!.length).toBeGreaterThanOrEqual(43);
    const other = new URL((await srv.inject({ method: "GET", url: "/v1/auth/sign-in" })).headers.location as string);
    expect(other.searchParams.get("state")).not.toBe(u.searchParams.get("state"));
    const r = await idp.signIn(srv, { sub: "first", email: "first@example.test", returnTo: "/projects/x" });
    expect(r.back.statusCode).toBe(302);
    expect(r.back.headers.location).toBe("/projects/x");
    const set = String(r.back.headers["set-cookie"]);
    expect(set).toMatch(/^cm_session=[0-9a-f-]{36}\.[A-Za-z0-9_-]{43};/);
    for (const a of ["HttpOnly", "Secure", "SameSite=Lax", "Path=/"]) expect(set).toContain(a);
    expect(r.back.headers["cache-control"]).toBe("no-store");
  });

  it("stores only a hash of the cookie's secret and of the state", async () => {
    const r = await idp.signIn(srv, { sub: "hash-check" });
    const secret = r.cookie.split(".")[1]!;
    expect((await owner.query("SELECT 1 FROM person_sessions WHERE secret_hash=$1", [secret])).rowCount).toBe(0);
    expect((await owner.query("SELECT 1 FROM sign_in_attempts WHERE state_hash=$1", [r.state])).rowCount).toBe(0);
    expect((await owner.query("SELECT 1 FROM sign_in_attempts WHERE state_hash ~ '^[0-9a-f]{64}$'")).rowCount).toBeGreaterThan(0);
  });

  it("answers /v1/me from the cookie, and answers 401 without one", async () => {
    const r = await idp.signIn(srv, { sub: "me", email: "me@example.test" });
    const me = await hit(r.cookie, "GET", "/v1/me");
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ email: "me@example.test", email_verified: true, second_factor: true, companies: [] });
    expect((await srv.inject({ method: "GET", url: "/v1/me" })).statusCode).toBe(401);
    expect((await hit("cm_session=nonsense", "GET", "/v1/me")).statusCode).toBe(401);
  });

  it("will not follow a state twice, an unknown state, an expired state or a provider error", async () => {
    const r = await idp.signIn(srv, { sub: "replay" });
    // The provider would honour a fresh code for this attempt; it is the used-up state that must stop it.
    const again = await srv.inject({ method: "GET", url: `/v1/auth/callback?code=${idp.grant(r.nonce, r.challenge, { sub: "replay" })}&state=${r.state}` });
    expect(again.statusCode).toBe(401); expect(again.headers["set-cookie"]).toBeUndefined();
    expect((await srv.inject({ method: "GET", url: "/v1/auth/callback?code=x&state=never-issued" })).statusCode).toBe(401);
    expect((await srv.inject({ method: "GET", url: "/v1/auth/callback?error=access_denied&state=x" })).statusCode).toBe(401);
    const start = await srv.inject({ method: "GET", url: "/v1/auth/sign-in" });
    const sp = new URL(start.headers.location as string).searchParams, state = sp.get("state")!;
    await owner.query("UPDATE sign_in_attempts SET expires_at = clock_timestamp() - interval '1 second' WHERE state_hash=encode(sha256($1::bytea),'hex')", [state]);
    const late = await srv.inject({ method: "GET", url: `/v1/auth/callback?code=${idp.grant(sp.get("nonce")!, sp.get("code_challenge")!)}&state=${state}` });
    expect(late.statusCode).toBe(401); expect(late.json().title).toBe("Sign-in did not complete");
  });

  it("sends a browser that comes back with a failed sign-in to the sign-in page with a plain note, and signs nobody in", async () => {
    const html = { accept: "text/html,application/xhtml+xml" };
    const sessions = async () => (await owner.query("SELECT count(*)::int AS n FROM person_sessions")).rows[0].n;
    const before = await sessions();
    for (const url of ["/v1/auth/callback?error=invalid_request&error_description=The%20transaction%20has%20expired&state=x",
      "/v1/auth/callback?code=x&state=never-issued", "/v1/auth/callback?error=access_denied"]) {
      const r = await srv.inject({ method: "GET", url, headers: html });
      expect(r.statusCode, url).toBe(302); expect(r.headers.location, url).toBe("/?sign_in=failed");
      expect(r.headers["set-cookie"], url).toBeUndefined(); expect(String(r.headers["cache-control"])).toContain("no-store");
    }
    expect(await sessions()).toBe(before);
    // Without a browser's Accept header the answer is still the plain 401, so nothing that checks it by machine changes.
    expect((await srv.inject({ method: "GET", url: "/v1/auth/callback?error=access_denied" })).statusCode).toBe(401);
    // A used-up state is also refused the same way for a browser.
    const r = await idp.signIn(srv, { sub: "browser-replay" });
    const again = await srv.inject({ method: "GET", url: `/v1/auth/callback?code=${idp.grant(r.nonce, r.challenge)}&state=${r.state}`, headers: html });
    expect(again.statusCode).toBe(302); expect(again.headers.location).toBe("/?sign_in=failed");
  });

  it("only returns a person to a page on this site", async () => {
    for (const bad of ["//evil.test/x", "https://evil.test", "/\\evil.test", "javascript:alert(1)", "x/y"]) {
      const r = await idp.signIn(srv, { sub: "ret", returnTo: bad });
      expect(r.back.headers.location, bad).toBe("/");
    }
  });

  it("tells the studio whether sign-in is set up, without needing a sign-in", async () => {
    expect((await srv.inject({ method: "GET", url: "/v1/auth/status" })).json()).toEqual({ configured: true });
    const bare = await buildServer({ pool: app, storage: new FsStorage(mkdtempSync(join(tmpdir(), "cm-status-"))) });
    expect((await bare.inject({ method: "GET", url: "/v1/auth/status" })).json()).toEqual({ configured: false });
    await bare.close();
  });

  it("says sign-in is not set up when no provider is configured", async () => {
    const bare = await buildServer({ pool: app, storage: new FsStorage(mkdtempSync(join(tmpdir(), "cm-bare-"))) });
    expect((await bare.inject({ method: "GET", url: "/v1/auth/sign-in" })).statusCode).toBe(404);
    expect((await bare.inject({ method: "GET", url: "/v1/auth/callback?code=a&state=b" })).statusCode).toBe(404);
    await bare.close();
  });

  it("matches a person by the provider's user ID, never by email", async () => {
    const a = await idp.signIn(srv, { sub: "person-x", email: "shared@example.test" });
    const b = await idp.signIn(srv, { sub: "person-y", email: "shared@example.test" });
    expect(await principalOf("person-x")).not.toBe(await principalOf("person-y"));
    const x1 = await principalOf("person-x");
    await idp.signIn(srv, { sub: "person-x", email: "renamed@example.test" });
    expect(await principalOf("person-x")).toBe(x1);
    expect((await hit(a.cookie, "GET", "/v1/me")).json().principal_id).toBe(x1);
    expect((await owner.query("SELECT email FROM person_identities WHERE principal_id=$1", [x1])).rows[0].email).toBe("renamed@example.test");
    expect(b.cookie).not.toBe(a.cookie);
  });
});

describe("a token that is wrong is refused, and nothing is signed in", () => {
  const refused = async (what: string, o: Parameters<FakeProvider["signIn"]>[1]) => {
    const r = await idp.signIn(srv, { sub: `bad-${what}`, ...o });
    expect(r.back.statusCode, what).toBe(401);
    expect(r.back.headers["set-cookie"], what).toBeUndefined();
    expect(r.back.json().title, what).toBe("Sign-in did not complete");
    expect((await owner.query("SELECT 1 FROM person_identities WHERE subject=$1", [`bad-${what}`])).rowCount, what).toBe(0);
  };
  it("signed by a key the provider does not publish", () => refused("key", { sign: (c) => idp.sign(c, { key: idp.other.privateKey }) }));
  it("with no signature at all (alg none)", () => refused("none", { sign: (c) => idp.sign(c, { alg: "none" }) }));
  it("signed with a shared secret (HS256)", () => refused("hs", { sign: (c) => idp.sign(c, { alg: "HS256" }) }));
  it("for a different issuer", () => refused("iss", { claims: { iss: "https://other.invalid" } }));
  it("for a different application", () => refused("aud", { claims: { aud: "someone-elses-client" } }));
  it("for several audiences without naming us as the authorized party", () => refused("azp", { claims: { aud: ["cinemind-test-client", "other"] } }));
  it("that has expired", () => refused("exp", { claims: { exp: Math.floor(Date.now() / 1000) - 3600 } }));
  it("issued in the future", () => refused("iat", { claims: { iat: Math.floor(Date.now() / 1000) + 3600, exp: Math.floor(Date.now() / 1000) + 7200 } }));
  it("answering a different sign-in (wrong nonce)", () => refused("nonce", { claims: { nonce: "from-another-attempt" } }));
  it("with an unknown key id", () => refused("kid", { sign: (c) => idp.sign(c, { kid: "nobody" }) }));
  it("with no subject", () => refused("sub", { claims: { sub: "" } }));
  it("is accepted when signed with the provider's elliptic-curve key", async () => {
    const r = await idp.signIn(srv, { sub: "ec-user", sign: (c) => idp.sign(c, { alg: "ES256", kid: "k2" }) });
    expect(r.back.statusCode).toBe(302);
  });
  it("is refused when the code is redeemed without the verifier that matches the challenge", async () => {
    const start = await srv.inject({ method: "GET", url: "/v1/auth/sign-in" });
    const loc = new URL(start.headers.location as string);
    idp.codes.set("pkce", { claims: idp.idToken(loc.searchParams.get("nonce")!), challenge: "a-challenge-from-someone-else" });
    const back = await srv.inject({ method: "GET", url: `/v1/auth/callback?code=pkce&state=${loc.searchParams.get("state")}` });
    expect(back.statusCode).toBe(401);
  });
});

describe("what a signed-in person can reach", () => {
  it("lets an owner who signed in with a second step into their company, and holds one who did not", async () => {
    const withMfa = await member("o-mfa", A, "owner");
    expect((await hit(withMfa.cookie, "GET", "/v1/projects")).statusCode).toBe(200);
    const without = await member("o-nomfa", A, "owner", { amr: ["pwd"] });
    const blocked = await hit(without.cookie, "GET", "/v1/projects");
    expect(blocked.statusCode).toBe(403); expect(blocked.json().code).toBe("SECOND_FACTOR_REQUIRED");
    const me = await hit(without.cookie, "GET", "/v1/me");
    expect(me.statusCode).toBe(200);
    expect(me.json().companies).toEqual([{ tenant_id: A, name: "Company A", role: "owner", needs_second_factor: true }]);
  });
  it("holds a director the same way, but not an editor", async () => {
    const dir = await member("d-nomfa", A, "director", { amr: ["pwd"] });
    expect((await hit(dir.cookie, "GET", "/v1/projects")).json().code).toBe("SECOND_FACTOR_REQUIRED");
    const ed = await member("e-nomfa", A, "editor", { amr: ["pwd"] });
    expect((await hit(ed.cookie, "GET", "/v1/projects")).statusCode).toBe(200);
  });
  it("does not count a password, an emailed link or a text message as a second step", async () => {
    for (const amr of [["pwd"], ["email"], ["sms"], ["pwd", "sms"], []]) {
      const x = await member(`weak-${amr.join("-") || "none"}`, A, "owner", { amr });
      expect((await hit(x.cookie, "GET", "/v1/projects")).json().code, amr.join()).toBe("SECOND_FACTOR_REQUIRED");
    }
    for (const amr of [["hwk"], ["otp"], ["swk"], ["fido"], ["webauthn"], ["mfa"]]) {
      const x = await member(`strong-${amr[0]}`, A, "owner", { amr });
      expect((await hit(x.cookie, "GET", "/v1/projects")).statusCode, amr.join()).toBe(200);
    }
  });
  it("shows only a person's own companies, and refuses to switch into another", async () => {
    const x = await member("two-companies", A, "editor");
    await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner')", [B, x.p]);
    const c = await idp.signIn(srv, { sub: "two-companies", email: "two-companies@example.test" });
    expect((await hit(c.cookie, "GET", "/v1/me")).json().companies.map((z: { name: string }) => z.name).sort()).toEqual(["Company A", "Company B"]);
    const stranger = await member("only-a", A, "editor");
    const r = await hit(stranger.cookie, "POST", "/v1/auth/active-company", { tenant_id: B });
    expect(r.statusCode).toBe(404);
    expect((await hit(stranger.cookie, "POST", "/v1/auth/active-company", { tenant_id: "not-an-id" })).statusCode).toBe(404);
    expect((await hit(c.cookie, "POST", "/v1/auth/active-company", { tenant_id: B })).statusCode).toBe(200);
    expect((await hit(c.cookie, "GET", "/v1/projects")).statusCode).toBe(200);
  });
  it("will not switch into a company where a second step is owed", async () => {
    const x = await member("switch-owner", A, "editor", { amr: ["pwd"] });
    await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner')", [B, x.p]);
    const c = await idp.signIn(srv, { sub: "switch-owner", email: "switch-owner@example.test", amr: ["pwd"] });
    const r = await hit(c.cookie, "POST", "/v1/auth/active-company", { tenant_id: B });
    expect(r.statusCode).toBe(403); expect(r.json().code).toBe("SECOND_FACTOR_REQUIRED");
  });
  it("loses a company at once when the person is removed from it", async () => {
    const x = await member("removed", A, "editor");
    expect((await hit(x.cookie, "GET", "/v1/projects")).statusCode).toBe(200);
    await owner.query("UPDATE members SET status='disabled' WHERE principal_id=$1", [x.p]);
    expect((await hit(x.cookie, "GET", "/v1/projects")).statusCode).toBe(401);
  });
  it("ignores the cookie when the request carries its own Authorization", async () => {
    const x = await member("cookie-and-bearer", A, "owner");
    const r = await srv.inject({ method: "GET", url: "/v1/projects", headers: { cookie: x.cookie, authorization: "Bearer test:x" } });
    expect(r.statusCode).toBe(401);
  });
});

describe("a cookie is not enough to act on someone's behalf from another website", () => {
  it("refuses a change with no studio header, or from another origin, but answers a read", async () => {
    const x = await member("csrf", A, "owner");
    const body = { brief: "a film" };
    expect((await hit(x.cookie, "POST", "/v1/projects", body, {})).statusCode).toBe(403);
    expect((await hit(x.cookie, "POST", "/v1/projects", body, { "x-cinemind-request": "1", origin: "https://evil.test" })).statusCode).toBe(403);
    expect((await hit(x.cookie, "POST", "/v1/projects", body, { origin: ORIGIN })).statusCode).toBe(403);
    expect((await hit(x.cookie, "POST", "/v1/projects", body, CSRF)).statusCode).toBe(201);
    expect((await hit(x.cookie, "GET", "/v1/projects")).statusCode).toBe(200);
  });
});

describe("signing out and running out", () => {
  it("ends the session on sign-out, and only that one", async () => {
    const one = await idp.signIn(srv, { sub: "so" }), two = await idp.signIn(srv, { sub: "so" });
    const r = await hit(one.cookie, "POST", "/v1/auth/sign-out");
    expect(r.statusCode).toBe(200); expect(String(r.headers["set-cookie"])).toContain("Max-Age=0");
    expect((await hit(one.cookie, "GET", "/v1/me")).statusCode).toBe(401);
    expect((await hit(two.cookie, "GET", "/v1/me")).statusCode).toBe(200);
  });
  it("also sends the browser to the provider's logout address, built from the server's own settings and not from the request", async () => {
    const s = await idp.signIn(srv, { sub: "so-url" });
    const r = await hit(s.cookie, "POST", "/v1/auth/sign-out", undefined, { ...CSRF, "x-forwarded-host": "evil.example.invalid" });
    const u = new URL(r.json().provider_sign_out_url);
    expect(`${u.origin}${u.pathname}`).toBe(`${ISSUER}/logout`);
    expect(u.searchParams.get("client_id")).toBe(CLIENT);
    expect(u.searchParams.get("post_logout_redirect_uri")).toBe("https://studio.test.invalid/");
    expect(String(r.headers["cache-control"])).toContain("no-store");
  });
  it("still ends the studio session when the provider has no logout address, and says there is none", async () => {
    const quiet = new FakeProvider(); quiet.logoutEndpoint = null;
    const s2 = await buildServer({ pool: app, storage: new FsStorage(mkdtempSync(join(tmpdir(), "cm-people-"))), oidc: quiet.oidc(), appOrigin: ORIGIN });
    try {
      const s = await quiet.signIn(s2, { sub: "so-none" });
      const r = await s2.inject({ method: "POST", url: "/v1/auth/sign-out", headers: { cookie: s.cookie, ...CSRF }, payload: {} });
      expect(r.statusCode).toBe(200); expect(r.json()).toEqual({ provider_sign_out_url: null });
      expect((await s2.inject({ method: "GET", url: "/v1/me", headers: { cookie: s.cookie } })).statusCode).toBe(401);
    } finally { await s2.close(); }
  });
  it("still ends the studio session when the provider cannot be reached at sign-out", async () => {
    const flaky = new FakeProvider();
    const o = flaky.oidc();
    const s2 = await buildServer({ pool: app, storage: new FsStorage(mkdtempSync(join(tmpdir(), "cm-people-"))), oidc: o, appOrigin: ORIGIN });
    try {
      const s = await flaky.signIn(s2, { sub: "so-down" });
      // Forget the cached provider settings and make every further call fail.
      (o as unknown as { disc?: unknown }).disc = undefined; (o.cfg as { fetch?: unknown }).fetch = async () => { throw new Error("offline"); };
      const r = await s2.inject({ method: "POST", url: "/v1/auth/sign-out", headers: { cookie: s.cookie, ...CSRF }, payload: {} });
      expect(r.statusCode).toBe(200); expect(r.json()).toEqual({ provider_sign_out_url: null });
      expect((await s2.inject({ method: "GET", url: "/v1/me", headers: { cookie: s.cookie } })).statusCode).toBe(401);
    } finally { await s2.close(); }
  });
  it("ends every session of that person on sign-out-everywhere, and nobody else's", async () => {
    const a1 = await idp.signIn(srv, { sub: "all" }), a2 = await idp.signIn(srv, { sub: "all" }), other = await idp.signIn(srv, { sub: "not-all" });
    const all = await hit(a1.cookie, "POST", "/v1/auth/sign-out-everywhere");
    expect(all.statusCode).toBe(200); expect(all.json().provider_sign_out_url).toContain(`${ISSUER}/logout`);
    expect((await hit(a2.cookie, "GET", "/v1/me")).statusCode).toBe(401);
    expect((await hit(other.cookie, "GET", "/v1/me")).statusCode).toBe(200);
  });
  it("ends a session after 12 hours without use and after 7 days whatever", async () => {
    const idle = await idp.signIn(srv, { sub: "idle" });
    await owner.query("UPDATE person_sessions SET last_seen_at = clock_timestamp() - interval '13 hours' WHERE principal_id=$1", [await principalOf("idle")]);
    expect((await hit(idle.cookie, "GET", "/v1/me")).statusCode).toBe(401);
    const old = await idp.signIn(srv, { sub: "old" });
    await owner.query("UPDATE person_sessions SET created_at = clock_timestamp() - interval '8 days', expires_at = clock_timestamp() - interval '1 day' WHERE principal_id=$1", [await principalOf("old")]);
    expect((await hit(old.cookie, "GET", "/v1/me")).statusCode).toBe(401);
  });
  it("is not fooled by a right id with a wrong secret, or the reverse", async () => {
    const x = await idp.signIn(srv, { sub: "guess" }), y = await idp.signIn(srv, { sub: "guess2" });
    const [id] = x.cookie.replace("cm_session=", "").split("."), [, secret] = y.cookie.replace("cm_session=", "").split(".");
    expect((await hit(`cm_session=${id}.${secret}`, "GET", "/v1/me")).statusCode).toBe(401);
  });
});

describe("starting a company", () => {
  it("makes the person its owner, picks it as their company, and lets them work in it", async () => {
    const x = await idp.signIn(srv, { sub: "founder", email: "founder@example.test" });
    const r = await hit(x.cookie, "POST", "/v1/companies", { name: "  Founder Films  " });
    expect(r.statusCode).toBe(201); expect(r.json()).toMatchObject({ name: "Founder Films", role: "owner" });
    const t = r.json().tenant_id as string;
    expect((await owner.query("SELECT role, project_scope FROM members WHERE tenant_id=$1 AND principal_id=$2", [t, await principalOf("founder")])).rows).toEqual([{ role: "owner", project_scope: "all" }]);
    expect((await hit(x.cookie, "GET", "/v1/me")).json().active_tenant_id).toBe(t);
    expect((await hit(x.cookie, "POST", "/v1/projects", { brief: "first film" })).statusCode).toBe(201);
    // Another company's projects are not visible from here.
    expect((await hit(x.cookie, "GET", "/v1/projects")).json().projects?.length ?? 1).toBe(1);
  });
  it("needs a verified email and a second step, and stops at three", async () => {
    const unverified = await idp.signIn(srv, { sub: "unverified", verified: false });
    expect((await hit(unverified.cookie, "POST", "/v1/companies", { name: "X" })).statusCode).toBe(403);
    const noMfa = await idp.signIn(srv, { sub: "no-mfa-founder", amr: ["pwd"] });
    expect((await hit(noMfa.cookie, "POST", "/v1/companies", { name: "X" })).json().code).toBe("SECOND_FACTOR_REQUIRED");
    const x = await idp.signIn(srv, { sub: "serial" });
    for (let i = 1; i <= 3; i++) expect((await hit(x.cookie, "POST", "/v1/companies", { name: `Serial ${i}` })).statusCode).toBe(201);
    const fourth = await hit(x.cookie, "POST", "/v1/companies", { name: "Serial 4" });
    expect(fourth.statusCode).toBe(409);
    expect((await owner.query("SELECT count(*)::int AS n FROM tenants WHERE name LIKE 'Serial %'")).rows[0].n).toBe(3);
  });
  it("refuses an empty or oversized name, and a sign-in that has no cookie", async () => {
    const x = await idp.signIn(srv, { sub: "namer" });
    for (const name of ["", "   ", "x".repeat(121), 5 as unknown as string]) expect((await hit(x.cookie, "POST", "/v1/companies", { name })).statusCode).toBe(422);
    expect((await srv.inject({ method: "POST", url: "/v1/companies", payload: { name: "No cookie" } })).statusCode).toBe(401);
  });
  it("cannot be used to look across companies from the database role", async () => {
    await expect(app.query("SELECT * FROM members")).resolves.toBeDefined(); // RLS shows nothing without a company
    expect((await app.query("SELECT count(*)::int AS n FROM members")).rows[0].n).toBe(0);
    await expect(app.query("UPDATE person_sessions SET secret_hash = repeat('0',64)")).rejects.toThrow(/permission denied/);
    await expect(app.query("UPDATE person_identities SET subject = 'x'")).rejects.toThrow(/permission denied/);
    await expect(app.query("DELETE FROM person_sessions")).rejects.toThrow(/permission denied/);
  });
});

describe("invitations", () => {
  const invite = (cookie: string, o: object) => hit(cookie, "POST", "/v1/invitations", o);
  const accept = (cookie: string, token: string) => hit(cookie, "POST", "/v1/invitations/accept", { token });
  let boss: string;
  beforeAll(async () => { boss = (await member("boss", A, "owner")).cookie; });

  it("tells a signed-in person how many invitations wait for their confirmed address, and nothing else about them", async () => {
    const waiting = async (cookie: string) => (await hit(cookie, "GET", "/v1/me")).json();
    const w = await idp.signIn(srv, { sub: "wait-1", email: "wait.one@example.test" });
    expect((await waiting(w.cookie)).waiting_invitations).toBe(0);
    const inv = (await invite(boss, { email: "Wait.One@example.test", role: "editor" })).json();
    const me1 = await waiting(w.cookie);
    expect(me1.waiting_invitations).toBe(1);
    // Only a number: no company, inviter or role is given away before the code is used.
    expect(JSON.stringify(me1)).not.toMatch(/Company A|boss|editor/);
    // Someone else, signed in at another address, sees none; so does the same address when the provider has not confirmed it.
    expect((await waiting((await idp.signIn(srv, { sub: "wait-2", email: "someone.else@example.test" })).cookie)).waiting_invitations).toBe(0);
    expect((await waiting((await idp.signIn(srv, { sub: "wait-3", email: "wait.one@example.test", verified: false })).cookie)).waiting_invitations).toBe(0);
    // The database function itself refuses an unconfirmed address, whatever the route in front of it does.
    const count = async (sub: string) => (await app.query("SELECT cm_waiting_invitations_for($1) AS n", [await principalOf(sub)])).rows[0].n;
    expect(await count("wait-3")).toBe(0); expect(await count("wait-1")).toBe(1);
    // An invitation to a company the person already belongs to is not "waiting" for them.
    await invite(boss, { email: "boss@example.test", role: "editor" });
    expect(await count("boss")).toBe(0);
    // Withdrawn, expired and used invitations stop counting.
    await hit(boss, "POST", `/v1/invitations/${inv.id}/revoke`, {});
    expect((await waiting(w.cookie)).waiting_invitations).toBe(0);
    const inv2 = (await invite(boss, { email: "wait.one@example.test", role: "editor" })).json();
    expect((await waiting(w.cookie)).waiting_invitations).toBe(1);
    await owner.query("UPDATE invitations SET expires_at = clock_timestamp() - interval '1 minute', created_at = clock_timestamp() - interval '1 day' WHERE id=$1", [inv2.id]);
    expect((await waiting(w.cookie)).waiting_invitations).toBe(0);
    const inv3 = (await invite(boss, { email: "wait.one@example.test", role: "editor" })).json();
    expect((await accept(w.cookie, inv3.token)).statusCode).toBe(201);
    expect((await waiting(w.cookie)).waiting_invitations).toBe(0);
  });

  it("lets an owner invite an address, and shows the code once; the database keeps only its hash", async () => {
    const r = await invite(boss, { email: "  New.Person@Example.test ", role: "editor" });
    expect(r.statusCode).toBe(201);
    const inv = r.json();
    expect(inv).toMatchObject({ email: "new.person@example.test", role: "editor", project_scope: "assigned" });
    expect(inv.token).toMatch(/^cmi_[0-9a-f-]{36}\.[0-9a-f-]{36}\.[A-Za-z0-9_-]{43}$/);
    expect((await owner.query("SELECT 1 FROM invitations WHERE secret_hash=$1", [inv.token.split(".")[2]])).rowCount).toBe(0);
    const list = await hit(boss, "GET", "/v1/invitations");
    expect(JSON.stringify(list.json())).not.toContain(inv.token.split(".")[2]);
    expect(list.json().invitations.find((i: { id: string }) => i.id === inv.id).status).toBe("open");
  });
  it("is for owners only", async () => {
    const dir = await member("inv-dir", A, "director"), ed = await member("inv-ed", A, "editor");
    for (const c of [dir.cookie, ed.cookie]) expect((await invite(c, { email: "a@b.test", role: "editor" })).statusCode).toBe(403);
    expect((await hit(ed.cookie, "GET", "/v1/invitations")).statusCode).toBe(403);
    expect((await hit(dir.cookie, "GET", "/v1/invitations")).statusCode).toBe(403);
  });
  it("lets the invited person in as the chosen role, with only the chosen films", async () => {
    const p1 = (await hit(boss, "POST", "/v1/projects", { brief: "film one" })).json().id, p2 = (await hit(boss, "POST", "/v1/projects", { brief: "film two" })).json().id;
    const inv = (await invite(boss, { email: "limited@example.test", role: "editor", project_scope: "assigned", project_ids: [p1] })).json();
    const guest = await idp.signIn(srv, { sub: "limited", email: "limited@example.test" });
    const r = await accept(guest.cookie, inv.token);
    expect(r.statusCode).toBe(201); expect(r.json()).toMatchObject({ tenant_id: A, role: "editor", name: "Company A" });
    const g = await idp.signIn(srv, { sub: "limited", email: "limited@example.test" });
    expect((await hit(g.cookie, "GET", `/v1/projects/${p1}`)).statusCode).toBe(200);
    expect((await hit(g.cookie, "GET", `/v1/projects/${p2}`)).statusCode).toBe(404);
    expect((await hit(boss, "GET", "/v1/invitations")).json().invitations.find((i: { id: string }) => i.id === inv.id).status).toBe("accepted");
  });
  it("can be used once", async () => {
    const inv = (await invite(boss, { email: "once@example.test", role: "editor" })).json();
    const x = await idp.signIn(srv, { sub: "once", email: "once@example.test" });
    expect((await accept(x.cookie, inv.token)).statusCode).toBe(201);
    const y = await idp.signIn(srv, { sub: "once-too", email: "once@example.test" });
    expect((await accept(y.cookie, inv.token)).statusCode).toBe(404);
  });
  it("is refused for another email, an unverified one, a wrong code, a withdrawn or expired invitation, in the same words", async () => {
    const mk = async (email: string) => (await invite(boss, { email, role: "editor" })).json();
    const wrongPerson = await mk("right@example.test");
    const w = await idp.signIn(srv, { sub: "wrong-person", email: "someone-else@example.test" });
    const unverified = await mk("unverified-inv@example.test");
    const u = await idp.signIn(srv, { sub: "unverified-inv", email: "unverified-inv@example.test", verified: false });
    const bad = await mk("bad-code@example.test");
    const b = await idp.signIn(srv, { sub: "bad-code", email: "bad-code@example.test" });
    const gone = await mk("gone@example.test"); await hit(boss, "POST", `/v1/invitations/${gone.id}/revoke`);
    const g = await idp.signIn(srv, { sub: "gone", email: "gone@example.test" });
    const late = await mk("late@example.test"); await owner.query("UPDATE invitations SET created_at = created_at - interval '10 days', expires_at = clock_timestamp() - interval '1 day' WHERE id=$1", [late.id]);
    const l = await idp.signIn(srv, { sub: "late", email: "late@example.test" });
    const results = [
      await accept(w.cookie, wrongPerson.token), await accept(u.cookie, unverified.token),
      await accept(b.cookie, bad.token.replace(/.$/, (c: string) => (c === "A" ? "B" : "A"))), await accept(g.cookie, gone.token), await accept(l.cookie, late.token),
      await accept(b.cookie, "cmi_nonsense"), await accept(b.cookie, `cmi_${A}.${randomUuid()}.${"A".repeat(43)}`)];
    for (const r of results) { expect(r.statusCode).toBe(404); expect(r.json().title).toBe("This invitation is not valid"); }
    expect(new Set(results.map((r) => JSON.stringify([r.statusCode, r.json().code, r.json().title, r.json().detail]))).size).toBe(1);
    expect((await owner.query("SELECT 1 FROM members WHERE principal_id = ANY($1::uuid[])", [[await principalOf("wrong-person"), await principalOf("unverified-inv"), await principalOf("bad-code"), await principalOf("gone"), await principalOf("late")]])).rowCount).toBe(0);
  });
  it("tells someone already in the company so, and never reaches into a different company than the code names", async () => {
    const inv = (await invite(boss, { email: "boss@example.test", role: "editor" })).json();
    const b = await idp.signIn(srv, { sub: "boss", email: "boss@example.test" });
    expect((await accept(b.cookie, inv.token)).statusCode).toBe(409);
    // A code for company A cannot be redeemed as company B's: the company is read from the code and checked by its own secret.
    const forB = inv.token.replace(A, B);
    expect((await accept(b.cookie, forB)).statusCode).toBe(404);
  });
  it("holds a person invited as owner until they sign in with a second step", async () => {
    const inv = (await invite(boss, { email: "new-owner@example.test", role: "owner" })).json();
    expect(inv.project_scope).toBe("all");
    const x = await idp.signIn(srv, { sub: "new-owner", email: "new-owner@example.test", amr: ["pwd"] });
    expect((await accept(x.cookie, inv.token)).statusCode).toBe(201);
    const again = await idp.signIn(srv, { sub: "new-owner", email: "new-owner@example.test", amr: ["pwd"] });
    expect((await hit(again.cookie, "GET", "/v1/projects")).json().code).toBe("SECOND_FACTOR_REQUIRED");
  });
  it("checks what it is given", async () => {
    for (const bad of [{ email: "nope", role: "editor" }, { email: "a@b.test", role: "admin" }, { email: "a@b.test", role: "editor", days: 0 }, { email: "a@b.test", role: "editor", days: 31 },
      { email: "a@b.test", role: "editor", project_scope: "all", project_ids: [randomUuid()] }, { email: "a@b.test", role: "editor", project_ids: ["x"] }])
      expect((await invite(boss, bad)).statusCode, JSON.stringify(bad)).toBe(422);
    expect((await invite(boss, { email: "a@b.test", role: "editor", project_ids: [randomUuid()] })).statusCode).toBe(404);
  });
  it("can be withdrawn only by an owner of that company", async () => {
    const inv = (await invite(boss, { email: "withdraw@example.test", role: "editor" })).json();
    const otherCo = await member("boss-b", B, "owner");
    expect((await hit(otherCo.cookie, "POST", `/v1/invitations/${inv.id}/revoke`)).statusCode).toBe(404);
    expect((await hit(boss, "POST", `/v1/invitations/${inv.id}/revoke`)).statusCode).toBe(200);
    expect((await hit(boss, "POST", `/v1/invitations/${inv.id}/revoke`)).statusCode).toBe(404);
  });
});
import { randomUUID as randomUuid } from "node:crypto";

describe("sign-in settings", () => {
  const good = { OIDC_ISSUER: "https://login.example.test", OIDC_CLIENT_ID: "id", OIDC_REDIRECT_URI: "https://studio.example.test/api/v1/auth/callback" };
  it("stay off when nothing is set, work when complete, and stop the server when half set", () => {
    expect(oidcFromEnv({})).toBeUndefined();
    expect(oidcFromEnv(good)?.cfg.clientId).toBe("id");
    expect(() => oidcFromEnv({ OIDC_ISSUER: good.OIDC_ISSUER })).toThrow(/half set up/);
    expect(() => oidcFromEnv({ OIDC_CLIENT_SECRET: "x" })).toThrow(/half set up/);
  });
  it("will not use a provider that is not https", () => {
    expect(() => oidcFromEnv({ ...good, OIDC_ISSUER: "http://login.example.test" })).toThrow(/https/);
  });
});
