import type { PoolClient } from "pg";

export type Kind = "project" | "script" | "shot";

// Every route that creates a version calls this, so the registry and (later) stale marking never miss one.
export async function registerVersion(
  c: PoolClient,
  v: { tenantId: string; principalId: string; kind: Kind; logicalId: string; versionNo: number; hash: string },
): Promise<{ id: string; supersededId: string | null }> {
  const r = await c.query(
    "INSERT INTO artifact_versions(tenant_id, type, hash, logical_id, kind, version_no, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
    [v.tenantId, v.kind, v.hash, v.logicalId, v.kind, v.versionNo, v.principalId],
  );
  const prev = await c.query("SELECT id FROM artifact_versions WHERE tenant_id=$1 AND logical_id=$2 AND version_no=$3", [v.tenantId, v.logicalId, v.versionNo - 1]);
  return { id: r.rows[0].id as string, supersededId: (prev.rows[0]?.id as string | undefined) ?? null };
}
