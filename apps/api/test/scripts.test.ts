import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>;
let A: string, B: string;
const P1 = "00000000-0000-0000-0000-0000000000a1"; // owner in A
const P2 = "00000000-0000-0000-0000-0000000000a2"; // editor in A
const P3 = "00000000-0000-0000-0000-0000000000b1"; // owner in B
const auth = (t: string, p: string) => ({ authorization: `Bearer test:${t}:${p}` });

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner'),($1,$3,'editor'),($4,$5,'owner')", [A, P1, P2, B, P3]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

async function newProject(h = auth(A, P1)) {
  const r = await srv.inject({ method: "POST", url: "/v1/projects", headers: h, payload: { brief: "a short film" } });
  expect(r.statusCode).toBe(201);
  return r.json() as { id: string; revision: number };
}
const putScript = (id: string, content: string, base: number, h = auth(A, P1), extra: Record<string, string> = {}) =>
  srv.inject({ method: "POST", url: `/v1/projects/${id}/scripts`, headers: { ...h, ...extra }, payload: { content, base_revision: base } });

describe("projects and scripts", () => {
  it("creates, versions and restores a script (AT-01)", async () => {
    const p = await newProject();
    expect((await putScript(p.id, "v1", 0)).statusCode).toBe(201);
    expect((await putScript(p.id, "v2", 1)).statusCode).toBe(201);
    const r = await srv.inject({ method: "POST", url: `/v1/projects/${p.id}/restore`, headers: auth(A, P1), payload: { version: 1 } });
    expect(r.statusCode).toBe(201);
    expect(r.json().script_revision).toBe(3);
    const g = await srv.inject({ method: "GET", url: `/v1/projects/${p.id}`, headers: auth(A, P1) });
    expect(g.json().script.body).toBe("v1");
  });
  it("survives a server restart", async () => {
    const p = await newProject();
    await putScript(p.id, "kept", 0);
    await srv.close();
    srv = await buildServer({ pool: app, allowTestSessions: true });
    const g = await srv.inject({ method: "GET", url: `/v1/projects/${p.id}`, headers: auth(A, P1) });
    expect(g.json().script.body).toBe("kept");
  });
  it("gives the second of two edits from the same base a 409 and keeps the first", async () => {
    const p = await newProject();
    expect((await putScript(p.id, "first", 0)).statusCode).toBe(201);
    const second = await putScript(p.id, "second", 0);
    expect(second.statusCode).toBe(409);
    expect(second.json().code).toBe("REVISION_CONFLICT");
    const g = await srv.inject({ method: "GET", url: `/v1/projects/${p.id}`, headers: auth(A, P1) });
    expect(g.json().script.body).toBe("first");
  });
  it("replays an identical idempotent request and rejects a changed one", async () => {
    const p = await newProject();
    const k = { "idempotency-key": "k-" + p.id };
    const one = await putScript(p.id, "same", 0, auth(A, P1), k);
    const two = await putScript(p.id, "same", 0, auth(A, P1), k);
    expect(two.statusCode).toBe(201);
    expect(two.json()).toEqual(one.json());
    const three = await putScript(p.id, "different", 0, auth(A, P1), k);
    expect(three.statusCode).toBe(409);
    expect(three.json().code).toBe("IDEMPOTENCY_CONFLICT");
    const n = await owner.query("SELECT count(*)::int AS n FROM script_versions WHERE tenant_id=$1", [A]);
    const g = await srv.inject({ method: "GET", url: `/v1/projects/${p.id}`, headers: auth(A, P1) });
    expect(g.json().script.revision).toBe(1);
    expect(n.rows[0].n).toBeGreaterThan(0);
  });
  it("rejects an empty script with 422", async () => {
    const p = await newProject();
    const r = await putScript(p.id, "", 0);
    expect(r.statusCode).toBe(422);
  });
  it("stores a 5 MB script whole with a matching hash", async () => {
    const p = await newProject();
    const big = "x".repeat(5 * 1024 * 1024);
    const r = await putScript(p.id, big, 0);
    expect(r.statusCode).toBe(201);
    const { createHash } = await import("node:crypto");
    expect(r.json().hash).toBe(createHash("sha256").update(big).digest("hex"));
    const g = await srv.inject({ method: "GET", url: `/v1/projects/${p.id}`, headers: auth(A, P1) });
    expect(g.json().script.body.length).toBe(big.length);
  });
  it("ignores a tenant id supplied by the caller (AT-02)", async () => {
    const r = await srv.inject({ method: "POST", url: "/v1/projects", headers: { ...auth(A, P1), "x-tenant-id": B }, payload: { brief: "x", tenant_id: B } });
    const row = await owner.query("SELECT tenant_id FROM projects WHERE id=$1", [r.json().id]);
    expect(row.rows[0].tenant_id).toBe(A);
  });
  it("returns 404 for another tenant's project", async () => {
    const p = await newProject();
    const r = await srv.inject({ method: "GET", url: `/v1/projects/${p.id}`, headers: auth(B, P3) });
    expect(r.statusCode).toBe(404);
  });
  it("lets an editor draft but not restore, and rejects missing credentials", async () => {
    const p = await newProject();
    expect((await putScript(p.id, "draft", 0, auth(A, P2))).statusCode).toBe(201);
    const r = await srv.inject({ method: "POST", url: `/v1/projects/${p.id}/restore`, headers: auth(A, P2), payload: { version: 1 } });
    expect(r.statusCode).toBe(403);
    expect((await srv.inject({ method: "GET", url: `/v1/projects/${p.id}` })).statusCode).toBe(401);
  });
});

describe("review fixes", () => {
  it("replays, not conflicts, when the same idempotent request arrives twice at once", async () => {
    const p = await newProject();
    const k = { "idempotency-key": "race-" + p.id };
    const [a, b] = await Promise.all([putScript(p.id, "same", 0, auth(A, P1), k), putScript(p.id, "same", 0, auth(A, P1), k)]);
    expect([a.statusCode, b.statusCode]).toEqual([201, 201]);
    expect(a.json()).toEqual(b.json());
    const g = await srv.inject({ method: "GET", url: `/v1/projects/${p.id}`, headers: auth(A, P1) });
    expect(g.json().script.revision).toBe(1);
  });
  it("answers 404 for an id that is not a UUID, and 422 for a NUL character in a script", async () => {
    expect((await srv.inject({ method: "GET", url: "/v1/projects/not-a-uuid", headers: auth(A, P1) })).statusCode).toBe(404);
    const p = await newProject();
    expect((await putScript(p.id, "bad\u0000text", 0)).statusCode).toBe(422);
  });
});
