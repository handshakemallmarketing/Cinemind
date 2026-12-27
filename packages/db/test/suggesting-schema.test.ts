import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "./helpers";
import { withTenant } from "../src/withTenant";

let owner: pg.Pool, app: pg.Pool;
let A: string, B: string, projA: string, sugA: string, shotA: string;
const P = "00000000-0000-0000-0000-0000000000aa";
const INSERT_SUG = `INSERT INTO shot_suggestions(tenant_id,project_id,provider,scenario,scene_ids,idempotency_key,dispatch_key,request_hash,instruction_version,created_by)
  VALUES ($1,$2,$3,'succeed',$4,$5,$6,$7,'v1','${P}') RETURNING id`;
const sugArgs = (t: string, key: string, provider = "simulated_writer") => [t, projA, provider, [], key, "d-" + key, "h".repeat(64)];

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  projA = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b') RETURNING id", [A])).rows[0].id;
  const scene = (await owner.query("INSERT INTO scenes(tenant_id, project_id, position, created_by) VALUES ($1,$2,1,$3) RETURNING id", [A, projA, P])).rows[0].id;
  shotA = (await owner.query("INSERT INTO shots(tenant_id, scene_id, position, created_by) VALUES ($1,$2,1,$3) RETURNING id", [A, scene, P])).rows[0].id;
  sugA = (await withTenant(app, A, (c) => c.query(INSERT_SUG, sugArgs(A, "key-aaaaaaaa")))).rows[0].id;
});
afterAll(async () => { await owner.end(); await app.end(); });

describe("shot suggestion schema", () => {
  it("is off for a company until switched on", async () => {
    const r = await withTenant(app, A, (c) => c.query("SELECT shot_suggestions FROM tenant_features"));
    expect(r.rowCount === 0 || r.rows[0].shot_suggestions === false).toBe(true);
    await withTenant(app, A, (c) => c.query("INSERT INTO tenant_features(tenant_id, shot_suggestions) VALUES ($1,true) ON CONFLICT (tenant_id) DO UPDATE SET shot_suggestions=true", [A]));
    expect((await withTenant(app, A, (c) => c.query("SELECT shot_suggestions FROM tenant_features"))).rows[0].shot_suggestions).toBe(true);
  });
  it("every new table has forced row-level security and a tenant policy", async () => {
    for (const t of ["shot_suggestions", "suggestion_spend_entries", "suggested_shots"]) {
      const r = await owner.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname=$1", [t]);
      expect(r.rows[0], t).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      expect((await owner.query("SELECT 1 FROM pg_policies WHERE tablename=$1 AND policyname='tenant_isolation'", [t])).rowCount, t).toBe(1);
    }
  });
  it("another company cannot see or change a suggestion, its ledger or its shots", async () => {
    await withTenant(app, A, (c) => c.query("INSERT INTO suggested_shots(tenant_id,suggestion_id,shot_id) VALUES ($1,$2,$3)", [A, sugA, shotA]));
    for (const t of ["shot_suggestions", "suggestion_spend_entries", "suggested_shots"]) expect((await withTenant(app, B, (c) => c.query(`SELECT 1 FROM ${t}`))).rowCount, t).toBe(0);
    await expect(withTenant(app, B, (c) => c.query(INSERT_SUG, sugArgs(A, "key-bbbbbbbb")))).rejects.toThrow();
    await expect(withTenant(app, B, (c) => c.query("INSERT INTO suggestion_spend_entries(tenant_id,suggestion_id,kind,amount_micros) VALUES ($1,$2,'quote',1)", [A, sugA]))).rejects.toThrow();
  });
  it("the database refuses any provider but simulated_writer", async () => {
    await expect(withTenant(app, A, (c) => c.query(INSERT_SUG, sugArgs(A, "key-cccccccc", "openai")))).rejects.toThrow(/check/i);
  });
  it("a second ledger row of the same kind for one suggestion is refused, and a ledger row cannot be changed or removed", async () => {
    const add = () => withTenant(app, A, (c) => c.query("INSERT INTO suggestion_spend_entries(tenant_id,suggestion_id,kind,amount_micros) VALUES ($1,$2,'reservation',5)", [A, sugA]));
    await add();
    await expect(add()).rejects.toThrow(/unique|duplicate/i);
    await expect(withTenant(app, A, (c) => c.query("UPDATE suggestion_spend_entries SET amount_micros=0"))).rejects.toThrow(/permission denied/);
    await expect(withTenant(app, A, (c) => c.query("DELETE FROM suggestion_spend_entries"))).rejects.toThrow(/permission denied/);
  });
  it("the app role cannot change a suggestion's provider, request hash or scenes after creation, only its progress", async () => {
    for (const col of ["provider='simulated_writer'", "request_hash='z'", "scene_ids='{}'"]) {
      await expect(withTenant(app, A, (c) => c.query(`UPDATE shot_suggestions SET ${col} WHERE id=$1`, [sugA])), col).rejects.toThrow(/permission denied/);
    }
    await withTenant(app, A, (c) => c.query("UPDATE shot_suggestions SET status='running' WHERE id=$1", [sugA]));
  });
  it("a shot can be linked to one suggestion only", async () => {
    const sug2 = (await withTenant(app, A, (c) => c.query(INSERT_SUG, sugArgs(A, "key-dddddddd")))).rows[0].id;
    await expect(withTenant(app, A, (c) => c.query("INSERT INTO suggested_shots(tenant_id,suggestion_id,shot_id) VALUES ($1,$2,$3)", [A, sug2, shotA]))).rejects.toThrow(/unique|duplicate/i);
  });
});
