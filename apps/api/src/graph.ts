import type { PoolClient } from "pg";
import { Problem } from "./problem";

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

// Adds "to depends on from". Inserts for one tenant are serialised so two edges cannot together make a cycle.
export async function addDependency(
  c: PoolClient,
  d: { tenantId: string; principalId: string; fromVersionId: string; toVersionId: string; edgeType: string; reason: string },
): Promise<{ id: string }> {
  if (d.fromVersionId === d.toVersionId) throw new Problem(422, "INVALID", "A version cannot depend on itself");
  const found = await c.query("SELECT id FROM artifact_versions WHERE id = ANY($1::uuid[])", [[d.fromVersionId, d.toVersionId]]);
  if (found.rowCount !== 2) throw new Problem(404, "NOT_FOUND", "Version not found");
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`deps:${d.tenantId}`]);
  const cycle = await c.query(
    `WITH RECURSIVE r(id) AS (
       SELECT $1::uuid
       UNION
       SELECT dd.to_version_id FROM dependencies dd JOIN r ON dd.from_version_id = r.id
     ) SELECT 1 FROM r WHERE id = $2::uuid`,
    [d.toVersionId, d.fromVersionId],
  );
  if (cycle.rowCount) throw new Problem(409, "CYCLE", "That dependency would make a loop", "A version cannot depend, even indirectly, on something that depends on it.");
  const dup = await c.query("SELECT 1 FROM dependencies WHERE from_version_id=$1 AND to_version_id=$2 AND edge_type=$3", [d.fromVersionId, d.toVersionId, d.edgeType]);
  if (dup.rowCount) throw new Problem(409, "STATE_CONFLICT", "That dependency already exists");
  const r = await c.query(
    "INSERT INTO dependencies(tenant_id, from_version_id, to_version_id, edge_type, reason, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
    [d.tenantId, d.fromVersionId, d.toVersionId, d.edgeType, d.reason, d.principalId],
  );
  return { id: r.rows[0].id as string };
}

// An approval counts only while it is APPROVED, unexpired, and has no later STALE or REVOKED event.
export async function isCurrentApproval(c: PoolClient, approvalId: string, now: Date): Promise<boolean> {
  const r = await c.query(
    `SELECT 1 FROM approvals a
     WHERE a.id = $1 AND a.decision = 'APPROVED' AND (a.expires_at IS NULL OR a.expires_at > $2)
       AND NOT EXISTS (SELECT 1 FROM approval_events e WHERE e.approval_id = a.id)`,
    [approvalId, now],
  );
  return r.rowCount === 1;
}
