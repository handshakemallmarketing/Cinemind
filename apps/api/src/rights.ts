import type { PoolClient } from "pg";
import { Problem } from "./problem";

export type Subject = { kind: "asset_version" | "actor"; id: string };
export type RightsInput = { source?: string; purposes?: string[]; regions?: string[]; term_start?: string; term_end?: string; terms?: string; consent_ref?: string };

// A record is valid at T when it has not been revoked and T falls inside its term (the end itself is outside).
export async function isCleared(c: PoolClient, subject: Subject, now: Date): Promise<boolean> {
  const col = subject.kind === "actor" ? "actor_id" : "asset_version_id";
  const r = await c.query(
    `SELECT 1 FROM rights_records r
     WHERE r.${col} = $1 AND r.term_start <= $2 AND (r.term_end IS NULL OR r.term_end > $2)
       AND NOT EXISTS (SELECT 1 FROM rights_events e WHERE e.rights_id = r.id) LIMIT 1`,
    [subject.id, now],
  );
  return r.rowCount === 1;
}

function dateOrNull(v: string | undefined, field: string): string | null {
  if (v === undefined) return null;
  const t = new Date(v);
  if (Number.isNaN(t.getTime())) throw new Problem(422, "INVALID", `${field} is not a date`);
  return t.toISOString();
}

// Writes one rights record. The subject must be visible to this tenant (row-level security hides other tenants' rows).
export async function insertRights(c: PoolClient, tenantId: string, principalId: string, subject: Subject, b: RightsInput): Promise<string> {
  if (!b.source || !b.source.trim()) throw new Problem(422, "INVALID", "A source is required for rights");
  const start = dateOrNull(b.term_start, "term_start"), end = dateOrNull(b.term_end, "term_end");
  if (start && end && new Date(end) <= new Date(start)) throw new Problem(422, "INVALID", "The term must end after it starts");
  const table = subject.kind === "actor" ? "actors" : "asset_versions";
  const found = await c.query(`SELECT 1 FROM ${table} WHERE id = $1`, [subject.id]);
  if (!found.rowCount) throw new Problem(404, "NOT_FOUND", "Subject not found");
  const r = await c.query(
    `INSERT INTO rights_records(tenant_id, asset_version_id, actor_id, source, purposes, regions, term_start, term_end, terms, consent_ref, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7::timestamptz, now()),$8,$9,$10,$11) RETURNING id`,
    [tenantId, subject.kind === "asset_version" ? subject.id : null, subject.kind === "actor" ? subject.id : null, b.source, b.purposes ?? [], b.regions ?? [], start, end, b.terms ?? null, b.consent_ref ?? null, principalId],
  );
  return r.rows[0].id as string;
}
