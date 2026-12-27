import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "./helpers";
import { withTenant } from "../src/withTenant";

let owner: pg.Pool, app: pg.Pool, A: string, B: string, proj: string, sv: string;
const P = "00000000-0000-0000-0000-0000000000aa";
const draftSql = `INSERT INTO screenplay_drafts(tenant_id,project_id,script_version_id,provider,scenario,idempotency_key,dispatch_key,request_hash,instruction_version,base_revision,created_by)
  VALUES ($1,$2,$3,$4,'succeed',$5,$6,$7,'v1',0,$8) RETURNING id`;
const suggSql = `INSERT INTO shot_suggestions(tenant_id,project_id,provider,scenario,scene_ids,idempotency_key,dispatch_key,request_hash,instruction_version,created_by)
  VALUES ($1,$2,$3,'succeed','{}',$4,$5,$6,'v1',$7) RETURNING id`;
const H = "h".repeat(64);

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  proj = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b') RETURNING id", [A])).rows[0].id;
  const script = (await owner.query("INSERT INTO scripts(tenant_id, project_id) VALUES ($1,$2) RETURNING id", [A, proj])).rows[0].id;
  sv = (await owner.query("INSERT INTO script_versions(tenant_id, script_id, revision, body, hash) VALUES ($1,$2,1,'x','h') RETURNING id", [A, script])).rows[0].id;
});
afterAll(async () => { await owner.end(); await app.end(); });

describe("live writer gates in the database", () => {
  it("both switches read off for existing rows and the app can set them in its own company only", async () => {
    expect((await withTenant(app, A, (c) => c.query("SELECT live_writer_ok FROM projects WHERE id=$1", [proj]))).rows[0].live_writer_ok).toBe(false);
    await withTenant(app, A, (c) => c.query("UPDATE projects SET live_writer_ok=true WHERE id=$1", [proj]));
    expect((await owner.query("SELECT live_writer_ok FROM projects WHERE id=$1", [proj])).rows[0].live_writer_ok).toBe(true);
    await withTenant(app, A, (c) => c.query("INSERT INTO tenant_features(tenant_id, live_writer) VALUES (current_setting('app.tenant_id')::uuid, true) ON CONFLICT (tenant_id) DO UPDATE SET live_writer=excluded.live_writer"));
    expect((await owner.query("SELECT live_writer FROM tenant_features WHERE tenant_id=$1", [A])).rows[0].live_writer).toBe(true);
    expect((await withTenant(app, B, (c) => c.query("SELECT live_writer FROM tenant_features"))).rowCount).toBe(0);
    expect((await withTenant(app, B, (c) => c.query("UPDATE projects SET live_writer_ok=false WHERE id=$1", [proj]))).rowCount).toBe(0);
  });
  it("a new company's switch defaults to off", async () => {
    await owner.query("INSERT INTO tenant_features(tenant_id) VALUES ($1)", [B]);
    expect((await owner.query("SELECT live_writer FROM tenant_features WHERE tenant_id=$1", [B])).rows[0].live_writer).toBe(false);
  });
  it("jobs may name the live writer and no other, and the name cannot be changed afterwards", async () => {
    let n = 0;
    const d = (p: string) => withTenant(app, A, (c) => c.query(draftSql, [A, proj, sv, p, `key-d${++n}-xxxx`, `d${n}`, H, P]));
    const s = (p: string) => withTenant(app, A, (c) => c.query(suggSql, [A, proj, p, `key-s${++n}-xxxx`, `s${n}`, H, P]));
    const di = (await d("live_writer")).rows[0].id, si = (await s("live_writer")).rows[0].id;
    await expect(d("other_writer")).rejects.toThrow();
    await expect(s("other_writer")).rejects.toThrow();
    await expect(withTenant(app, A, (c) => c.query("UPDATE screenplay_drafts SET provider='simulated_writer' WHERE id=$1", [di]))).rejects.toThrow();
    await expect(withTenant(app, A, (c) => c.query("UPDATE shot_suggestions SET provider='simulated_writer' WHERE id=$1", [si]))).rejects.toThrow();
  });
});
