import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "./helpers";
import { withTenant } from "../src/withTenant";

let owner: pg.Pool, app: pg.Pool, A: string, B: string, proj: string, draft: string, sugg: string;
const P = "00000000-0000-0000-0000-0000000000aa";

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  proj = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b') RETURNING id", [A])).rows[0].id;
  sugg = (await withTenant(app, A, (c) => c.query(
    `INSERT INTO shot_suggestions(tenant_id,project_id,provider,scenario,scene_ids,idempotency_key,dispatch_key,request_hash,instruction_version,created_by)
     VALUES ($1,$2,'simulated_writer','succeed','{}','key-aaaaaaaa','d-1',$3,'v1',$4) RETURNING id`, [A, proj, "h".repeat(64), P]))).rows[0].id;
  const script = (await owner.query("INSERT INTO scripts(tenant_id, project_id) VALUES ($1,$2) RETURNING id", [A, proj])).rows[0].id;
  const sv = (await owner.query("INSERT INTO script_versions(tenant_id, script_id, revision, body, hash) VALUES ($1,$2,1,'x','h') RETURNING id", [A, script])).rows[0].id;
  draft = (await withTenant(app, A, (c) => c.query(
    `INSERT INTO screenplay_drafts(tenant_id,project_id,script_version_id,provider,scenario,idempotency_key,dispatch_key,request_hash,instruction_version,base_revision,created_by)
     VALUES ($1,$2,$3,'simulated_writer','succeed','key-bbbbbbbb','d-2',$4,'v1',0,$5) RETURNING id`, [A, proj, sv, "h".repeat(64), P]))).rows[0].id;
});
afterAll(async () => { await owner.end(); await app.end(); });

const tables = () => [["screenplay_drafts", draft], ["shot_suggestions", sugg]] as const;

describe("dispatch marks", () => {
  it("a new job reads as never sent and not unknown", async () => {
    for (const [t, id] of tables()) {
      const r = (await withTenant(app, A, (c) => c.query(`SELECT dispatched_at, outcome_unknown FROM ${t} WHERE id=$1`, [id]))).rows[0];
      expect(r, t).toEqual({ dispatched_at: null, outcome_unknown: false });
    }
  });
  it("the app can set and clear the mark and set the unknown flag, but still cannot change the quote", async () => {
    for (const [t, id] of tables()) {
      await withTenant(app, A, (c) => c.query(`UPDATE ${t} SET dispatched_at=now() WHERE id=$1`, [id]));
      expect((await owner.query(`SELECT dispatched_at FROM ${t} WHERE id=$1`, [id])).rows[0].dispatched_at, t).not.toBeNull();
      await withTenant(app, A, (c) => c.query(`UPDATE ${t} SET dispatched_at=NULL, outcome_unknown=true WHERE id=$1`, [id]));
      expect((await owner.query(`SELECT dispatched_at, outcome_unknown FROM ${t} WHERE id=$1`, [id])).rows[0], t).toEqual({ dispatched_at: null, outcome_unknown: true });
      await expect(withTenant(app, A, (c) => c.query(`UPDATE ${t} SET provider='x' WHERE id=$1`, [id])), t).rejects.toThrow();
    }
  });
  it("another company cannot see or change either job", async () => {
    for (const [t, id] of tables()) {
      expect((await withTenant(app, B, (c) => c.query(`SELECT 1 FROM ${t}`))).rowCount, t).toBe(0);
      expect((await withTenant(app, B, (c) => c.query(`UPDATE ${t} SET dispatched_at=now() WHERE id=$1`, [id]))).rowCount, t).toBe(0);
    }
  });
});
