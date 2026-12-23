import { unverifiedAmong } from "./media-evidence";
import type { PoolClient } from "pg";
import { Problem } from "./problem";

export type Subject = { kind: "asset_version" | "actor"; id: string };
// PostgreSQL now() is fixed at transaction BEGIN, which can precede a long
// advisory-lock wait. Use the database wall clock at the actual decision point,
// with millisecond precision shared by JS Date and persisted timestamps.
export async function decisionTime(c: PoolClient): Promise<Date> {
  const r = await c.query("SELECT date_trunc('milliseconds',clock_timestamp()) AS at");
  return r.rows[0].at as Date;
}

export type RightsInput = { source?: string; purposes?: string[]; regions?: string[]; term_start?: string; term_end?: string; terms?: string; consent_ref?: string };

// A record is valid at T when it has not been revoked and T falls inside its term (the end itself is outside).
export async function isCleared(c: PoolClient, subject: Subject, now: Date, excludeRightsId: string | null = null): Promise<boolean> {
  const col = subject.kind === "actor" ? "actor_id" : "asset_version_id";
  const r = await c.query(
    `SELECT 1 FROM rights_records r
     WHERE r.${col} = $1 AND r.created_at <= $2 AND r.term_start <= $2 AND (r.term_end IS NULL OR r.term_end > $2)
       AND NOT EXISTS (SELECT 1 FROM rights_events e WHERE e.rights_id = r.id)
       AND ($3::uuid IS NULL OR r.id <> $3) LIMIT 1`,
    [subject.id, now, excludeRightsId],
  );
  return r.rowCount === 1;
}

// A current approval requires uninterrupted coverage from its exact database
// creation timestamp through the evaluation instant. Grants cannot cover time
// before they were recorded, and revoked rights cover only their prior term.
// Unioning adjacent/overlapping half-open ranges permits continuous renewals
// but a real gap can never resurrect an approval, even without a sweep.
export async function isClearedThroughout(c: PoolClient, subject: Subject, approvalId: string, now: Date): Promise<boolean> {
  const col = subject.kind === "actor" ? "actor_id" : "asset_version_id";
  const r = await c.query(`WITH spans AS (
    SELECT GREATEST(r.term_start,r.created_at) AS starts,
           LEAST(COALESCE(r.term_end,'infinity'::timestamptz),
                 COALESCE((SELECT min(e.created_at) FROM rights_events e WHERE e.rights_id=r.id),'infinity'::timestamptz)) AS ends
      FROM rights_records r WHERE r.${col}=$1
  ), covered AS (
    SELECT range_agg(tstzrange(starts,ends,'[)')) AS periods FROM spans WHERE starts<ends
  )
  SELECT CASE WHEN a.created_at <= $3::timestamptz
    THEN COALESCE(covered.periods @> tstzrange(a.created_at,$3::timestamptz,'[]'),false)
    ELSE false END AS usable
  FROM approvals a CROSS JOIN covered WHERE a.id=$2`,[subject.id,approvalId,now]);
  return r.rows[0]?.usable === true;
}

function dateOrNull(v: string | undefined, field: string): string | null {
  if (v === undefined) return null;
  const t = new Date(v);
  if (Number.isNaN(t.getTime())) throw new Problem(422, "INVALID", `${field} is not a date`);
  return t.toISOString();
}

// Writes one rights record. The subject must be visible to this tenant (row-level security hides other tenants' rows).
export async function insertRights(c: PoolClient, tenantId: string, principalId: string, subject: Subject, b: RightsInput, effectiveAt?: Date): Promise<string> {
  const at = effectiveAt ?? await decisionTime(c);
  if (!b.source || !b.source.trim()) throw new Problem(422, "INVALID", "A source is required for rights");
  const start = dateOrNull(b.term_start, "term_start"), end = dateOrNull(b.term_end, "term_end");
  if (end && new Date(end) <= new Date(start ?? at)) throw new Problem(422, "INVALID", "The term must end after it starts");
  const table = subject.kind === "actor" ? "actors" : "asset_versions";
  const found = await c.query(`SELECT 1 FROM ${table} WHERE id = $1`, [subject.id]);
  if (!found.rowCount) throw new Problem(404, "NOT_FOUND", "Subject not found");
  const r = await c.query(
    `INSERT INTO rights_records(tenant_id, asset_version_id, actor_id, source, purposes, regions, term_start, term_end, terms, consent_ref, created_by, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7::timestamptz, $12::timestamptz),$8,$9,$10,$11,$12) RETURNING id`,
    [tenantId, subject.kind === "asset_version" ? subject.id : null, subject.kind === "actor" ? subject.id : null, b.source, b.purposes ?? [], b.regions ?? [], start, end, b.terms ?? null, b.consent_ref ?? null, principalId, at],
  );
  return r.rows[0].id as string;
}

