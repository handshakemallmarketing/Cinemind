import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>;
let A: string;
const P = "00000000-0000-0000-0000-0000000000a1";
const h = () => ({ authorization: `Bearer test:${A}:${P}` });

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner')", [A, P]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

describe("version registry", () => {
  it("registers every project, script and shot version with rising version numbers", async () => {
    const p = (await srv.inject({ method: "POST", url: "/v1/projects", headers: h(), payload: { brief: "b" } })).json();
    await srv.inject({ method: "POST", url: `/v1/projects/${p.id}/scripts`, headers: h(), payload: { content: "one", base_revision: 0 } });
    await srv.inject({ method: "POST", url: `/v1/projects/${p.id}/scripts`, headers: h(), payload: { content: "two", base_revision: 1 } });
    const sc = (await srv.inject({ method: "POST", url: `/v1/projects/${p.id}/scenes`, headers: h(), payload: { position: 1 } })).json();
    const shot = (await srv.inject({ method: "POST", url: `/v1/scenes/${sc.id}/shots`, headers: h(), payload: { duration_frames: 24 } })).json();
    await srv.inject({ method: "POST", url: `/v1/shots/${shot.shot_id}/versions`, headers: h(), payload: { duration_frames: 48, base_version: 1 } });

    const rows = await owner.query("SELECT kind, logical_id, version_no, hash FROM artifact_versions WHERE tenant_id=$1 ORDER BY kind, logical_id, version_no", [A]);
    const by = (k: string) => rows.rows.filter((r) => r.kind === k).map((r) => r.version_no);
    expect(by("project")).toEqual([1]);
    expect(by("script")).toEqual([1, 2]);
    expect(by("shot")).toEqual([1, 2]);
    const sv = await owner.query("SELECT hash FROM script_versions WHERE tenant_id=$1 ORDER BY revision", [A]);
    expect(rows.rows.filter((r) => r.kind === "script").map((r) => r.hash)).toEqual(sv.rows.map((r) => r.hash));
  });
  it("lists a logical artifact's versions in order", async () => {
    const p = (await srv.inject({ method: "POST", url: "/v1/projects", headers: h(), payload: { brief: "b2" } })).json();
    await srv.inject({ method: "POST", url: `/v1/projects/${p.id}/scripts`, headers: h(), payload: { content: "x", base_revision: 0 } });
    const lid = (await owner.query("SELECT id FROM scripts WHERE project_id=$1", [p.id])).rows[0].id;
    const r = await srv.inject({ method: "GET", url: `/v1/artifact-versions?logical_id=${lid}`, headers: h() });
    expect(r.json().map((v: any) => v.version_no)).toEqual([1]);
  });
});
