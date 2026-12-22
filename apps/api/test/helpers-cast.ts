import type pg from "pg";

// Test-only: puts an asset version straight into the database (the upload path has its own tests).
export async function assetVersion(owner: pg.Pool, tenantId: string, n = Math.random().toString(36).slice(2)): Promise<string> {
  const a = (await owner.query("INSERT INTO assets(tenant_id, kind) VALUES ($1,'image') RETURNING id", [tenantId])).rows[0].id;
  const sha = (n + "0".repeat(64)).slice(0, 64);
  return (await owner.query(
    "INSERT INTO asset_versions(tenant_id, asset_id, object_key, sha256, bytes, mime) VALUES ($1,$2,$3,$4,10,'image/png') RETURNING id",
    [tenantId, a, `tenant/${tenantId}/blobs/${sha}`, sha])).rows[0].id;
}
