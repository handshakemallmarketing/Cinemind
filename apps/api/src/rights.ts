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

// What a rights record can allow. A record covers a use only if it names it; a record that names nothing covers nothing.
//   internal_review  looking at the material inside the company: creative review, choosing takes, simulated runs, private previews
//   live_generation  sending the material to an outside provider to make new footage
//   private_export   making a finished film file for the company's own use
//   public_release   showing or distributing a finished film
export const PURPOSES = ["internal_review", "live_generation", "private_export", "public_release"] as const;
export type Purpose = typeof PURPOSES[number];
export const WORLD = "WORLD";
// Uses that leave the building. These also need the places the film will be shown to be covered.
export const TERRITORIAL: readonly Purpose[] = ["private_export", "public_release"];
export type Cover = { use: Purpose; territories?: string[] };
export const INTERNAL: Cover = { use: "internal_review" };
// A region is a two-letter country code in capitals, or WORLD for every place.
export const isRegion = (v: unknown): v is string => typeof v === "string" && (v === WORLD || /^[A-Z]{2}$/.test(v));

export type RightsInput = { source?: string; purposes?: string[]; regions?: string[]; term_start?: string; term_end?: string; terms?: string; consent_ref?: string };

// A record is valid at T when it has not been revoked and T falls inside its term (the end itself is outside).
// The cover says what the material is being used for. A record that does not name that use, or (for uses that
// leave the building) does not name every place the film will be shown, does not count, however long its term.
// `cover` is required on purpose: a caller that forgot it would quietly check less than it should.
export async function isCleared(c: PoolClient, subject: Subject, now: Date, excludeRightsId: string | null, cover: Cover): Promise<boolean> {
  const col = subject.kind === "actor" ? "actor_id" : "asset_version_id";
  const r = await c.query(
    `SELECT 1 FROM rights_records r
     WHERE r.${col} = $1 AND r.created_at <= $2 AND r.term_start <= $2 AND (r.term_end IS NULL OR r.term_end > $2)
       AND NOT EXISTS (SELECT 1 FROM rights_events e WHERE e.rights_id = r.id)
       AND ($3::uuid IS NULL OR r.id <> $3)
       AND ${COVERS} LIMIT 1`,
    [subject.id, now, excludeRightsId, cover.use, TERRITORIAL.includes(cover.use) ? (cover.territories ?? []) : []],
  );
  return r.rowCount === 1;
}
// The use is named, and every place is covered (the same record must cover all of them; separate records are not added together).
const COVERS_PLACES = `($4::text = ANY(r.purposes) AND ($5::text[] = '{}' OR '${WORLD}' = ANY(r.regions) OR r.regions @> $5::text[]))`;
// A record whose consent has been checked by a second person: the latest check says VERIFIED and no evidence was added after it.
// Anything that leaves the building needs this; looking at material inside the company does not.
const CONSENT_VERIFIED = `(SELECT v.decision = 'VERIFIED' AND NOT EXISTS (SELECT 1 FROM rights_evidence ev WHERE ev.tenant_id = r.tenant_id AND ev.rights_id = r.id AND ev.created_at > v.created_at)
    FROM rights_verifications v WHERE v.tenant_id = r.tenant_id AND v.rights_id = r.id ORDER BY v.seq DESC LIMIT 1)`;
const COVERS = `(${COVERS_PLACES} AND ($4::text = 'internal_review' OR COALESCE(${CONSENT_VERIFIED}, false)))`;

