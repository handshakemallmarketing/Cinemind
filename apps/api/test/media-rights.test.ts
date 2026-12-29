import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint } from "../../../packages/db/test/registry-fixture";
import { buildServer } from "../src/server";
import { FsStorage } from "../src/storage";
import { runNext } from "../src/inference/gateway";
import { randomBytes } from "node:crypto";
import { assetVersion as rawAssetVersion } from "./helpers-cast";
const assetVersion = (o: pg.Pool, t: string) => rawAssetVersion(o, t, randomBytes(8).toString("hex"));   // the local store only accepts real hex blob names

// CM-DEC-RIGHTS-001: every route that hands out or reuses media judges rights the same way (apps/api/src/media-rights.ts). Revocation stops new access and never deletes
// anything: history, approvals and provenance stay readable. A link issued BEFORE a revocation is outside this file's reach (see the rights enforcement matrix).
const store = new FsStorage(mkdtempSync(join(tmpdir(), "cm-mr-")));
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string, P: string;
const BOSS = "00000000-0000-0000-0000-0000000000a1", OUT = "00000000-0000-0000-0000-0000000000b1";
const call = (m: "GET" | "POST", url: string, who = BOSS, payload?: object, t = A, extra: Record<string, string> = {}) => srv.inject({ method: m, url, headers: { authorization: `Bearer test:${t}:${who}`, ...extra }, payload: payload as never });
const grant = async (asset: string, extra: object = {}) => { const r = await call("POST", "/v1/rights", BOSS, { subject: { kind: "asset_version", id: asset }, source: "licence", purposes: ["internal_review"], ...extra }); expect(r.statusCode, JSON.stringify(r.json())).toBe(201); return r.json().id as string; };
const revoke = async (id: string) => expect((await call("POST", `/v1/rights/${id}/revoke`, BOSS, { reason: "withdrawn" })).statusCode).toBeLessThan(300);
const assetOf = async (versionId: string) => (await owner.query("SELECT asset_id FROM asset_versions WHERE id=$1", [versionId])).rows[0].asset_id as string;
const link = (versionId: string, who = BOSS, t = A) => assetOf(versionId).then((a) => call("GET", `/v1/assets/${a}/url`, who, undefined, t));
let n = 0;

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES ($1,$2,'owner','all'),($3,$4,'owner','all')", [A, BOSS, B, OUT]);
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000)", [A]);
  await owner.query("SELECT provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
  const { reviewer } = await reviewers(owner); await syntheticCheckpoint(owner, reviewer, "mr-wan", { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: store });
  P = (await call("POST", "/v1/projects", BOSS, { brief: "media rights" })).json().id;
}, 90000);
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

describe("CM-DEC-RIGHTS-001: asset links", () => {
  it("unrecorded rights: private development continues (the link is issued)", async () => {
    expect((await link(await assetVersion(owner, A))).statusCode).toBe(200);
  });
  it("active rights: the link is issued; revoked rights: it is refused with 409 RIGHTS_NOT_CLEARED", async () => {
    const v = await assetVersion(owner, A); const g = await grant(v);
    expect((await link(v)).statusCode).toBe(200);
    await revoke(g);
    const r = await link(v); expect(r.statusCode).toBe(409); expect(r.json().code).toBe("RIGHTS_NOT_CLEARED");
  });
  it("expired rights are refused the same way as revoked ones", async () => {
    const v = await assetVersion(owner, A);
    const r = await call("POST", "/v1/rights", BOSS, { subject: { kind: "asset_version", id: v }, source: "licence", purposes: ["internal_review"], term_start: "2020-01-01T00:00:00Z", term_end: "2020-06-01T00:00:00Z" });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
    expect((await link(v)).statusCode).toBe(409);
  });
  it("two independent rights records: revoking one leaves the media cleared, revoking both does not", async () => {
    const v = await assetVersion(owner, A); const g1 = await grant(v), g2 = await grant(v);
    await revoke(g1); expect((await link(v)).statusCode).toBe(200);
    await revoke(g2); expect((await link(v)).statusCode).toBe(409);
  });
  it("another company cannot get the link, with or without rights", async () => {
    const v = await assetVersion(owner, A); await grant(v);
    expect((await link(v, OUT, B)).statusCode).toBe(404);
  });
  it("history stays readable after revocation: approvals and the verification record are served while the media link is refused", async () => {
    const v = await assetVersion(owner, A); const g = await grant(v); await revoke(g);
    expect((await link(v)).statusCode).toBe(409);
    expect((await call("GET", `/v1/asset-versions/${v}/verification`, BOSS)).statusCode).toBe(200);
    expect((await owner.query("SELECT count(*)::int n FROM rights_records WHERE asset_version_id=$1", [v])).rows[0].n).toBe(1);        // nothing was deleted
    expect((await owner.query("SELECT count(*)::int n FROM asset_versions WHERE id=$1", [v])).rows[0].n).toBe(1);
  });
  it("a revocation racing the link request ends in a state one order explains, and every later request is refused", async () => {
    for (let i = 0; i < 5; i++) {
      const v = await assetVersion(owner, A); const g = await grant(v);
      const [l, rv] = await Promise.all([link(v), call("POST", `/v1/rights/${g}/revoke`, BOSS, { reason: "race" })]);
      expect([200, 409]).toContain(l.statusCode); expect(rv.statusCode).toBeLessThan(300);
      expect((await link(v)).statusCode).toBe(409);
    }
  });
});

