import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { assetVersion } from "./helpers-cast";
import { manifestOf } from "./dna-fixture";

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

async function character(h = ha()) {
  const actor = (await srv.inject({ method: "POST", url: "/v1/actors", headers: h, payload: { identity_type: "synthetic", name: "S" } })).json().id;
  const p = (await srv.inject({ method: "POST", url: "/v1/projects", headers: h, payload: { brief: "p" } })).json().id;
  return (await srv.inject({ method: "POST", url: `/v1/projects/${p}/characters`, headers: h, payload: { actor_id: actor, role_name: "Keeper" } })).json().id as string;
}
const dna = (cid: string, base: number, manifest: object, refs: string[], h = ha(), extra: object = {}) =>
  srv.inject({ method: "POST", url: `/v1/characters/${cid}/dna-versions`, headers: h, payload: { base_version: base, manifest: Array.isArray(manifest) ? manifest : manifestOf(refs, manifest), reference_asset_version_ids: refs, ...extra } });

describe("character DNA versions", () => {
  it("registers a character_dna version whose hash changes with the manifest or a reference", async () => {
    const cid = await character();
    const r1 = await assetVersion(owner, A, "aa"), r2 = await assetVersion(owner, A, "bb");
    const v1 = (await dna(cid, 0, { hair: "grey" }, [r1])).json();
    expect(v1.version_no).toBe(1);
    const reg = (await owner.query("SELECT kind, version_no, hash FROM artifact_versions WHERE id=$1", [v1.version_id])).rows[0];
    expect(reg.kind).toBe("character_dna");
    expect(reg.version_no).toBe(1);
    const v2 = (await dna(cid, 1, { hair: "white" }, [r1])).json();
    const v3 = (await dna(cid, 2, { hair: "white" }, [r2])).json();
    const hashes = (await owner.query("SELECT hash FROM artifact_versions WHERE id = ANY($1)", [[v1.version_id, v2.version_id, v3.version_id]])).rows.map((r) => r.hash);
    expect(new Set(hashes).size).toBe(3);
  });
  it("a save from an out-of-date base is 409 REVISION_CONFLICT and writes nothing", async () => {
    const cid = await character();
    const r = await assetVersion(owner, A);
    await dna(cid, 0, { a: 1 }, [r]);
    await dna(cid, 1, { a: 2 }, [r]);
    const bad = await dna(cid, 1, { a: 3 }, [r]);
    expect(bad.statusCode).toBe(409);
    expect(bad.json().code).toBe("REVISION_CONFLICT");
    expect((await owner.query("SELECT count(*)::int n FROM identity_versions WHERE character_id=$1", [cid])).rows[0].n).toBe(2);
  });
  it("a reference from another tenant is 404 and nothing is recorded", async () => {
    const cid = await character();
    const other = await assetVersion(owner, B);
    expect((await dna(cid, 0, {}, [other])).statusCode).toBe(404);
    expect((await owner.query("SELECT count(*)::int n FROM identity_versions WHERE character_id=$1", [cid])).rows[0].n).toBe(0);
  });
  it("a parent from another character is 422", async () => {
    const c1 = await character(), c2 = await character();
    const r = await assetVersion(owner, A);
    const v = (await dna(c1, 0, {}, [r])).json();
    expect((await dna(c2, 0, {}, [r], ha(), { parent_version_id: v.id })).statusCode).toBe(422);
  });
  it("GET returns the latest version, its references and the actor", async () => {
    const cid = await character();
    const r = await assetVersion(owner, A);
    await dna(cid, 0, { a: 1 }, [r]);
    await dna(cid, 1, { a: 2 }, [r]);
    const g = (await srv.inject({ method: "GET", url: `/v1/characters/${cid}`, headers: ha() })).json();
    expect(g.latest.version_no).toBe(2);
    expect(g.latest.manifest).toEqual(manifestOf([r], { a: 2 }));
    expect(g.latest.references).toEqual([r]);
    expect(g.actor.identity_type).toBe("synthetic");
    expect((await srv.inject({ method: "GET", url: `/v1/characters/${cid}`, headers: hb() })).statusCode).toBe(404);
  });
  it("an editor can save DNA; a manifest that is not an object is 422", async () => {
    const cid = await character(he());
    const r = await assetVersion(owner, A);
    expect((await dna(cid, 0, { a: 1 }, [r], he())).statusCode).toBe(201);
    expect((await dna(cid, 1, [] as unknown as object, [r], he())).statusCode).toBe(422);
  });
});
