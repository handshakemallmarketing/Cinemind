import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { FsStorage } from "../src/storage";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { sessionForCredential } from "../src/credentials";

// Service identities and their credentials. Nothing here talks to a real identity provider, and every credential lives only in this test database.
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", DIR = "00000000-0000-0000-0000-0000000000a2", OB = "00000000-0000-0000-0000-0000000000b1";
const test = (p: string, t = A) => ({ authorization: `Bearer test:${t}:${p}` });
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner'),($1,$3,'director'),($4,$5,'owner')", [A, OWN, DIR, B, OB]);
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: new FsStorage(mkdtempSync(join(tmpdir(), "cm-auth-"))) });
});
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });
const as = (who: string, method: "GET" | "POST", url: string, payload?: object, t = A) => srv.inject({ method, url, headers: test(who, t), payload });
const withToken = (token: string, method: "GET" | "POST", url: string, payload?: object) => srv.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload });

async function identity(tenantOwner = OWN, t = A) {
  const r = await as(tenantOwner, "POST", "/v1/service-identities", {}, t);
  return r.json().principal_id as string;
}
async function credential(principal: string, extra: object = {}) {
  const r = await as(OWN, "POST", `/v1/service-identities/${principal}/credentials`, { label: "importer", ...extra });
  return { ...r.json(), http: r.statusCode } as { http: number; id: string; token: string; expires_at: string };
}

