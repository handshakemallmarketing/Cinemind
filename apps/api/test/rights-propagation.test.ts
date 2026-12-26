import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { assetVersion } from "./helpers-cast";
import { manifestOf } from "./dna-fixture";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>;
let A: string;
const PA = "00000000-0000-0000-0000-0000000000a1", PE = "00000000-0000-0000-0000-0000000000e1";
const h = () => ({ authorization: `Bearer test:${A}:${PA}` });
const he = () => ({ authorization: `Bearer test:${A}:${PE}` });

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner'),($1,$3,'editor')", [A, PA, PE]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

const grant = async (av: string) => (await srv.inject({ method: "POST", url: "/v1/rights", headers: h(), payload: { subject: { kind: "asset_version", id: av }, source: "licence", purposes: ["internal_review", "live_generation"] } })).json().id as string;
const hashOf = async (v: string) => (await owner.query("SELECT hash FROM artifact_versions WHERE id=$1", [v])).rows[0].hash;
const approve = async (v: string) => (await srv.inject({ method: "POST", url: "/v1/approvals", headers: h(), payload: { subject_version_id: v, hash: await hashOf(v), decision: "APPROVED" } })).json().id as string;
const events = async (ap: string) => (await owner.query("SELECT kind, reason FROM approval_events WHERE approval_id=$1", [ap])).rows;