export type Uncleared = { subject: { kind: Subject["kind"] | "version"; id: string }; reason: "no_valid_rights" | "no_references" | "media_unverified" };

// What stops an identity version from being approved or counted as approved. Other kinds of version are never held up by rights.
export async function unclearedFor(c: PoolClient, artifactVersionId: string, now: Date, excludeRightsId: string | null = null, approvalId: string | null = null): Promise<Uncleared[]> {
  const iv = await c.query(
    `SELECT v.id, a.id AS actor_id, a.identity_type FROM identity_versions v
     JOIN characters ch ON ch.id = v.character_id JOIN actors a ON a.id = ch.actor_id WHERE v.artifact_version_id = $1`, [artifactVersionId]);
  if (!iv.rows[0]) return [];
  const cleared = (subject:Subject) => approvalId ? isClearedThroughout(c,subject,approvalId,now) : isCleared(c,subject,now,excludeRightsId);
  const out: Uncleared[] = [];
  const refs = await c.query("SELECT asset_version_id FROM identity_version_refs WHERE identity_version_id = $1 ORDER BY asset_version_id", [iv.rows[0].id]);
  if (refs.rowCount === 0) out.push({ subject: { kind: "version", id: artifactVersionId }, reason: "no_references" });
  // A reference whose media failed or lost its decoding check cannot back an approval, even on a DNA version saved earlier.
  const unverified = new Set(await unverifiedAmong(c, refs.rows.map((r) => r.asset_version_id as string)));
  for (const r of refs.rows) {
    if (unverified.has(r.asset_version_id)) out.push({ subject: { kind: "asset_version", id: r.asset_version_id }, reason: "media_unverified" });
    if (!(await cleared({ kind: "asset_version", id: r.asset_version_id }))) out.push({ subject: { kind: "asset_version", id: r.asset_version_id }, reason: "no_valid_rights" });
  }
  if (iv.rows[0].identity_type === "licensed" && !(await cleared({ kind: "actor", id: iv.rows[0].actor_id }))) {
    out.push({ subject: { kind: "actor", id: iv.rows[0].actor_id }, reason: "no_valid_rights" });
  }
  return out;
}

// M2b-1's development graph carries links forward when a DNA revision is saved.
// Older links are retained, but only the latest DNA of each character governs a
// new approval. This is NOT an immutable production-lineage evaluator.
export async function unclearedUpstream(c: PoolClient, versionId: string, now: Date, approvalId: string|null = null): Promise<Uncleared[]> {
  const up = await c.query(
    `WITH RECURSIVE r(id) AS (
       SELECT from_version_id FROM dependencies WHERE to_version_id = $1
       UNION SELECT d.from_version_id FROM dependencies d JOIN r ON d.to_version_id = r.id
     ) SELECT av.id FROM r JOIN artifact_versions av ON av.id = r.id
       WHERE av.kind = 'character_dna'
         AND NOT EXISTS (SELECT 1 FROM artifact_versions newer
                         WHERE newer.kind = av.kind AND newer.logical_id = av.logical_id
                           AND newer.version_no > av.version_no)`, [versionId]);
  const out: Uncleared[] = [];
  for (const r of up.rows) out.push(...await unclearedFor(c, r.id, now, null, approvalId));
  return out;
}

// Shared rights check for approval writes and reads. Rights expiry takes effect
// for dependent shots immediately, even before an expiry sweep writes events.
export async function unclearedApprovalRights(c: PoolClient, versionId: string, now: Date, approvalId: string|null = null): Promise<Uncleared[]> {
  return [...await unclearedFor(c, versionId, now, null, approvalId), ...await unclearedUpstream(c, versionId, now, approvalId)];
}

// Latest identity versions (registry ids) that rely on the subject; superseded versions no longer feed any shot.
export async function latestRelyingOn(c: PoolClient, subject: Subject): Promise<string[]> {
  const r = await c.query(
    `SELECT DISTINCT v.artifact_version_id AS id FROM identity_versions v
     LEFT JOIN identity_version_refs r ON r.identity_version_id = v.id
     JOIN characters ch ON ch.id = v.character_id
     WHERE v.version_no = (SELECT max(version_no) FROM identity_versions m WHERE m.character_id = v.character_id)
       AND (($2 = 'asset_version' AND r.asset_version_id = $1) OR ($2 = 'actor' AND ch.actor_id = $1))`,
    [subject.id, subject.kind]);
  return r.rows.map((x) => x.id as string);
}
