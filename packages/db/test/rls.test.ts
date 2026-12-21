import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "./helpers";
import { withTenant } from "../src/withTenant";

let owner: pg.Pool, app: pg.Pool;
let A: string, B: string, projA: string;

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  projA = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'a brief') RETURNING id", [A])).rows[0].id;
});
afterAll(async () => { await owner.end(); await app.end(); });

describe("tenant isolation", () => {
  it("hides another tenant's rows", async () => {
    const rows = await withTenant(app, B, (c) => c.query("SELECT id FROM projects"));
    expect(rows.rowCount).toBe(0);
    const own = await withTenant(app, A, (c) => c.query("SELECT id FROM projects"));
    expect(own.rowCount).toBe(1);
  });
  it("rejects writing a row for another tenant", async () => {
    await expect(withTenant(app, B, (c) => c.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'x')", [A]))).rejects.toThrow();
  });
  it("rejects a child row whose tenant differs from its parent's", async () => {
    await expect(withTenant(app, B, (c) =>
      c.query("INSERT INTO scripts(tenant_id, project_id) VALUES ($1,$2)", [B, projA]))).rejects.toThrow(/foreign key/);
  });
  it("sees nothing when no tenant is set", async () => {
    const c = await app.connect();
    try { expect((await c.query("SELECT id FROM projects")).rowCount).toBe(0); } finally { c.release(); }
  });
  it("does not let the app role update an immutable version row", async () => {
    await withTenant(app, A, (c) => c.query("INSERT INTO project_versions(tenant_id, project_id, version_no, brief, hash) VALUES ($1,$2,1,'a','h')", [A, projA]));
    await expect(withTenant(app, A, (c) => c.query("UPDATE project_versions SET brief='z'"))).rejects.toThrow(/permission denied/);
  });
});
