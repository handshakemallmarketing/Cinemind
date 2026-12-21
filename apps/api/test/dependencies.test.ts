import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>;
let A: string, B: string;
const PA = "00000000-0000-0000-0000-0000000000a1";
const PB = "00000000-0000-0000-0000-0000000000b1";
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

// Makes n independent shot versions (each in its own scene) and returns their registry ids.
async function versions(n: number): Promise<string[]> {
  const p = (await srv.inject({ method: "POST", url: "/v1/projects", headers: ha(), payload: { brief: "p" } })).json();
  const ids: string[] = [];
  for (let i = 0; i < n; i++) {
    const sc = (await srv.inject({ method: "POST", url: `/v1/projects/${p.id}/scenes`, headers: ha(), payload: { position: i + 1 } })).json();
    const shot = (await srv.inject({ method: "POST", url: `/v1/scenes/${sc.id}/shots`, headers: ha(), payload: { duration_frames: 24 } })).json();
    ids.push((await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1", [shot.shot_id])).rows[0].id);
  }
  return ids;
}
const dep = (from: string, to: string, h = ha(), edge_type = "uses") =>
  srv.inject({ method: "POST", url: "/v1/dependencies", headers: h, payload: { from, to, edge_type, reason: "test" } });

describe("dependencies", () => {
  it("adds an edge, and rejects a cycle, a self-edge and a duplicate", async () => {
    const [a, b, c] = await versions(3) as [string, string, string];
    expect((await dep(a, b)).statusCode).toBe(201);
    expect((await dep(b, c)).statusCode).toBe(201);
    const cyc = await dep(c, a);
    expect(cyc.statusCode).toBe(409);
    expect(cyc.json().code).toBe("CYCLE");
    expect((await dep(a, a)).statusCode).toBe(422);
    expect((await dep(a, b)).statusCode).toBe(409);
  });
  it("answers 404 and writes nothing when another tenant's version is named (AT-02)", async () => {
    const [a, b] = await versions(2) as [string, string];
    const before = (await owner.query("SELECT count(*)::int n FROM dependencies")).rows[0].n;
    expect((await dep(a, b, hb())).statusCode).toBe(404);
    expect((await owner.query("SELECT count(*)::int n FROM dependencies")).rows[0].n).toBe(before);
  });
  it("lets only one of two identical simultaneous inserts through", async () => {
    const [a, b] = await versions(2) as [string, string];
    const rs = await Promise.all([dep(a, b), dep(a, b)]);
    expect(rs.map((r) => r.statusCode).sort()).toEqual([201, 409]);
  });
  it("lets at most one of two inserts that would together form a cycle through", async () => {
    const [a, b] = await versions(2) as [string, string];
    const rs = await Promise.all([dep(a, b), dep(b, a)]);
    expect(rs.filter((r) => r.statusCode === 201).length).toBe(1);
  });
});
