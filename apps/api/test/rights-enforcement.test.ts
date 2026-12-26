import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { assetVersion } from "./helpers-cast";
import { manifestOf } from "./dna-fixture";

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

const grant = (av: string, extra: object = {}) => srv.inject({ method: "POST", url: "/v1/rights", headers: h(), payload: { subject: { kind: "asset_version", id: av }, source: "licence", purposes: ["internal_review", "live_generation"], ...extra } });
async function setup(actorBody: object = { identity_type: "synthetic", name: "S" }) {
  const actor = (await srv.inject({ method: "POST", url: "/v1/actors", headers: h(), payload: actorBody })).json().id;
  const p = (await srv.inject({ method: "POST", url: "/v1/projects", headers: h(), payload: { brief: "p" } })).json().id;
  const cid = (await srv.inject({ method: "POST", url: `/v1/projects/${p}/characters`, headers: h(), payload: { actor_id: actor, role_name: "K" } })).json().id;
  return { actor, p, cid };
}
const save = async (cid: string, base: number, refs: string[], manifest: object = manifestOf(refs, base)) =>
  (await srv.inject({ method: "POST", url: `/v1/characters/${cid}/dna-versions`, headers: h(), payload: { base_version: base, manifest, reference_asset_version_ids: refs } })).json();
const approve = async (versionId: string) => {
  const hash = (await owner.query("SELECT hash FROM artifact_versions WHERE id=$1", [versionId])).rows[0].hash;
  return srv.inject({ method: "POST", url: "/v1/approvals", headers: h(), payload: { subject_version_id: versionId, hash, decision: "APPROVED" } });
};
const current = async (versionId: string) => (await srv.inject({ method: "GET", url: `/v1/artifact-versions/${versionId}/approvals`, headers: h() })).json().map((r: any) => r.current);

describe("rights are enforced on approval", () => {
  it("approving DNA with a cleared reference succeeds", async () => {
    const { cid } = await setup();
    const r = await assetVersion(owner, A); await grant(r);
    const v = await save(cid, 0, [r]);
    expect((await approve(v.version_id)).statusCode).toBe(201);
    expect(await current(v.version_id)).toEqual([true]);
  });
  it("an uncleared reference is 409 RIGHTS_NOT_CLEARED, named, with no approval row", async () => {
    const { cid } = await setup();
    const r = await assetVersion(owner, A);
    const v = await save(cid, 0, [r]);
    const res = await approve(v.version_id);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("RIGHTS_NOT_CLEARED");
    expect(res.json().uncleared).toEqual([{ subject: { kind: "asset_version", id: r }, reason: "no_valid_rights" }]);
    expect((await owner.query("SELECT count(*)::int n FROM approvals WHERE subject_version_id=$1", [v.version_id])).rows[0].n).toBe(0);
  });
  it("DNA with no references is refused with reason no_references", async () => {
    const { cid } = await setup();
    const v = await save(cid, 0, []);
    const res = await approve(v.version_id);
    expect(res.statusCode).toBe(409);
    expect(res.json().uncleared[0].reason).toBe("no_references");
  });
  it("a licensed actor without valid rights blocks approval; a synthetic actor does not", async () => {
    const lic = await setup({ identity_type: "licensed", name: "L", rights: { source: "contract", purposes: ["internal_review", "live_generation"] } });
    const r = await assetVersion(owner, A); await grant(r);
    const v = await save(lic.cid, 0, [r]);
    expect((await approve(v.version_id)).statusCode).toBe(201);
    await owner.query("INSERT INTO rights_events(tenant_id, rights_id, kind, reason) SELECT tenant_id, id, 'REVOKED', 't' FROM rights_records WHERE actor_id=$1", [lic.actor]);
    const v2 = await save(lic.cid, 1, [r]);
    const res = await approve(v2.version_id);
    expect(res.statusCode).toBe(409);
    expect(res.json().uncleared[0].subject).toEqual({ kind: "actor", id: lic.actor });
  });
  it("an approval stops being current the moment a relied-on term ends, with no sweep", async () => {
    const { cid } = await setup();
    const r = await assetVersion(owner, A);
    const id = (await grant(r)).json().id;
    const v = await save(cid, 0, [r]);
    await approve(v.version_id);
    expect(await current(v.version_id)).toEqual([true]);
    await owner.query("UPDATE rights_records SET term_start = now() - interval '2 days', term_end = now() - interval '1 second' WHERE id=$1", [id]);
    expect(await current(v.version_id)).toEqual([false]);
  });
  it("a script or shot approval is unaffected by rights", async () => {
    const p = (await srv.inject({ method: "POST", url: "/v1/projects", headers: h(), payload: { brief: "p" } })).json();
    await srv.inject({ method: "POST", url: `/v1/projects/${p.id}/scripts`, headers: h(), payload: { content: "v1", base_revision: 0 } });
    const sid = (await owner.query("SELECT id FROM scripts WHERE project_id=$1", [p.id])).rows[0].id;
    const vid = (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1", [sid])).rows[0].id;
    expect((await approve(vid)).statusCode).toBe(201);
  });
  it("after rights are re-granted by a new record, the same version can be approved again", async () => {
    const { cid } = await setup();
    const r = await assetVersion(owner, A);
    const first = (await grant(r)).json().id;
    const v = await save(cid, 0, [r]);
    await owner.query("INSERT INTO rights_events(tenant_id, rights_id, kind, reason) VALUES ($1,$2,'REVOKED','t')", [A, first]);
    expect((await approve(v.version_id)).statusCode).toBe(409);
    await grant(r);
    expect((await approve(v.version_id)).statusCode).toBe(201);
  });
});
