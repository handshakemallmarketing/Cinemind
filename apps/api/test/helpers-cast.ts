import type pg from "pg";

// Test-only: puts an asset version straight into the database (the upload path has its own tests).
export async function assetVersion(owner: pg.Pool, tenantId: string, n = Math.random().toString(36).slice(2)): Promise<string> {
  const a = (await owner.query("INSERT INTO assets(tenant_id, kind) VALUES ($1,'image') RETURNING id", [tenantId])).rows[0].id;
  const sha = (n + "0".repeat(64)).slice(0, 64);
  const id: string = (await owner.query(
    "INSERT INTO asset_versions(tenant_id, asset_id, object_key, sha256, bytes, mime) VALUES ($1,$2,$3,$4,10,'image/png') RETURNING id",
    [tenantId, a, `tenant/${tenantId}/blobs/${sha}`, sha])).rows[0].id;
  // Test-only shortcut: these tests are about rights and lineage, not decoding, so
  // the evidence row stands in for a decode that the media tests exercise for real.
  await owner.query("INSERT INTO media_verifications(tenant_id,asset_version_id,object_key,status,decoder,probe) SELECT tenant_id,id,object_key,'verified','test fixture','{}' FROM asset_versions WHERE id=$1", [id]);
  return id;
}
