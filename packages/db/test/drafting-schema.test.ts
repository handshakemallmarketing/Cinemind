import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "./helpers";
import { withTenant } from "../src/withTenant";

let owner: pg.Pool, app: pg.Pool;
let A: string, B: string, projA: string, svA: string, draftA: string;
const P = "00000000-0000-0000-0000-0000000000aa";

const draftRow = (t: string, key: string, over: Record<string, string> = {}) => [
  t, projA, svA, 0, over.provider ?? "simulated_writer", "succeed", key, "d-" + key, "h".repeat(64), "v1"];
const INSERT_DRAFT = `INSERT INTO screenplay_drafts(tenant_id,project_id,script_version_id,base_revision,provider,scenario,idempotency_key,dispatch_key,request_hash,instruction_version,created_by)
  VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'${P}') RETURNING id`;

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  projA = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b') RETURNING id", [A])).rows[0].id;
  const sc = (await owner.query("INSERT INTO scripts(tenant_id, project_id) VALUES ($1,$2) RETURNING id", [A, projA])).rows[0].id;
  svA = (await owner.query("INSERT INTO script_versions(tenant_id, script_id, revision, body, hash) VALUES ($1,$2,1,'INT. ROOM','h') RETURNING id", [A, sc])).rows[0].id;
  draftA = (await withTenant(app, A, (c) => c.query(INSERT_DRAFT, draftRow(A, "key-aaaaaaaa")))).rows[0].id;
});
afterAll(async () => { await owner.end(); await app.end(); });

describe("screenplay drafting schema", () => {
  it("drafting is off for a company until switched on", async () => {
    const r = await withTenant(app, A, (c) => c.query("SELECT screenplay_drafting FROM tenant_features"));
    expect(r.rowCount === 0 || r.rows[0].screenplay_drafting === false).toBe(true);
  });
  it("another company cannot see or change a draft or its ledger", async () => {
    expect((await withTenant(app, B, (c) => c.query("SELECT id FROM screenplay_drafts"))).rowCount).toBe(0);
    expect((await withTenant(app, B, (c) => c.query("SELECT id FROM draft_spend_entries"))).rowCount).toBe(0);
    await expect(withTenant(app, B, (c) => c.query(INSERT_DRAFT, draftRow(A, "key-bbbbbbbb")))).rejects.toThrow();
    await expect(withTenant(app, B, (c) => c.query("INSERT INTO draft_spend_entries(tenant_id,draft_id,kind,amount_micros) VALUES ($1,$2,'quote',1)", [A, draftA]))).rejects.toThrow();
  });
  it("the database refuses any provider but simulated_writer", async () => {
    await expect(withTenant(app, A, (c) => c.query(INSERT_DRAFT, draftRow(A, "key-cccccccc", { provider: "openai" })))).rejects.toThrow(/check/i);
  });
  it("a revision's source can only be manual, ai_draft or imported", async () => {
    await expect(owner.query("INSERT INTO screenplay_revisions(tenant_id,project_id,revision_no,doc_hash,created_by,source) VALUES ($1,$2,1,'x',$3,'robot')", [A, projA, P])).rejects.toThrow(/check/i);
    const ok = await owner.query("INSERT INTO screenplay_revisions(tenant_id,project_id,revision_no,doc_hash,created_by) VALUES ($1,$2,1,'x',$3) RETURNING source", [A, projA, P]);
    expect(ok.rows[0].source).toBe("manual");
  });
  it("a second ledger row of the same kind for one draft is refused", async () => {
    await withTenant(app, A, (c) => c.query("INSERT INTO draft_spend_entries(tenant_id,draft_id,kind,amount_micros) VALUES ($1,$2,'reservation',5)", [A, draftA]));
    await expect(withTenant(app, A, (c) => c.query("INSERT INTO draft_spend_entries(tenant_id,draft_id,kind,amount_micros) VALUES ($1,$2,'reservation',5)", [A, draftA]))).rejects.toThrow(/unique|duplicate/i);
  });
  it("the app role cannot change a draft's provider or request hash after creation", async () => {
    await expect(withTenant(app, A, (c) => c.query("UPDATE screenplay_drafts SET provider='simulated_writer' WHERE id=$1", [draftA]))).rejects.toThrow(/permission denied/);
    await expect(withTenant(app, A, (c) => c.query("UPDATE screenplay_drafts SET request_hash='z' WHERE id=$1", [draftA]))).rejects.toThrow(/permission denied/);
    await withTenant(app, A, (c) => c.query("UPDATE screenplay_drafts SET status='running' WHERE id=$1", [draftA]));
  });
});
