import type pg from "pg";

// An asset version is verified only if its newest decisive evidence row says so.
// A re-verification appends a row, so a later rejection overrides an earlier pass.
export async function unverifiedAmong(c: pg.PoolClient, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const r = await c.query(
    `SELECT v.id FROM asset_versions v WHERE v.id = ANY($1::uuid[]) AND COALESCE((
       SELECT m.status FROM media_verifications m
       WHERE m.tenant_id=v.tenant_id AND m.asset_version_id=v.id AND m.status<>'quarantined'
       ORDER BY m.seq DESC LIMIT 1),'legacy_unverified') <> 'verified'`, [ids]);
  return r.rows.map((x) => x.id as string);
}