async function world(actorBody: object = { identity_type: "synthetic", name: "S" }) {
  const actor = (await srv.inject({ method: "POST", url: "/v1/actors", headers: h(), payload: actorBody })).json().id;
  const p = (await srv.inject({ method: "POST", url: "/v1/projects", headers: h(), payload: { brief: "p" } })).json().id;
  const sc = (await srv.inject({ method: "POST", url: `/v1/projects/${p}/scenes`, headers: h(), payload: { position: 1 } })).json().id;
  const character = async () => (await srv.inject({ method: "POST", url: `/v1/projects/${p}/characters`, headers: h(), payload: { actor_id: actor, role_name: "K" } })).json().id as string;
  const dna = async (cid: string, refs: string[], base = 0) => (await srv.inject({ method: "POST", url: `/v1/characters/${cid}/dna-versions`, headers: h(), payload: { base_version: base, manifest: manifestOf(refs, base), reference_asset_version_ids: refs } })).json().version_id as string;
  const shot = async (dnaVersion?: string) => {
    const s = (await srv.inject({ method: "POST", url: `/v1/scenes/${sc}/shots`, headers: h(), payload: { duration_frames: 24 } })).json();
    const v = (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1", [s.shot_id])).rows[0].id as string;
    if (dnaVersion) await srv.inject({ method: "POST", url: "/v1/dependencies", headers: h(), payload: { from: dnaVersion, to: v, edge_type: "uses", reason: "t" } });
    return v;
  };
  return { actor, p, character, dna, shot };
}

describe("rights revocation reaches the work built on it", () => {
  it("stales the DNA approval and the linked approved shot, and nothing unrelated", async () => {
    const w = await world();
    const r1 = await assetVersion(owner, A), r2 = await assetVersion(owner, A);
    const g1 = await grant(r1); await grant(r2);
    const c1 = await w.character(), c2 = await w.character();
    const d1 = await w.dna(c1, [r1]), d2 = await w.dna(c2, [r2]);
    const s1 = await w.shot(d1), s2 = await w.shot(d2);
    const aD1 = await approve(d1), aS1 = await approve(s1), aD2 = await approve(d2), aS2 = await approve(s2);
    const res = await srv.inject({ method: "POST", url: `/v1/rights/${g1}/revoke`, headers: h(), payload: { reason: "licence withdrawn" } });
    expect(res.statusCode).toBe(200);
    expect(res.json().staled).toBe(2);
    expect((await events(aD1))[0]).toEqual({ kind: "STALE", reason: "rights revoked" });
    expect((await events(aS1))[0]).toEqual({ kind: "STALE", reason: "rights revoked" });
    expect(await events(aD2)).toEqual([]);
    expect(await events(aS2)).toEqual([]);
  });
  it("revoking one of two valid records for the same asset changes nothing", async () => {
    const w = await world();
    const r = await assetVersion(owner, A);
    const g1 = await grant(r); await grant(r);
    const d = await w.dna(await w.character(), [r]);
    const ap = await approve(d);
    const res = await srv.inject({ method: "POST", url: `/v1/rights/${g1}/revoke`, headers: h(), payload: { reason: "x" } });
    expect(res.json().staled).toBe(0);
    expect(await events(ap)).toEqual([]);
  });
  it("revoking an actor's rights reaches every character and version of that actor", async () => {
    const w = await world({ identity_type: "licensed", name: "L", rights: { source: "contract", purposes: ["internal_review", "live_generation"] } });
    const r = await assetVersion(owner, A); await grant(r);
    const dnaA = await w.dna(await w.character(), [r]), dnaB = await w.dna(await w.character(), [r]);
    const sh = await w.shot(dnaA);
    const aps = [await approve(dnaA), await approve(dnaB), await approve(sh)];
    const rid = (await owner.query("SELECT id FROM rights_records WHERE actor_id=$1", [w.actor])).rows[0].id;
    expect((await srv.inject({ method: "POST", url: `/v1/rights/${rid}/revoke`, headers: h(), payload: { reason: "x" } })).json().staled).toBe(3);
    for (const ap of aps) expect((await events(ap)).length).toBe(1);
  });
  it("the impact report before revoking lists exactly the versions that then go stale", async () => {
    const w = await world();
    const r = await assetVersion(owner, A); const g = await grant(r);
    const d = await w.dna(await w.character(), [r]);
    const s = await w.shot(d);
    const unrelated = await w.shot();
    await approve(d); await approve(s); await approve(unrelated);
    const rep = (await srv.inject({ method: "GET", url: `/v1/rights/${g}/impact`, headers: h() })).json();
    const predicted = rep.versions.filter((v: any) => v.hasCurrentApproval).map((v: any) => v.versionId).sort();
    await srv.inject({ method: "POST", url: `/v1/rights/${g}/revoke`, headers: h(), payload: { reason: "x" } });
    const went = (await owner.query(
      "SELECT DISTINCT a.subject_version_id id FROM approval_events e JOIN approvals a ON a.id=e.approval_id WHERE a.subject_version_id = ANY($1)", [[d, s, unrelated]])).rows.map((r) => r.id).sort();
    expect(went).toEqual(predicted);
    expect(went).not.toContain(unrelated);
  });
  it("revoking twice is 409 with no extra events; an editor gets 403", async () => {
    const w = await world();
    const r = await assetVersion(owner, A); const g = await grant(r);
    const ap = await approve(await w.dna(await w.character(), [r]));
    expect((await srv.inject({ method: "POST", url: `/v1/rights/${g}/revoke`, headers: he(), payload: { reason: "x" } })).statusCode).toBe(403);
    expect((await srv.inject({ method: "POST", url: `/v1/rights/${g}/revoke`, headers: h(), payload: { reason: "x" } })).statusCode).toBe(200);
    expect((await srv.inject({ method: "POST", url: `/v1/rights/${g}/revoke`, headers: h(), payload: { reason: "x" } })).statusCode).toBe(409);
    expect((await events(ap)).length).toBe(1);
  });
  it("sweep stales approvals whose term has ended, and running it twice adds nothing", async () => {
    const w = await world();
    const r = await assetVersion(owner, A); const g = await grant(r);
    const d = await w.dna(await w.character(), [r]);
    const s = await w.shot(d);
    const aD = await approve(d), aS = await approve(s);
    await owner.query("UPDATE rights_records SET term_start = now() - interval '2 days', term_end = now() - interval '1 second' WHERE id=$1", [g]);
    const first = await srv.inject({ method: "POST", url: "/v1/rights/sweep", headers: h() });
    expect(first.json().staled).toBeGreaterThanOrEqual(2);
    expect((await events(aD))[0].reason).toBe("rights expired");
    expect((await events(aS))[0].reason).toBe("rights expired");
    expect((await srv.inject({ method: "POST", url: "/v1/rights/sweep", headers: h() })).json().staled).toBe(0);
    expect((await events(aD)).length).toBe(1);
  });
  it("revoke and sweep sent at once write each stale event once", async () => {
    const w = await world();
    const r = await assetVersion(owner, A); const g = await grant(r);
    const ap = await approve(await w.dna(await w.character(), [r]));
    await owner.query("UPDATE rights_records SET term_start = now() - interval '2 days', term_end = now() - interval '1 second' WHERE id=$1", [g]);
    await Promise.all([
      srv.inject({ method: "POST", url: `/v1/rights/${g}/revoke`, headers: h(), payload: { reason: "x" } }),
      srv.inject({ method: "POST", url: "/v1/rights/sweep", headers: h() }),
    ]);
    expect((await events(ap)).length).toBe(1);
  });
});
