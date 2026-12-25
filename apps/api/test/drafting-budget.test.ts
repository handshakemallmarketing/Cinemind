import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import type pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { withTenant } from "../../../packages/db/src/withTenant";
import { exposure, reserve, settle } from "../src/gateway/budget";

let owner: pg.Pool, app: pg.Pool, A: string, proj: string, sv: string, n = 0;
const P = "00000000-0000-0000-0000-0000000000aa";
const ceiling = (v: number) => owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1,$2) ON CONFLICT (tenant_id) DO UPDATE SET ceiling_micros=excluded.ceiling_micros", [A, v]);
const newDraft = async () => { n++; return (await owner.query(
  `INSERT INTO screenplay_drafts(tenant_id,project_id,script_version_id,base_revision,provider,idempotency_key,dispatch_key,request_hash,instruction_version,created_by)
   VALUES ($1,$2,$3,0,'simulated_writer',$4,$5,'h','v1',$6) RETURNING id`, [A, proj, sv, `idem-key-${n}`, `disp-${n}`, P])).rows[0].id; };

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  proj = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b') RETURNING id", [A])).rows[0].id;
  const sc = (await owner.query("INSERT INTO scripts(tenant_id, project_id) VALUES ($1,$2) RETURNING id", [A, proj])).rows[0].id;
  sv = (await owner.query("INSERT INTO script_versions(tenant_id, script_id, revision, body, hash) VALUES ($1,$2,1,'INT. ROOM','h') RETURNING id", [A, sc])).rows[0].id;
});
beforeEach(async () => { await owner.query("DELETE FROM draft_spend_entries"); await owner.query("DELETE FROM spend_entries"); });
afterAll(async () => { await owner.end(); await app.end(); });

describe("drafting spend", () => {
  it("ceiling 0 refuses any draft", async () => {
    await ceiling(0); const d = await newDraft();
    await expect(withTenant(app, A, (c) => reserve(c, d, 1, "draft"))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
  });
  it("no quote refuses with COST_UNKNOWN", async () => {
    await ceiling(1000); const d = await newDraft();
    await expect(withTenant(app, A, (c) => reserve(c, d, null, "draft"))).rejects.toMatchObject({ code: "COST_UNKNOWN" });
  });
  it("a draft reservation counts against the same ceiling as video jobs", async () => {
    await ceiling(100);
    // A video job's reservation, written straight into its ledger the way a job leaves it. The foreign key is
    // skipped for this one test-only insert because building a whole take and shot is not what is under test.
    const ov = await owner.connect();
    try {
      await ov.query("SET session_replication_role = replica");
      await ov.query("INSERT INTO spend_entries(tenant_id, job_id, kind, amount_micros) VALUES ($1, gen_random_uuid(), 'reservation', 60)", [A]);
    } finally { await ov.query("SET session_replication_role = DEFAULT"); ov.release(); }
    const d1 = await newDraft(), d2 = await newDraft();
    await expect(withTenant(app, A, (c) => reserve(c, d1, 50, "draft"))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    await withTenant(app, A, (c) => reserve(c, d2, 40, "draft"));
    const e = await withTenant(app, A, (c) => exposure(c));
    expect(e.reserved).toBe(100);
    expect(e.available).toBe(0);
  });
  it("settling a draft releases the unused part, and a charge counts as committed", async () => {
    await ceiling(1000);
    const d = await newDraft();
    const before = await withTenant(app, A, (c) => exposure(c));
    await withTenant(app, A, async (c) => { await reserve(c, d, 80, "draft"); await settle(c, d, 30, "draft"); });
    const after = await withTenant(app, A, (c) => exposure(c));
    expect(after.committed - before.committed).toBe(30);
    expect(after.reserved).toBe(before.reserved);
  });
});
