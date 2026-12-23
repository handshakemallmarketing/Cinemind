import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { INTERNAL, isCleared } from "../src/rights";
import { withTenant } from "../../../packages/db/src/withTenant";
import { assetVersion } from "./helpers-cast";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>;
let A: string, B: string;
const PA = "00000000-0000-0000-0000-0000000000a1", PE = "00000000-0000-0000-0000-0000000000e1", PB = "00000000-0000-0000-0000-0000000000b1";
const ha = () => ({ authorization: `Bearer test:${A}:${PA}` });
const he = () => ({ authorization: `Bearer test:${A}:${PE}` });
const hb = () => ({ authorization: `Bearer test:${B}:${PB}` });

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner'),($1,$3,'editor'),($4,$5,'owner')", [A, PA, PE, B, PB]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

const grant = (av: string, extra: object = {}, h = ha()) => srv.inject({ method: "POST", url: "/v1/rights", headers: h, payload: { subject: { kind: "asset_version", id: av }, source: "test licence", purposes: ["internal_review", "live_generation"], ...extra } });
const cleared = (av: string, now: Date) => withTenant(app, A, (c) => isCleared(c, { kind: "asset_version", id: av }, now, null, INTERNAL));

describe("rights records", () => {
  it("a record is valid from its start and not at its end", async () => {
    const av = await assetVersion(owner, A);
    const start = new Date(Date.now() + 60_000), end = new Date(Date.now() + 120_000);
    expect((await grant(av, { term_start: start.toISOString(), term_end: end.toISOString() })).statusCode).toBe(201);
    expect(await cleared(av, new Date(start.getTime() - 1))).toBe(false);
    expect(await cleared(av, start)).toBe(true);
    expect(await cleared(av, new Date(end.getTime() - 1))).toBe(true);
    expect(await cleared(av, end)).toBe(false);
  });
  it("a record with no end stays valid", async () => {
    const av = await assetVersion(owner, A);
    await grant(av);
    expect(await cleared(av, new Date(Date.now() + 1e11))).toBe(true);
  });
  it("a revoked record is not valid", async () => {
    const av = await assetVersion(owner, A);
    const id = (await grant(av)).json().id;
    await owner.query("INSERT INTO rights_events(tenant_id, rights_id, kind, reason) VALUES ($1,$2,'REVOKED','t')", [A, id]);
    expect(await cleared(av, new Date())).toBe(false);
  });
  it("a record naming both or neither subject is refused with 422", async () => {
    const av = await assetVersion(owner, A);
    expect((await srv.inject({ method: "POST", url: "/v1/rights", headers: ha(), payload: { source: "x", purposes: ["internal_review", "live_generation"] } })).statusCode).toBe(422);
    expect((await srv.inject({ method: "POST", url: "/v1/rights", headers: ha(), payload: { source: "x", purposes: ["internal_review", "live_generation"], subject: { kind: "nope", id: av } } })).statusCode).toBe(422);
  });
  it("term_end before term_start is refused with 422", async () => {
    const av = await assetVersion(owner, A);
    const r = await grant(av, { term_start: "2030-01-02T00:00:00Z", term_end: "2030-01-01T00:00:00Z" });
    expect(r.statusCode).toBe(422);
  });
  it("a subject in another tenant is a 404 and writes nothing", async () => {
    const other = await assetVersion(owner, B);
    expect((await grant(other)).statusCode).toBe(404);
    expect((await owner.query("SELECT count(*)::int n FROM rights_records WHERE asset_version_id=$1", [other])).rows[0].n).toBe(0);
  });
  it("an editor cannot create rights (403) but can read them", async () => {
    const av = await assetVersion(owner, A);
    expect((await grant(av, {}, he())).statusCode).toBe(403);
    await grant(av);
    const r = await srv.inject({ method: "GET", url: `/v1/asset-versions/${av}/rights`, headers: he() });
    expect(r.statusCode).toBe(200);
    expect(r.json()[0].valid).toBe(true);
    expect((await srv.inject({ method: "GET", url: `/v1/asset-versions/${av}/rights`, headers: hb() })).json()).toEqual([]);
  });
});
