import type { PoolClient } from "pg";
import { impactOf, staleApprovalsOf, type ImpactRow } from "./graph";
import { isCleared, latestRelyingOn, unclearedFor, type Subject, type Uncleared } from "./rights";

// Latest identity versions that rely on a rights record and would not be cleared without it.
export async function affectedByRecord(c: PoolClient, rightsId: string, now: Date): Promise<string[]> {
  const rec = await c.query("SELECT asset_version_id, actor_id FROM rights_records WHERE id = $1", [rightsId]);
  if (!rec.rows[0]) return [];
  const subject: Subject = rec.rows[0].actor_id ? { kind: "actor", id: rec.rows[0].actor_id } : { kind: "asset_version", id: rec.rows[0].asset_version_id };
  const out: string[] = [];
  for (const id of await latestRelyingOn(c, subject)) {
    // Only count this record's own loss: another valid record for the same subject keeps the version cleared.
    if (!(await isCleared(c, subject, now, rightsId))) {
      if ((await unclearedFor(c, id, now, rightsId)).some((u) => u.reason === "no_valid_rights" && u.subject.id === subject.id)) out.push(id);
    }
  }
  return out;
}

// Latest identity versions whose rights have lapsed, whether or not they hold an approval themselves (shots may hang off them).
export async function lapsedIdentityVersions(c: PoolClient, now: Date): Promise<string[]> {
  const latest = await c.query(
    `SELECT v.artifact_version_id AS id FROM identity_versions v
     WHERE v.version_no = (SELECT max(version_no) FROM identity_versions m WHERE m.character_id = v.character_id)`);
  const out: string[] = [];
  for (const r of latest.rows) if ((await unclearedFor(c, r.id, now)).some((u) => u.reason === "no_valid_rights")) out.push(r.id);
  return out;
}

// Latest DNA versions above this version (through any chain of edges) that are not cleared.
export async function unclearedUpstream(c: PoolClient, versionId: string, now: Date): Promise<Uncleared[]> {
  const up = await c.query(
    `WITH RECURSIVE r(id) AS (
       SELECT from_version_id FROM dependencies WHERE to_version_id = $1
       UNION SELECT d.from_version_id FROM dependencies d JOIN r ON d.to_version_id = r.id
     ) SELECT av.id FROM r JOIN artifact_versions av ON av.id = r.id WHERE av.kind = 'character_dna'`, [versionId]);
  const out: Uncleared[] = [];
  for (const r of up.rows) out.push(...(await unclearedFor(c, r.id, now)).filter((u) => u.reason === "no_valid_rights"));
  return out;
}

// The given versions plus everything downstream of them, each once, with whether it holds a current approval.
export async function withDownstream(c: PoolClient, versionIds: string[]): Promise<ImpactRow[]> {
  const seen = new Map<string, ImpactRow>();
  for (const id of versionIds) {
    const own = await c.query(
      `SELECT av.id AS "versionId", av.kind, av.logical_id AS "logicalId",
         EXISTS (SELECT 1 FROM approvals a WHERE a.subject_version_id = av.id AND a.decision = 'APPROVED'
                   AND (a.expires_at IS NULL OR a.expires_at > now())
                   AND NOT EXISTS (SELECT 1 FROM approval_events e WHERE e.approval_id = a.id)) AS "hasCurrentApproval"
       FROM artifact_versions av WHERE av.id = $1`, [id]);
    for (const row of [...own.rows, ...(await impactOf(c, id))]) seen.set(row.versionId, row as ImpactRow);
  }
  return [...seen.values()];
}

// Marks every current approval of the given versions, and of everything downstream, stale for a rights reason.
export async function staleForRights(c: PoolClient, a: { tenantId: string; principalId: string; versionIds: string[]; reason: string }): Promise<number> {
  let n = 0;
  for (const row of await withDownstream(c, a.versionIds)) {
    if (row.hasCurrentApproval) n += await staleApprovalsOf(c, a.tenantId, a.principalId, row.versionId, null, a.reason);
  }
  return n;
}