// Why a subject is not cleared. A lapse (nothing in term, or revoked) is the plainest case. Otherwise a record is in term
// but does not name the use, or names it without covering every place the film will be shown.
export async function whyNotCleared(c: PoolClient, subject: Subject, now: Date, excludeRightsId: string | null, cover: Cover): Promise<"no_valid_rights" | "purpose_not_granted" | "territory_not_granted" | "consent_not_verified"> {
  // An approval needs coverage the whole way through, so it can fail even when the rights are fine right now. That is a lapse.
  if (await isCleared(c, subject, now, excludeRightsId, cover)) return "no_valid_rights";
  const col = subject.kind === "actor" ? "actor_id" : "asset_version_id";
  const inTerm = await c.query(
    `SELECT 1 FROM rights_records r WHERE r.${col} = $1 AND r.created_at <= $2 AND r.term_start <= $2 AND (r.term_end IS NULL OR r.term_end > $2)
       AND NOT EXISTS (SELECT 1 FROM rights_events e WHERE e.rights_id = r.id) AND ($3::uuid IS NULL OR r.id <> $3) LIMIT 1`, [subject.id, now, excludeRightsId]);
  if (!inTerm.rowCount) return "no_valid_rights";
  // A record names the use and covers the places but its consent has not been checked (or was checked and then more evidence arrived, or was rejected).
  const places = await c.query(
    `SELECT 1 FROM rights_records r WHERE r.${col} = $1 AND r.created_at <= $2 AND r.term_start <= $2 AND (r.term_end IS NULL OR r.term_end > $2)
       AND NOT EXISTS (SELECT 1 FROM rights_events e WHERE e.rights_id = r.id) AND ($3::uuid IS NULL OR r.id <> $3) AND ${COVERS_PLACES} LIMIT 1`,
    [subject.id, now, excludeRightsId, cover.use, TERRITORIAL.includes(cover.use) ? (cover.territories ?? []) : []]);
  if (places.rowCount) return "consent_not_verified";
  if (cover.territories?.length && TERRITORIAL.includes(cover.use)) {
    const named = await c.query(
      `SELECT 1 FROM rights_records r WHERE r.${col} = $1 AND r.created_at <= $2 AND r.term_start <= $2 AND (r.term_end IS NULL OR r.term_end > $2)
         AND NOT EXISTS (SELECT 1 FROM rights_events e WHERE e.rights_id = r.id) AND ($3::uuid IS NULL OR r.id <> $3) AND ${COVERS_PLACES.replaceAll("$5::text[]", "'{}'::text[]")} LIMIT 1`,
      [subject.id, now, excludeRightsId, cover.use]);
    if (named.rowCount) return "territory_not_granted";
  }
  return "purpose_not_granted";
}

// A current approval requires uninterrupted coverage from its exact database
// creation timestamp through the evaluation instant. Grants cannot cover time
// before they were recorded, and revoked rights cover only their prior term.
// Unioning adjacent/overlapping half-open ranges permits continuous renewals
// but a real gap can never resurrect an approval, even without a sweep.
export async function isClearedThroughout(c: PoolClient, subject: Subject, approvalId: string, now: Date, cover: Cover): Promise<boolean> {
  const col = subject.kind === "actor" ? "actor_id" : "asset_version_id";
  const r = await c.query(`WITH spans AS (
    SELECT GREATEST(r.term_start,r.created_at) AS starts,
           LEAST(COALESCE(r.term_end,'infinity'::timestamptz),
                 COALESCE((SELECT min(e.created_at) FROM rights_events e WHERE e.rights_id=r.id),'infinity'::timestamptz)) AS ends
      FROM rights_records r WHERE r.${col}=$1 AND ${COVERS}
  ), covered AS (
    SELECT range_agg(tstzrange(starts,ends,'[)')) AS periods FROM spans WHERE starts<ends
  )
  SELECT CASE WHEN a.created_at <= $3::timestamptz
    THEN COALESCE(covered.periods @> tstzrange(a.created_at,$3::timestamptz,'[]'),false)
    ELSE false END AS usable
  FROM approvals a CROSS JOIN covered WHERE a.id=$2`,[subject.id,approvalId,now,cover.use,TERRITORIAL.includes(cover.use) ? (cover.territories ?? []) : []]);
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
  // A record has to say what it allows. Silence would otherwise be read as "everything", and records are never edited afterwards.
  if (!Array.isArray(b.purposes) || b.purposes.length === 0) throw new Problem(422, "INVALID", "Say what these rights allow", `Give at least one of: ${PURPOSES.join(", ")}.`);
  const badPurpose = b.purposes.find((x) => !(PURPOSES as readonly string[]).includes(x));
  if (badPurpose !== undefined) throw new Problem(422, "INVALID", `"${String(badPurpose)}" is not a use these rights can allow`, `Use only: ${PURPOSES.join(", ")}.`);
  if (b.regions !== undefined && (!Array.isArray(b.regions) || b.regions.some((x) => !isRegion(x)))) throw new Problem(422, "INVALID", "Regions must be two-letter country codes in capitals, or WORLD", "For example GH, GB or WORLD.");
  const start = dateOrNull(b.term_start, "term_start"), end = dateOrNull(b.term_end, "term_end");
  if (end && new Date(end) <= new Date(start ?? at)) throw new Problem(422, "INVALID", "The term must end after it starts");
  const table = subject.kind === "actor" ? "actors" : "asset_versions";
  const found = await c.query(`SELECT 1 FROM ${table} WHERE id = $1`, [subject.id]);
  if (!found.rowCount) throw new Problem(404, "NOT_FOUND", "Subject not found");
  const r = await c.query(
    `INSERT INTO rights_records(tenant_id, asset_version_id, actor_id, source, purposes, regions, term_start, term_end, terms, consent_ref, created_by, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7::timestamptz, $12::timestamptz),$8,$9,$10,$11,$12) RETURNING id`,
    [tenantId, subject.kind === "asset_version" ? subject.id : null, subject.kind === "actor" ? subject.id : null, b.source, [...new Set(b.purposes)], [...new Set(b.regions ?? [])], start, end, b.terms ?? null, b.consent_ref ?? null, principalId, at],
  );
  return r.rows[0].id as string;
}

