import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { FsStorage } from "../src/storage";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { FakeProvider, ISSUER } from "./helpers-oidc";

// Each company decides whether its owners and directors need a second sign-in step. It is on unless an owner switches it off.
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, idp: FakeProvider, A: string, B: string;
const ORIGIN = "https://studio.test.invalid", CSRF = { "x-cinemind-request": "1", origin: ORIGIN };
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('Company A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('Company B') RETURNING id")).rows[0].id;
  idp = new FakeProvider();
  srv = await buildServer({ pool: app, storage: new FsStorage(mkdtempSync(join(tmpdir(), "cm-sf-"))), oidc: idp.oidc(), appOrigin: ORIGIN });
});
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

const hit = (cookie: string, method: "GET" | "POST", url: string, payload?: object) =>
  srv.inject({ method, url, headers: { cookie, ...(method === "GET" ? {} : CSRF) }, payload });
const principalOf = async (sub: string) => (await owner.query("SELECT principal_id FROM person_identities WHERE issuer=$1 AND subject=$2", [ISSUER, sub])).rows[0]?.principal_id as string;
async function member(sub: string, tenant: string, role: "owner" | "director" | "editor", amr?: string[]) {
  await idp.signIn(srv, { sub, email: `${sub}@example.test`, amr });
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [tenant, await principalOf(sub), role, role === "editor" ? "assigned" : "all"]);
  return { cookie: (await idp.signIn(srv, { sub, email: `${sub}@example.test`, amr })).cookie, p: await principalOf(sub) };
}
const set = (cookie: string, required: boolean) => hit(cookie, "POST", "/v1/security/second-factor", { required });

describe("the second sign-in step is each company's choice", () => {
  it("is required by default, with or without a stored setting", async () => {
    const o = await member("sf-default-owner", A, "owner");
    expect((await hit(o.cookie, "GET", "/v1/security/second-factor")).json()).toMatchObject({ required: true, can_change: true, session_has_second_factor: true });
    expect(Number((await owner.query("SELECT count(*) n FROM tenant_features WHERE tenant_id=$1", [A])).rows[0].n)).toBe(0);
    const weak = await member("sf-default-weak", A, "owner", ["pwd"]);
    expect((await hit(weak.cookie, "GET", "/v1/projects")).json().code).toBe("SECOND_FACTOR_REQUIRED");
  });

  it("lets an owner switch it off for their company, after which owners and directors without a second step get in", async () => {
    const o = await member("sf-off-owner", A, "owner");
    const weakOwner = await member("sf-off-weak-owner", A, "owner", ["pwd"]);
    const weakDir = await member("sf-off-weak-dir", A, "director", ["pwd"]);
    expect((await hit(weakDir.cookie, "GET", "/v1/projects")).statusCode).toBe(403);
    const r = await set(o.cookie, false);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ required: false });
    expect((await hit(weakOwner.cookie, "GET", "/v1/projects")).statusCode).toBe(200);
    expect((await hit(weakDir.cookie, "GET", "/v1/projects")).statusCode).toBe(200);
    const me = (await hit(weakOwner.cookie, "GET", "/v1/me")).json();
    expect(me.companies.find((c: { tenant_id: string }) => c.tenant_id === A)).toMatchObject({ needs_second_factor: false });
  });

  it("applies to that company only", async () => {
    const x = await member("sf-two-co", A, "owner", ["pwd"]);
    await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner')", [B, x.p]);
    const fresh = (await idp.signIn(srv, { sub: "sf-two-co", email: "sf-two-co@example.test", amr: ["pwd"] })).cookie;
    const cs = (await hit(fresh, "GET", "/v1/me")).json().companies as { tenant_id: string; needs_second_factor: boolean }[];
    expect(cs.find((c) => c.tenant_id === A)!.needs_second_factor).toBe(false);
    expect(cs.find((c) => c.tenant_id === B)!.needs_second_factor).toBe(true);
    const swChoose = await hit(fresh, "POST", "/v1/auth/active-company", { tenant_id: B });
    expect(swChoose.json().code).toBe("SECOND_FACTOR_REQUIRED");
    // The lookup itself only ever answers about the asking person's own companies.
    const rows = (await owner.query("SELECT tenant_id FROM cm_second_factor_waived_for($1)", [x.p])).rows.map((r) => r.tenant_id);
    expect(rows).toEqual([A]);
  });

  it("can be changed and read only by an owner", async () => {
    const dir = await member("sf-role-dir", A, "director");
    const ed = await member("sf-role-ed", A, "editor");
    for (const who of [dir, ed]) {
      expect((await set(who.cookie, false)).statusCode).toBe(403);
      expect((await hit(who.cookie, "GET", "/v1/security/second-factor")).statusCode).toBe(403);
    }
    const o = await member("sf-role-owner", A, "owner");
    expect((await hit(o.cookie, "POST", "/v1/security/second-factor", { required: "no" })).statusCode).toBe(422);
  });

  it("will not be switched back on by someone signed in without a second step, who would lock themselves out", async () => {
    const strong = await member("sf-back-strong", A, "owner");
    const weak = await member("sf-back-weak", A, "owner", ["pwd"]);
    expect((await set(strong.cookie, false)).statusCode).toBe(200);
    const refused = await set(weak.cookie, true);
    expect(refused.statusCode).toBe(409);
    expect(refused.json().code).toBe("SECOND_FACTOR_REQUIRED");
    expect((await hit(weak.cookie, "GET", "/v1/security/second-factor")).json()).toMatchObject({ required: false, session_has_second_factor: false });
    const on = await set(strong.cookie, true);
    expect(on.statusCode).toBe(200);
    expect((await hit(weak.cookie, "GET", "/v1/projects")).json().code).toBe("SECOND_FACTOR_REQUIRED");
  });

  it("does not affect editors, who never needed it, and does not let a company start without one", async () => {
    const ed = await member("sf-ed-weak", A, "editor", ["pwd"]);
    expect((await hit(ed.cookie, "GET", "/v1/projects")).statusCode).toBe(200);
    const founder = await idp.signIn(srv, { sub: "sf-founder-weak", email: "sf-founder-weak@example.test", amr: ["pwd"] });
    const made = await hit(founder.cookie, "POST", "/v1/companies", { name: "No Second Step Co" });
    expect(made.json().code).toBe("SECOND_FACTOR_REQUIRED");
  });
});
