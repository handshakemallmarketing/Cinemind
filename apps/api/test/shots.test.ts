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

async function scene() {
  const p = (await srv.inject({ method: "POST", url: "/v1/projects", headers: h(), payload: { brief: "b" } })).json();
  const s = await srv.inject({ method: "POST", url: `/v1/projects/${p.id}/scenes`, headers: h(), payload: { position: 1 } });
  expect(s.statusCode).toBe(201);
  return s.json().id as string;
}

describe("shots", () => {
  it("creates a shot at 24 fps and keeps old versions readable after an edit", async () => {
    const sc = await scene();
    const c = await srv.inject({ method: "POST", url: `/v1/scenes/${sc}/shots`, headers: h(), payload: { duration_frames: 48, instructions: "wide" } });
    expect(c.statusCode).toBe(201);
    expect(c.json().fps).toBe(24);
    const id = c.json().shot_id;
    const e = await srv.inject({ method: "POST", url: `/v1/shots/${id}/versions`, headers: h(), payload: { duration_frames: 72, instructions: "close", base_version: 1 } });
    expect(e.statusCode).toBe(201);
    expect(e.json().version_no).toBe(2);
    const list = await srv.inject({ method: "GET", url: `/v1/shots/${id}/versions`, headers: h() });
    expect(list.json().map((v: any) => [v.version_no, v.duration_frames, v.instructions])).toEqual([[1, 48, "wide"], [2, 72, "close"]]);
  });
  it("rejects fractional or non-positive frame counts with 422", async () => {
    const sc = await scene();
    for (const d of [1.5, 0, -4, "48"]) {
      const r = await srv.inject({ method: "POST", url: `/v1/scenes/${sc}/shots`, headers: h(), payload: { duration_frames: d } });
      expect(r.statusCode).toBe(422);
    }
  });
  it("answers 409 when a shot is edited from a stale version", async () => {
    const sc = await scene();
    const id = (await srv.inject({ method: "POST", url: `/v1/scenes/${sc}/shots`, headers: h(), payload: { duration_frames: 24 } })).json().shot_id;
    await srv.inject({ method: "POST", url: `/v1/shots/${id}/versions`, headers: h(), payload: { duration_frames: 30, base_version: 1 } });
    const stale = await srv.inject({ method: "POST", url: `/v1/shots/${id}/versions`, headers: h(), payload: { duration_frames: 36, base_version: 1 } });
    expect(stale.statusCode).toBe(409);
  });
  it("gives shots created at the same moment in one scene different positions", async () => {
    const sc = await scene();
    const rs = await Promise.all(Array.from({ length: 6 }, () =>
      srv.inject({ method: "POST", url: `/v1/scenes/${sc}/shots`, headers: h(), payload: { duration_frames: 24 } })));
    expect(rs.map((r) => r.statusCode)).toEqual([201, 201, 201, 201, 201, 201]);
    const pos = await owner.query("SELECT position FROM shots WHERE scene_id=$1 ORDER BY position", [sc]);
    expect(pos.rows.map((r) => r.position)).toEqual([1, 2, 3, 4, 5, 6]);
  });
});
