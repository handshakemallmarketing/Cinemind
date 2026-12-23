import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { OWNER_URL, APP_URL } from "./helpers";
import { migrate } from "../src/migrate";
import { withTenant } from "../src/withTenant";

const dir = fileURLToPath(new URL("../migrations/", import.meta.url));
let owner: pg.Pool, app: pg.Pool;
let tenants: string[];
let legacyAssets: Array<{ id: string; tenant_id: string }> = [];
let expected: Array<{ tenant_id: string; kind: string; logical_id: string; version_no: number; hash: string }> = [];

beforeAll(async () => {
  const admin = new pg.Client({ connectionString: OWNER_URL.replace("/cinemind_test", "/postgres") });
  await admin.connect();
  try {
    await admin.query("DROP DATABASE IF EXISTS cinemind_test WITH (FORCE)");
    await admin.query("CREATE DATABASE cinemind_test");
  } finally { await admin.end(); }
  owner = new pg.Pool({ connectionString: OWNER_URL });
  app = new pg.Pool({ connectionString: APP_URL });
  // Recreate the shipped M1 schema and its original name-only migration ledger.
  await owner.query("CREATE TABLE schema_migrations(name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
  for (const name of readdirSync(dir).filter(f => /^000[1-6]_.*\.sql$/.test(f)).sort()) {
    await owner.query(readFileSync(`${dir}/${name}`, "utf8"));
    await owner.query("INSERT INTO schema_migrations(name) VALUES($1)", [name]);
  }
  tenants = (await owner.query("INSERT INTO tenants(name) VALUES ('legacy A'),('legacy B') RETURNING id")).rows.map(r => r.id);
  for (const tenant of tenants) {
    const asset = (await owner.query("INSERT INTO assets(tenant_id,kind) VALUES($1,'image') RETURNING id", [tenant])).rows[0].id;
    const sha = createHash("sha256").update(`legacy image ${tenant}`).digest("hex");
    const v = (await owner.query("INSERT INTO asset_versions(tenant_id,asset_id,object_key,sha256,bytes,mime) VALUES($1,$2,$3,$4,12,'image/png') RETURNING id", [tenant, asset, `tenant/${tenant}/blobs/${sha}`, sha])).rows[0].id;
    legacyAssets.push({ id: v, tenant_id: tenant });
    await owner.query("INSERT INTO upload_intents(tenant_id,mime,bytes,sha256,object_key,status) VALUES($1,'image/png',12,$2,$3,'done')", [tenant, sha, `tenant/${tenant}/00000000-0000-4000-8000-000000000001`]);
    const project = (await owner.query("INSERT INTO projects(tenant_id,brief) VALUES($1,'legacy project') RETURNING id", [tenant])).rows[0].id;
    const script = (await owner.query("INSERT INTO scripts(tenant_id,project_id) VALUES($1,$2) RETURNING id", [tenant, project])).rows[0].id;
    const scene = (await owner.query("INSERT INTO scenes(tenant_id,project_id,position) VALUES($1,$2,1) RETURNING id", [tenant, project])).rows[0].id;
    const shot = (await owner.query("INSERT INTO shots(tenant_id,scene_id,position) VALUES($1,$2,1) RETURNING id", [tenant, scene])).rows[0].id;
    const hash = (s: string) => createHash("sha256").update(s).digest("hex");
    await owner.query("INSERT INTO project_versions(tenant_id,project_id,version_no,brief,hash) VALUES($1,$2,1,'legacy project',$3)", [tenant, project, hash("legacy project")]);
    expected.push({ tenant_id: tenant, kind: "project", logical_id: project, version_no: 1, hash: hash("legacy project") });
    for (const version of [1,2]) {
      const body = `legacy script ${version}`, instructions = `legacy shot ${version}`;
      await owner.query("INSERT INTO script_versions(tenant_id,script_id,revision,body,hash) VALUES($1,$2,$3,$4,$5)", [tenant, script, version, body, hash(body)]);
      await owner.query("INSERT INTO shot_versions(tenant_id,shot_id,version_no,duration_frames,instructions,hash) VALUES($1,$2,$3,24,$4,$5)", [tenant, shot, version, instructions, hash(`24:${instructions}`)]);
      expected.push({ tenant_id: tenant, kind: "script", logical_id: script, version_no: version, hash: hash(body) }, { tenant_id: tenant, kind: "shot", logical_id: shot, version_no: version, hash: hash(`24:${instructions}`) });
    }
  }
});
afterAll(async () => { await owner?.end(); await app?.end(); });

describe("CM-D09: populated M1 upgrade", () => {
  it("backfills every missing version in two tenants, preserves source hashes and remains idempotent", async () => {
    await migrate(OWNER_URL);
    const columns = "tenant_id,kind,logical_id,version_no,hash";
    const registry = (await owner.query(`SELECT ${columns} FROM artifact_versions`)).rows;
    expect(registry).toHaveLength(expected.length);
    expect(registry).toEqual(expect.arrayContaining(expected));
    expect((await owner.query("SELECT body FROM script_versions ORDER BY revision")).rows.map(r=>r.body)).toEqual(["legacy script 1","legacy script 1","legacy script 2","legacy script 2"]);
    expect((await owner.query("SELECT count(*)::int n FROM shot_versions")).rows[0].n).toBe(4);
    const before = (await owner.query("SELECT id,hash FROM artifact_versions ORDER BY id")).rows;
    await migrate(OWNER_URL);
    expect((await owner.query("SELECT id,hash FROM artifact_versions ORDER BY id")).rows).toEqual(before);
    for (const tenant of tenants) {
      const rows = (await withTenant(app, tenant, c => c.query(`SELECT ${columns} FROM artifact_versions`))).rows;
      expect(rows).toHaveLength(5);
      expect(rows.every(r => r.tenant_id === tenant)).toBe(true);
    }
    const ledger = (await owner.query("SELECT name,sha256 FROM schema_migrations ORDER BY name")).rows;
    expect(ledger).toHaveLength(readdirSync(dir).filter(f=>f.endsWith(".sql")).length);
    for (const row of ledger) expect(row.sha256).toBe(createHash("sha256").update(readFileSync(`${dir}/${row.name}`)).digest("hex"));
  });
  it("fails closed on an already-applied migration checksum mismatch", async () => {
    await owner.query("UPDATE schema_migrations SET sha256=repeat('0',64) WHERE name='0001_tenants.sql'");
    try { await expect(migrate(OWNER_URL)).rejects.toThrow(/checksum mismatch: 0001_tenants.sql/); }
    finally { await owner.query("UPDATE schema_migrations SET sha256=$1 WHERE name='0001_tenants.sql'", [createHash("sha256").update(readFileSync(`${dir}/0001_tenants.sql`)).digest("hex")]); }
  });

  it("flags every pre-existing asset version as unverified without changing it", async () => {
    await migrate(OWNER_URL);
    for (const a of legacyAssets) {
      const rows = (await owner.query("SELECT status, reason FROM media_verifications WHERE asset_version_id=$1", [a.id])).rows;
      expect(rows.map(r => r.status)).toEqual(["legacy_unverified"]);
      expect(rows[0].reason).toMatch(/before media decoding/);
      expect((await owner.query("SELECT id FROM asset_versions WHERE id=$1 AND tenant_id=$2", [a.id, a.tenant_id])).rowCount).toBe(1);
    }
    expect((await owner.query("SELECT count(*)::int n FROM media_verifications")).rows[0].n).toBe(legacyAssets.length);
    // Finished uploads from before 0014 are linked to the one asset version made from their content.
    for (const a of legacyAssets) expect((await owner.query("SELECT asset_version_id FROM upload_intents WHERE tenant_id=$1", [a.tenant_id])).rows[0].asset_version_id).toBe(a.id);
  });
});