// Coverage that was in place and is now gone: the term ended or was revoked, or what is left no longer names the use.
// Missing references and unverified media are different problems and are not a loss of rights.
export const lostCoverage = (u: { reason: string }) => u.reason === "no_valid_rights" || u.reason === "purpose_not_granted";

export type Uncleared = { subject: { kind: Subject["kind"] | "version"; id: string }; reason: "no_valid_rights" | "purpose_not_granted" | "territory_not_granted" | "consent_not_verified" | "no_references" | "media_unverified" };

// What stops an identity version from being approved or counted as approved. Other kinds of version are never held up by rights.
export async function unclearedFor(c: PoolClient, artifactVersionId: string, now: Date, excludeRightsId: string | null, approvalId: string | null, cover: Cover): Promise<Uncleared[]> {
  const iv = await c.query(
    `SELECT v.id, a.id AS actor_id, a.identity_type FROM identity_versions v
     JOIN characters ch ON ch.id = v.character_id JOIN actors a ON a.id = ch.actor_id WHERE v.artifact_version_id = $1`, [artifactVersionId]);
  if (!iv.rows[0]) return [];
  const cleared = (subject:Subject) => approvalId ? isClearedThroughout(c,subject,approvalId,now,cover) : isCleared(c,subject,now,excludeRightsId,cover);
  const why = (subject: Subject) => whyNotCleared(c, subject, now, excludeRightsId, cover);
  const out: Uncleared[] = [];
  const refs = await c.query("SELECT asset_version_id FROM identity_version_refs WHERE identity_version_id = $1 ORDER BY asset_version_id", [iv.rows[0].id]);
  if (refs.rowCount === 0) out.push({ subject: { kind: "version", id: artifactVersionId }, reason: "no_references" });
  // A reference whose media failed or lost its decoding check cannot back an approval, even on a DNA version saved earlier.
  const unverified = new Set(await unverifiedAmong(c, refs.rows.map((r) => r.asset_version_id as string)));
  for (const r of refs.rows) {
    if (unverified.has(r.asset_version_id)) out.push({ subject: { kind: "asset_version", id: r.asset_version_id }, reason: "media_unverified" });
    if (!(await cleared({ kind: "asset_version", id: r.asset_version_id }))) out.push({ subject: { kind: "asset_version", id: r.asset_version_id }, reason: await why({ kind: "asset_version", id: r.asset_version_id }) });
  }
  if (iv.rows[0].identity_type === "licensed" && !(await cleared({ kind: "actor", id: iv.rows[0].actor_id }))) {
    out.push({ subject: { kind: "actor", id: iv.rows[0].actor_id }, reason: await why({ kind: "actor", id: iv.rows[0].actor_id }) });
  }
  return out;
}

// M2b-1's development graph carries links forward when a DNA revision is saved.
// Older links are retained, but only the latest DNA of each character governs a
// new approval. This is NOT an immutable production-lineage evaluator.
export async function unclearedUpstream(c: PoolClient, versionId: string, now: Date, approvalId: string|null = null): Promise<Uncleared[]> {
  // Approvals are creative reviews, which are internal use.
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
  for (const r of up.rows) out.push(...await unclearedFor(c, r.id, now, null, approvalId, INTERNAL));
  return out;
}

// Shared rights check for approval writes and reads. Rights expiry takes effect
// for dependent shots immediately, even before an expiry sweep writes events.
export async function unclearedApprovalRights(c: PoolClient, versionId: string, now: Date, approvalId: string|null = null): Promise<Uncleared[]> {
  return [...await unclearedFor(c, versionId, now, null, approvalId, INTERNAL), ...await unclearedUpstream(c, versionId, now, approvalId)];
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

// The places the project's film is meant to be shown, from its latest declaration; null if none was made.
export async function declaredTerritories(c: PoolClient, projectId: string): Promise<string[] | null> {
  const r = await c.query("SELECT regions FROM project_release_territories WHERE project_id=$1 ORDER BY revision_no DESC LIMIT 1", [projectId]);
  return r.rows[0]?.regions ?? null;
}