describe("service credentials", () => {
  it("signs a service identity in, and only as the editor with no projects that it was made as", async () => {
    const p = await identity(); const k = await credential(p);
    expect(k.http).toBe(201);
    expect(k.token).toMatch(/^cmk_/);
    const created = await withToken(k.token, "POST", "/v1/projects", { brief: "made by a service" });
    expect(created.statusCode).toBe(403); // assigned scope, no projects yet: the general door is closed
    const list = await withToken(k.token, "GET", "/v1/projects");
    expect(list.statusCode).toBe(200);
    expect(list.json().projects ?? list.json()).toEqual(expect.anything());
  });

  it("a token is never handed out before the credential behind it has been saved", async () => {
    // Make every commit slow, then look from another connection the instant the answer arrives. If the answer left before the commit, nothing is there yet.
    const slow = new pg.Pool({ connectionString: process.env.TEST_APP_URL ?? "postgres://cinemind_app@%2Ftmp:54329/cinemind_test" });
    const connect = slow.connect.bind(slow) as () => Promise<pg.PoolClient>;
    (slow as any).connect = async () => {
      const c = await connect(); const q = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
      (c as any).query = (text: unknown, ...rest: unknown[]) => text === "COMMIT" ? new Promise((r) => setTimeout(r, 400)).then(() => q(text, ...rest)) : q(text, ...rest);
      return c;
    };
    const s2 = await buildServer({ pool: slow, allowTestSessions: true, storage: new FsStorage(mkdtempSync(join(tmpdir(), "cm-auth-slow-"))) });
    try {
      const made = await s2.inject({ method: "POST", url: "/v1/service-identities", headers: test(OWN), payload: {} });
      const p = made.json().principal_id as string;
      expect((await owner.query("SELECT 1 FROM members WHERE principal_id=$1", [p])).rowCount).toBe(1);
      const issued = await s2.inject({ method: "POST", url: `/v1/service-identities/${p}/credentials`, headers: test(OWN), payload: { label: "slow" } });
      expect((await owner.query("SELECT 1 FROM auth_credentials WHERE id=$1", [issued.json().id])).rowCount).toBe(1);
    } finally { await s2.close(); await slow.end(); }
  });

  it("stores only a hash of the secret, and shows the token once", async () => {
    const p = await identity(); const k = await credential(p);
    const row = (await owner.query("SELECT secret_hash FROM auth_credentials WHERE id=$1", [k.id])).rows[0];
    const secret = k.token.split(".")[2]!;
    expect(row.secret_hash).not.toContain(secret);
    expect(row.secret_hash).toMatch(/^[0-9a-f]{64}$/);
    const listing = JSON.stringify((await as(OWN, "GET", "/v1/credentials")).json());
    expect(listing).not.toContain(secret);
    expect(listing).not.toContain("secret_hash");
  });

  it("refuses a wrong secret, a made-up credential and another company's credential the same way", async () => {
    const p = await identity(); const k = await credential(p);
    const [t, id, secret] = k.token.slice(4).split(".") as [string, string, string];
    const wrong = `cmk_${t}.${id}.${"A".repeat(43)}`;
    const missing = `cmk_${t}.00000000-0000-0000-0000-000000000000.${secret}`;
    const otherCompany = `cmk_${B}.${id}.${secret}`;
    const bodies = [];
    for (const bad of [wrong, missing, otherCompany, "cmk_garbage"]) {
      const r = await withToken(bad, "GET", "/v1/projects");
      expect(r.statusCode).toBe(401);
      bodies.push(r.json().detail + r.json().title);
    }
    expect(new Set(bodies).size).toBe(1);
  });

  it("stops working the moment it is revoked, and revoking twice keeps the first time", async () => {
    const p = await identity(); const k = await credential(p);
    expect((await withToken(k.token, "GET", "/v1/projects")).statusCode).toBe(200);
    const first = await as(OWN, "POST", `/v1/credentials/${k.id}/revoke`);
    expect(first.statusCode).toBe(200);
    expect((await withToken(k.token, "GET", "/v1/projects")).statusCode).toBe(401);
    const second = await as(OWN, "POST", `/v1/credentials/${k.id}/revoke`);
    expect(second.json().revoked_at).toBe(first.json().revoked_at);
  });

  it("stops working when it expires", async () => {
    const p = await identity(); const k = await credential(p, { days: 1 });
    await owner.query("UPDATE auth_credentials SET created_at = now() - interval '3 days', expires_at = now() - interval '1 minute' WHERE id=$1", [k.id]);
    expect((await withToken(k.token, "GET", "/v1/projects")).statusCode).toBe(401);
    const state = (await as(OWN, "GET", "/v1/credentials")).json().credentials.find((c: { id: string }) => c.id === k.id).state;
    expect(state).toBe("expired");
  });

  it("disabling an identity ends every credential it has, at once", async () => {
    const p = await identity(); const k1 = await credential(p), k2 = await credential(p, { label: "second" });
    const r = await as(OWN, "POST", `/v1/service-identities/${p}/disable`);
    expect(r.json().credentials_revoked).toBe(2);
    for (const k of [k1, k2]) expect((await withToken(k.token, "GET", "/v1/projects")).statusCode).toBe(401);
    expect((await credential(p)).http).toBe(409);
  });

  it("a member made inactive after the credential was issued loses it without any revoke", async () => {
    const p = await identity(); const k = await credential(p);
    await owner.query("UPDATE members SET status='disabled' WHERE principal_id=$1", [p]);
    expect((await withToken(k.token, "GET", "/v1/projects")).statusCode).toBe(401);
  });

  it("only an owner can create identities, issue, list, revoke or disable", async () => {
    const p = await identity(); const k = await credential(p);
    expect((await as(DIR, "POST", "/v1/service-identities", {})).statusCode).toBe(403);
    expect((await as(DIR, "POST", `/v1/service-identities/${p}/credentials`, { label: "x" })).statusCode).toBe(403);
    expect((await as(DIR, "GET", "/v1/credentials")).statusCode).toBe(403);
    expect((await as(DIR, "POST", `/v1/credentials/${k.id}/revoke`)).statusCode).toBe(403);
    expect((await as(DIR, "POST", `/v1/service-identities/${p}/disable`)).statusCode).toBe(403);
  });

  it("a service credential can neither issue credentials nor decide anything", async () => {
    const p = await identity(); const k = await credential(p);
    expect((await withToken(k.token, "POST", "/v1/service-identities", {})).statusCode).toBe(403);
    expect((await withToken(k.token, "POST", `/v1/service-identities/${p}/credentials`, { label: "mine" })).statusCode).toBe(403);
    // Well-formed requests, so it is the role that refuses them and not the shape.
    const actor = (await as(OWN, "POST", "/v1/actors", { identity_type: "synthetic", name: "S" })).json().id;
    expect((await withToken(k.token, "POST", "/v1/rights", { subject: { kind: "actor", id: actor }, source: "licence", purposes: ["internal_review"] })).statusCode).toBe(403);
    expect((await withToken(k.token, "POST", "/v1/approvals", { subject_version_id: actor, hash: "x", decision: "APPROVED" })).statusCode).toBe(403);
    expect((await owner.query("SELECT count(*)::int AS n FROM rights_records WHERE tenant_id=$1", [A])).rows[0].n).toBe(0);
  });

  it("will not issue a credential for a person", async () => {
    const r = await as(OWN, "POST", `/v1/service-identities/${DIR}/credentials`, { label: "sneaky" });
    expect(r.statusCode).toBe(404);
    expect((await owner.query("SELECT count(*)::int AS n FROM auth_credentials WHERE principal_id=$1", [DIR])).rows[0].n).toBe(0);
  });

  it("will not let another company's owner see, issue for or revoke these", async () => {
    const p = await identity(); const k = await credential(p);
    expect((await as(OB, "POST", `/v1/service-identities/${p}/credentials`, { label: "x" }, B)).statusCode).toBe(404);
    expect((await as(OB, "POST", `/v1/credentials/${k.id}/revoke`, undefined, B)).statusCode).toBe(404);
    expect((await as(OB, "GET", "/v1/credentials", undefined, B)).json().credentials).toEqual([]);
    expect((await withToken(k.token, "GET", "/v1/projects")).statusCode).toBe(200);
  });

  it("accepts the Bearer scheme in any letter case, and still refuses a changed secret", async () => {
    const p = await identity(); const k = await credential(p);
    for (const scheme of ["bearer", "BEARER", "Bearer"]) {
      const r = await srv.inject({ method: "GET", url: "/v1/projects", headers: { authorization: `${scheme} ${k.token}` } });
      expect(r.statusCode).toBe(200);
    }
    const swapped = k.token.slice(0, -1) + (k.token.endsWith("A") ? "B" : "A");
    expect((await srv.inject({ method: "GET", url: "/v1/projects", headers: { authorization: `bearer ${swapped}` } })).statusCode).toBe(401);
  });

  it("refuses a credential that ran out while the request waited for the database", async () => {
    const p = await identity(); const k = await credential(p);
    await owner.query("UPDATE auth_credentials SET created_at = now() - interval '1 day', expires_at = now() + interval '1500 milliseconds' WHERE id=$1", [k.id]);
    const one = new pg.Pool({ connectionString: process.env.TEST_APP_URL ?? "postgres://cinemind_app@%2Ftmp:54329/cinemind_test", max: 1 });
    try {
      const held = await one.connect();               // the only connection is busy...
      const waiting = sessionForCredential(one, `Bearer ${k.token}`); // ...so this request queues, having arrived while the credential was still good
      await new Promise((r) => setTimeout(r, 2200));
      held.release();
      expect(await waiting).toBeNull();
    } finally { await one.end(); }
  });

  it("checks the label and the lifetime", async () => {
    const p = await identity();
    expect((await as(OWN, "POST", `/v1/service-identities/${p}/credentials`, { label: "  " })).statusCode).toBe(422);
    expect((await as(OWN, "POST", `/v1/service-identities/${p}/credentials`, { label: "x", days: 0 })).statusCode).toBe(422);
    expect((await as(OWN, "POST", `/v1/service-identities/${p}/credentials`, { label: "x", days: 366 })).statusCode).toBe(422);
    expect((await as(OWN, "POST", `/v1/service-identities/${p}/credentials`, { label: "x", days: 1.5 })).statusCode).toBe(422);
  });

  it("the database itself refuses a service owner, and an edit to a credential's secret or expiry", async () => {
    await expect(owner.query("INSERT INTO members(tenant_id,principal_id,role,is_service) VALUES($1,gen_random_uuid(),'owner',true)", [A])).rejects.toThrow();
    const p = await identity(); const k = await credential(p);
    await expect(app.query("SELECT set_config('app.tenant_id',$1,false)", [A]).then(() => app.query("UPDATE auth_credentials SET expires_at = expires_at + interval '10 years' WHERE id=$1", [k.id]))).rejects.toThrow(/permission denied/);
  });

  it("test sign-in still works only when switched on, and never in production", async () => {
    const off = await buildServer({ pool: app, storage: new FsStorage(mkdtempSync(join(tmpdir(), "cm-auth-off-"))) });
    expect((await off.inject({ method: "GET", url: "/v1/projects", headers: test(OWN) })).statusCode).toBe(401);
    await off.close();
    const prev = process.env.NODE_ENV; process.env.NODE_ENV = "production";
    try { await expect(buildServer({ pool: app, allowTestSessions: true })).rejects.toThrow(/disabled in production/); } finally { process.env.NODE_ENV = prev; }
  });
});
