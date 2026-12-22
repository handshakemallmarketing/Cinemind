import type { PoolClient } from "pg";
import { Problem } from "./problem";
import { unclearedApprovalRights } from "./rights";

export type Kind = "project" | "script" | "shot" | "character_dna";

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
  const supersededId = (prev.rows[0]?.id as string | undefined) ?? null;
  // Same transaction as the new version, so a failure never leaves a version without its stale marks (or the reverse).
  if (supersededId) {
    // Same lock as addDependency and approvals, so an edge or approval cannot slip in between the check and the marks.
    await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`deps:${v.tenantId}`]);
    await markStale(c, v.tenantId, v.principalId, supersededId, r.rows[0].id as string);
    await carryEdgesForward(c, v.tenantId, v.principalId, supersededId, r.rows[0].id as string);
  }
  return { id: r.rows[0].id as string, supersededId };
}

// The new version keeps the old one's links, so the next change upstream still reaches whatever hangs off it.
async function carryEdgesForward(c: PoolClient, tenantId: string, principalId: string, oldId: string, newId: string): Promise<void> {
  await c.query(
    `INSERT INTO dependencies(tenant_id, from_version_id, to_version_id, edge_type, reason, created_by)
     SELECT tenant_id, $2, to_version_id, edge_type, reason, $3 FROM dependencies WHERE from_version_id = $1
     ON CONFLICT DO NOTHING`, [oldId, newId, principalId]);
  await c.query(
    `INSERT INTO dependencies(tenant_id, from_version_id, to_version_id, edge_type, reason, created_by)
     SELECT tenant_id, from_version_id, $2, edge_type, reason, $3 FROM dependencies WHERE to_version_id = $1
     ON CONFLICT DO NOTHING`, [oldId, newId, principalId]);
}

// Adds "to depends on from". Inserts for one tenant are serialised so two edges cannot together make a cycle.
export async function addDependency(
  c: PoolClient,
  d: { tenantId: string; principalId: string; fromVersionId: string; toVersionId: string; edgeType: string; reason: string },
): Promise<{ id: string }> {
  if (d.fromVersionId === d.toVersionId) throw new Problem(422, "INVALID", "A version cannot depend on itself");
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`deps:${d.tenantId}`]);
  // Checked under the lock, so a save that replaced either end has already finished and is visible here.
  const found = await c.query(
    `SELECT av.id, EXISTS (SELECT 1 FROM artifact_versions n WHERE n.logical_id = av.logical_id AND n.version_no > av.version_no) AS replaced
     FROM artifact_versions av WHERE av.id = ANY($1::uuid[])`, [[d.fromVersionId, d.toVersionId]]);
  if (found.rowCount !== 2) throw new Problem(404, "NOT_FOUND", "Version not found");
  if (found.rows.some((r) => r.replaced)) throw new Problem(409, "STATE_CONFLICT", "One of those versions has been replaced", "Link the latest versions instead.");
  // A character's look can only reach shots of its own project.
  const mixed = await c.query(
    `SELECT 1 FROM artifact_versions f JOIN artifact_versions t ON t.id = $2
     JOIN characters ch ON ch.id = f.logical_id
     JOIN shots sh ON sh.id = t.logical_id JOIN scenes sc ON sc.id = sh.scene_id
     WHERE f.id = $1 AND f.kind = 'character_dna' AND t.kind = 'shot' AND ch.project_id <> sc.project_id`,
    [d.fromVersionId, d.toVersionId]);
  if (mixed.rowCount) throw new Problem(409, "STATE_CONFLICT", "That character belongs to a different project", "Link a shot from the same project.");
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
  // Adding inputs to a previously approved creative version changes its review
  // context. End its approval and those depending on it in this same locked
  // transaction. This does not make the development graph production lineage.
  await staleApprovalsOf(c, d.tenantId, d.principalId, d.toVersionId, d.fromVersionId, "dependency added");
  for (const dependent of await impactOf(c, d.toVersionId)) {
    if (dependent.hasOpenApproval) await staleApprovalsOf(c, d.tenantId, d.principalId, dependent.versionId, d.fromVersionId, "upstream dependency added");
  }
  return { id: r.rows[0].id as string };
}

