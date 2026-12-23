import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { assetVersion } from "./helpers-cast";
import { manifestOf } from "./dna-fixture";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>;
let A: string, B: string;
const PA = "00000000-0000-0000-0000-0000000000a1", PB = "00000000-0000-0000-0000-0000000000b1";
const ha = () => ({ authorization: `Bearer test:${A}:${PA}` });
const hb = () => ({ authorization: `Bearer test:${B}:${PB}` });

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner'),($3,$4,'owner')", [A, PA, B, PB]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

const post = (url: string, payload: object, h = ha()) => srv.inject({ method: "POST", url, headers: h, payload });
const hashOf = async (v: string) => (await owner.query("SELECT hash FROM artifact_versions WHERE id=$1", [v])).rows[0].hash;
const approve = async (v: string, h = ha()) => (await post("/v1/approvals", { subject_version_id: v, hash: await hashOf(v), decision: "APPROVED" }, h)).json().id as string;
const events = async (ap: string) => (await owner.query("SELECT kind FROM approval_events WHERE approval_id=$1", [ap])).rows;

async function project(h = ha(), tenant = A) {
  const actor = (await post("/v1/actors", { identity_type: "synthetic", name: "S" }, h)).json().id;
  const p = (await post("/v1/projects", { brief: "p" }, h)).json().id;
  const sc = (await post(`/v1/projects/${p}/scenes`, { position: 1 }, h)).json().id;
  const ref = await assetVersion(owner, tenant);
  await post("/v1/rights", { subject: { kind: "asset_version", id: ref }, source: "licence", purposes: ["internal_review", "live_generation"] }, h);
  const character = async () => {
    const cid = (await post(`/v1/projects/${p}/characters`, { actor_id: actor, role_name: "K" }, h)).json().id as string;
    const save = async (base: number) => (await post(`/v1/characters/${cid}/dna-versions`, { base_version: base, manifest: manifestOf([ref], base), reference_asset_version_ids: [ref] }, h)).json().version_id as string;
    return { cid, save };
  };
  const shot = async () => {
    const s = (await post(`/v1/scenes/${sc}/shots`, { duration_frames: 24 }, h)).json();
    return (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1", [s.shot_id])).rows[0].id as string;
  };
  return { p, character, shot, actor };
}
const link = (from: string, to: string, h = ha()) => post("/v1/dependencies", { from, to, edge_type: "uses", reason: "t" }, h);

describe("identity change reaches exactly the shots that use it (M2 exit test)", () => {
  it("links DNA to a shot in the same project, refuses another project's shot", async () => {
    const w1 = await project(), w2 = await project();
    const d = await (await w1.character()).save(0);
    expect((await link(d, await w1.shot())).statusCode).toBe(201);
    const other = await w2.shot();
    const r = await link(d, other);
    expect(r.statusCode).toBe(409);
    expect((await owner.query("SELECT count(*)::int n FROM dependencies WHERE from_version_id=$1 AND to_version_id=$2", [d, other])).rows[0].n).toBe(0);
  });
  it("a new DNA version stales only the shots linked to that character", async () => {
    const w = await project();
    const c1 = await w.character(), c2 = await w.character();
    const d1 = await c1.save(0), d2 = await c2.save(0);
    const s1 = await w.shot(), s2 = await w.shot();
    await link(d1, s1); await link(d2, s2);
    const [a1, a2] = [await approve(s1), await approve(s2)];
    await c1.save(1);
    expect((await events(a1)).map((e) => e.kind)).toEqual(["STALE"]);
    expect(await events(a2)).toEqual([]);
  });
  it("a re-approved shot goes stale again on the next DNA change, with no relink", async () => {
    const w = await project();
    const c = await w.character();
    const d1 = await c.save(0);
    const s = await w.shot();
    await link(d1, s);
    const first = await approve(s);
    await c.save(1);
    expect(await events(first)).toHaveLength(1);
    const second = await approve(s);
    await c.save(2);
    expect(await events(second)).toHaveLength(1);
  });
  it("an agent cannot be an actor", async () => {
    expect((await post("/v1/actors", { identity_type: "agent", name: "Maya" })).statusCode).toBe(422);
    const w = await project();
    const fake = (await post(`/v1/projects/${w.p}/characters`, { actor_id: PA, role_name: "x" })).statusCode;
    expect(fake).toBe(404);
  });
  it("tenant B cannot link, approve or read tenant A's DNA, rights or actors", async () => {
    const w = await project();
    const c = await w.character();
    const d = await c.save(0);
    const s = await w.shot();
    expect((await link(d, s, hb())).statusCode).toBe(404);
    expect((await post("/v1/approvals", { subject_version_id: d, hash: await hashOf(d), decision: "APPROVED" }, hb())).statusCode).toBe(404);
    expect((await srv.inject({ method: "GET", url: `/v1/characters/${c.cid}`, headers: hb() })).statusCode).toBe(404);
    expect((await post(`/v1/projects/${w.p}/characters`, { actor_id: w.actor, role_name: "x" }, hb())).statusCode).toBe(404);
  });
});
