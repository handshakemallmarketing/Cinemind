import { describe, it, expect, beforeAll, beforeEach, afterAll } from "vitest";
import type pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { withTenant } from "../../../packages/db/src/withTenant";
import { exposure, reserve, settle } from "../src/gateway/budget";

let owner: pg.Pool, app: pg.Pool, A: string, proj: string, n = 0;
const P = "00000000-0000-0000-0000-0000000000aa";
const ceiling = (v: number) => owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1,$2) ON CONFLICT (tenant_id) DO UPDATE SET ceiling_micros=excluded.ceiling_micros", [A, v]);
const newSuggestion = async () => { n++; return (await owner.query(
  `INSERT INTO shot_suggestions(tenant_id,project_id,provider,scene_ids,idempotency_key,dispatch_key,request_hash,instruction_version,created_by)
   VALUES ($1,$2,'simulated_writer','{}',$3,$4,'h','v1',$5) RETURNING id`, [A, proj, `idem-key-${n}`, `disp-${n}`, P])).rows[0].id; };
const otherLedgers = async (draft: number, video: number) => {
  // Reservations written straight into the draft and video ledgers, the way those jobs leave them. The foreign keys are skipped
  // for these test-only inserts because building a whole draft, take and shot is not what is under test.
  const ov = await owner.connect();
  try {
    await ov.query("SET session_replication_role = replica");
    await ov.query("INSERT INTO draft_spend_entries(tenant_id, draft_id, kind, amount_micros) VALUES ($1, gen_random_uuid(), 'reservation', $2)", [A, draft]);
    await ov.query("INSERT INTO spend_entries(tenant_id, job_id, kind, amount_micros) VALUES ($1, gen_random_uuid(), 'reservation', $2)", [A, video]);
  } finally { await ov.query("SET session_replication_role = DEFAULT"); ov.release(); }
};

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  proj = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b') RETURNING id", [A])).rows[0].id;
});
beforeEach(async () => { await owner.query("DELETE FROM suggestion_spend_entries"); await owner.query("DELETE FROM draft_spend_entries"); await owner.query("DELETE FROM spend_entries"); });
afterAll(async () => { await owner.end(); await app.end(); });

describe("suggested-shot spend", () => {
  it("ceiling 0 refuses any suggestion, and writes nothing", async () => {
    await ceiling(0); const s = await newSuggestion();
    await expect(withTenant(app, A, (c) => reserve(c, s, 1, "suggest"))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    expect(Number((await owner.query("SELECT count(*) n FROM suggestion_spend_entries")).rows[0].n)).toBe(0);
  });
  it("a suggestion counts against the same ceiling as drafts and video jobs, and they count against it", async () => {
    await ceiling(100);
    await otherLedgers(30, 30);
    const s = await newSuggestion();
    await expect(withTenant(app, A, (c) => reserve(c, s, 41, "suggest"))).rejects.toMatchObject({ code: "BUDGET_EXCEEDED" });
    await withTenant(app, A, (c) => reserve(c, s, 40, "suggest"));
    const e = await withTenant(app, A, (c) => exposure(c));
    expect(e.reserved).toBe(100);
    expect(e.available).toBe(0);
  });
  it("settling charges once, gives back the rest, and a repeat changes nothing", async () => {
    await ceiling(1000); const s = await newSuggestion();
    await withTenant(app, A, (c) => reserve(c, s, 300, "suggest"));
    await withTenant(app, A, (c) => settle(c, s, 120, "suggest"));
    await withTenant(app, A, (c) => settle(c, s, 120, "suggest"));
    const e = await withTenant(app, A, (c) => exposure(c));
    expect(e.committed).toBe(120);
    expect(e.reserved).toBe(0);
  });
  it("no quote refuses with COST_UNKNOWN", async () => {
    await ceiling(1000); const s = await newSuggestion();
    await expect(withTenant(app, A, (c) => reserve(c, s, null, "suggest"))).rejects.toMatchObject({ code: "COST_UNKNOWN" });
  });
});