// Not yet ended by an event or its own expiry (rights are not looked at here, so a lapsed approval can still be revoked).
export async function isOpenApproval(c: PoolClient, approvalId: string, now: Date): Promise<boolean> {
  const r = await c.query(
    `SELECT 1 FROM approvals a
     WHERE a.id = $1 AND a.decision = 'APPROVED' AND (a.expires_at IS NULL OR a.expires_at > $2)
       AND NOT EXISTS (SELECT 1 FROM approval_events e WHERE e.approval_id = a.id)`,
    [approvalId, now],
  );
  return r.rowCount === 1;
}

// An approval counts only while it is open and the applicable identity rights still hold.
export async function isCurrentApproval(c: PoolClient, approvalId: string, now: Date): Promise<boolean> {
  if (!(await isOpenApproval(c, approvalId, now))) return false;
  // Rights can lapse with no event written, so own and upstream identity rights are checked at read time.
  const sub = await c.query("SELECT subject_version_id FROM approvals WHERE id = $1", [approvalId]);
  return (await unclearedApprovalRights(c, sub.rows[0].subject_version_id as string, now, approvalId)).length === 0;
}

export type ImpactRow = { versionId: string; kind: string; logicalId: string; hasOpenApproval: boolean; hasCurrentApproval: boolean };

// Keep event persistence eligibility distinct from present-use eligibility. An
// open approval with lapsed rights must still receive a terminal STALE event.
export async function evaluateImpactRows(c: PoolClient, rows: Omit<ImpactRow, "hasCurrentApproval">[], now = new Date()): Promise<ImpactRow[]> {
  const result: ImpactRow[] = [];
  for (const row of rows) {
    let hasCurrentApproval = false;
    if (row.hasOpenApproval) {
      const approvals=await c.query("SELECT id FROM approvals WHERE subject_version_id=$1 AND decision='APPROVED'",[row.versionId]);
      for (const a of approvals.rows) if (await isCurrentApproval(c,a.id,now)) { hasCurrentApproval=true; break; }
    }
    result.push({...row,hasCurrentApproval});
  }
  return result;
}

// Everything that depends, directly or through others, on the given version. Each appears once.
export async function impactOf(c: PoolClient, versionId: string): Promise<ImpactRow[]> {
  const r = await c.query(
    `WITH RECURSIVE r(id) AS (
       SELECT to_version_id FROM dependencies WHERE from_version_id = $1
       UNION
       SELECT d.to_version_id FROM dependencies d JOIN r ON d.from_version_id = r.id
     )
     SELECT av.id AS "versionId", av.kind, av.logical_id AS "logicalId",
       EXISTS (SELECT 1 FROM approvals a WHERE a.subject_version_id = av.id AND a.decision = 'APPROVED'
                 AND (a.expires_at IS NULL OR a.expires_at > now())
                 AND NOT EXISTS (SELECT 1 FROM approval_events e WHERE e.approval_id = a.id)) AS "hasOpenApproval"
     FROM r JOIN artifact_versions av ON av.id = r.id ORDER BY av.created_at, av.id`,
    [versionId],
  );
  return evaluateImpactRows(c, r.rows);
}

// The one place STALE events are written: every current approval of the version gets one, with the reason and (if any) the version that caused it.
export async function staleApprovalsOf(c: PoolClient, tenantId: string, principalId: string, versionId: string, causeId: string | null, reason: string): Promise<number> {
  const r = await c.query(
    `INSERT INTO approval_events(tenant_id, approval_id, kind, reason, cause_version_id, created_by)
     SELECT $1, a.id, 'STALE', $5, $2, $3 FROM approvals a
     WHERE a.subject_version_id = $4 AND a.decision = 'APPROVED' AND (a.expires_at IS NULL OR a.expires_at > now())
       AND NOT EXISTS (SELECT 1 FROM approval_events e WHERE e.approval_id = a.id)`,
    [tenantId, causeId, principalId, versionId, reason],
  );
  return r.rowCount ?? 0;
}

async function markStale(c: PoolClient, tenantId: string, principalId: string, supersededId: string, causeId: string): Promise<void> {
  for (const dep of await impactOf(c, supersededId)) {
    if (!dep.hasOpenApproval) continue;
    await staleApprovalsOf(c, tenantId, principalId, dep.versionId, causeId, "upstream changed");
  }
}
