import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { assetVersion } from "./helpers-cast";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>;
let A: string;
const PA = "00000000-0000-0000-0000-0000000000a1";
const h = () => ({ authorization: `Bearer test:${A}:${PA}` });
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner')", [A, PA]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

const post = (url: string, payload: object = {}) => srv.inject({ method: "POST", url, headers: h(), payload });
const grant = async (av: string) => (await post("/v1/rights", { subject: { kind: "asset_version", id: av }, source: "licence" })).json().id as string;
const lapse = (rid: string) => owner.query("UPDATE rights_records SET term_start = now() - interval '2 days', term_end = now() - interval '1 second' WHERE id=$1", [rid]);
const approve = async (v: string) => (await post("/v1/approvals", { subject_version_id: v, hash: (await owner.query("SELECT hash FROM artifact_versions WHERE id=$1", [v])).rows[0].hash, decision: "APPROVED" }));
const events = async (ap: string) => (await owner.query("SELECT kind, reason FROM approval_events WHERE approval_id=$1", [ap])).rows;
async function world() {
  const actor = (await post("/v1/actors", { identity_type: "synthetic", name: "S" })).json().id;
  const p = (await post("/v1/projects", { brief: "p" })).json().id;
  const sc = (await post(`/v1/projects/${p}/scenes`, { position: 1 })).json().id;
  const cid = (await post(`/v1/projects/${p}/characters`, { actor_id: actor, role_name: "K" })).json().id as string;
  const dna = async (refs: string[], base: number) => (await post(`/v1/characters/${cid}/dna-versions`, { base_version: base, manifest: { base }, reference_asset_version_ids: refs })).json().version_id as string;
  const shot = async (from?: string) => {
    const s = (await post(`/v1/scenes/${sc}/shots`, { duration_frames: 24 })).json();
    const v = (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1", [s.shot_id])).rows[0].id as string;
    if (from) await post("/v1/dependencies", { from, to: v, edge_type: "uses", reason: "t" });
    return v;
  };
  return { dna, shot };
}

describe("review fixes for rights", () => {
  it("replacing an expiring image protects the shot (old DNA versions do not stale it)", async () => {
    const w = await world();
    const x = await assetVersion(owner, A), y = await assetVersion(owner, A);
    const gx = await grant(x); await grant(y);
    const d1 = await w.dna([x], 0); const s = await w.shot(d1);
    const d2 = await w.dna([y], 1);
    const aD2 = (await approve(d2)).json().id, aS = (await approve(s)).json().id;
    await post(`/v1/rights/${gx}/revoke`, { reason: "x" });
    expect(await events(aS)).toEqual([]);
    expect(await events(aD2)).toEqual([]);
    await lapse(gx);
    await post("/v1/rights/sweep");
    expect(await events(aS)).toEqual([]);
  });
  it("sweep reaches a shot whose DNA was never approved", async () => {
    const w = await world();
    const x = await assetVersion(owner, A); const gx = await grant(x);
    const d = await w.dna([x], 0); const s = await w.shot(d);
    const aS = (await approve(s)).json().id;
    await lapse(gx);
    expect((await post("/v1/rights/sweep")).json().staled).toBe(1);
    expect((await events(aS))[0].reason).toBe("rights expired");
  });
  it("a lapsed approval can be revoked, and a new grant does not bring it back", async () => {
    const w = await world();
    const x = await assetVersion(owner, A); const gx = await grant(x);
    const d = await w.dna([x], 0);
    const ap = (await approve(d)).json().id;
    await lapse(gx);
    await grant(x);
    const list = (await srv.inject({ method: "GET", url: `/v1/artifact-versions/${d}/approvals`, headers: h() })).json();
    expect(list.find((r: any) => r.id === ap).current).toBe(false);
    const w2 = await world();
    const x2 = await assetVersion(owner, A); const g2 = await grant(x2);
    const d2 = await w2.dna([x2], 0);
    const ap2 = (await approve(d2)).json().id;
    await lapse(g2);
    expect((await post(`/v1/approvals/${ap2}/revoke`, { reason: "withdrawn" })).statusCode).toBe(200);
  });
  it("a shot cannot be approved on top of DNA whose rights are gone", async () => {
    const w = await world();
    const x = await assetVersion(owner, A); const gx = await grant(x);
    const d = await w.dna([x], 0); const s = await w.shot(d);
    await approve(d); await approve(s);
    await post(`/v1/rights/${gx}/revoke`, { reason: "x" });
    const again = await approve(s);
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe("RIGHTS_NOT_CLEARED");
  });
  it("a past term_end with no start is 422, not 500", async () => {
    const x = await assetVersion(owner, A);
    const r = await post("/v1/rights", { subject: { kind: "asset_version", id: x }, source: "l", term_end: "2000-01-01T00:00:00Z" });
    expect(r.statusCode).toBe(422);
  });
});