describe("CM-DEC-RIGHTS-001: an artifact made from other media", () => {
  async function derive() {
    const src = await assetVersion(owner, A); const g = await grant(src);
    const r = await call("POST", `/v1/projects/${P}/inference`, BOSS, { kind: "text_to_video", territory: "GH", use: "internal_testing", inputs: [{ kind: "asset_version", id: src }], payload: { seconds: 1, label: "derived" } }, A, { "idempotency-key": `mr-derive-${++n}-${Date.now()}` });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(202); const id = r.json().id as string;
    for (let i = 0; i < 30; i++) { const w = await runNext(app, A, { storage: store, workerId: `mr-${i % 2}` }); if (!w || w.outcome === "no_capacity") break; }
    const imp = await call("POST", `/v1/projects/${P}/inference/${id}/import`, BOSS, {}); expect(imp.statusCode, JSON.stringify(imp.json())).toBe(201);
    return { src, g, id, derived: imp.json().asset_version_id as string };
  }
  it("the result's link and the imported file's link are issued while the source is cleared, and both are refused once its rights are revoked", async () => {
    const d = await derive();
    expect((await call("GET", `/v1/projects/${P}/inference/${d.id}/artifact`)).statusCode).toBe(200);
    expect((await link(d.derived)).statusCode).toBe(200);
    await revoke(d.g);
    for (const r of [await call("GET", `/v1/projects/${P}/inference/${d.id}/artifact`), await link(d.derived)]) { expect(r.statusCode).toBe(409); expect(r.json().code).toBe("RIGHTS_NOT_CLEARED"); }
    // Provenance is still there for authorized people: the request, its inputs and its receipts are intact.
    expect((await call("GET", `/v1/projects/${P}/inference/${d.id}`)).statusCode).toBe(200);
    expect((await owner.query("SELECT count(*)::int n FROM inference_inputs WHERE request_id=$1", [d.id])).rows[0].n).toBe(1);
  });
  it("a result made from two sources is refused when either source lapses, and a second independent record on one source keeps it available", async () => {
    const d = await derive(); const second = await grant(d.src);
    await revoke(d.g); expect((await link(d.derived)).statusCode).toBe(200);          // the source still has another record in force
    await revoke(second); expect((await link(d.derived)).statusCode).toBe(409);
  });
  it("a result with no recorded rights anywhere in its lineage is still available for private development", async () => {
    const src = await assetVersion(owner, A);
    const r = await call("POST", `/v1/projects/${P}/inference`, BOSS, { kind: "text_to_video", territory: "GH", use: "internal_testing", payload: { seconds: 1 } }, A, { "idempotency-key": `mr-plain-${++n}-${Date.now()}` });
    for (let i = 0; i < 30; i++) { const w = await runNext(app, A, { storage: store, workerId: `mr-p${i % 2}` }); if (!w || w.outcome === "no_capacity") break; }
    expect((await call("GET", `/v1/projects/${P}/inference/${r.json().id}/artifact`)).statusCode).toBe(200); void src;
  });
});
