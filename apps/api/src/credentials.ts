import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { PoolClient, Pool } from "pg";
import { withTenant } from "../../../packages/db/src/withTenant";
import type { Session } from "./auth";

// A credential looks like cmk_<tenant>.<credential>.<secret>. The tenant and credential ids are not secret; they let the server
// find the row inside the right company before it compares anything. The secret is 256 random bits and is shown once.
const SHAPE = /^cmk_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/;
// The scheme name is case-insensitive in HTTP; the credential after it is not.
const SCHEME = /^bearer +/i;
export const looksLikeCredential = (header: string) => /^bearer +cmk_/i.test(header);
const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");

export const MAX_DAYS = 365, DEFAULT_DAYS = 90;
// "Last used" is only a hint for the owner. Writing it on every request would make every read a write.
const LAST_USED_EVERY_MS = 5 * 60 * 1000;

export async function issueCredential(c: PoolClient, a: { tenantId: string; principalId: string; label: string; days: number; createdBy: string }) {
  const secret = randomBytes(32).toString("base64url");
  const r = await c.query(
    `INSERT INTO auth_credentials(tenant_id, principal_id, label, secret_hash, created_by, expires_at)
     VALUES ($1,$2,$3,$4,$5, now() + make_interval(days => $6)) RETURNING id, expires_at`,
    [a.tenantId, a.principalId, a.label, hashOf(secret), a.createdBy, a.days]);
  return { id: r.rows[0].id as string, token: `cmk_${a.tenantId}.${r.rows[0].id}.${secret}`, expires_at: r.rows[0].expires_at as Date };
}

// Answers a session only for a credential that exists, matches, has not expired or been revoked, and whose member is still active.
// Every failure looks the same to the caller, so a guess learns nothing about which part was wrong.
export async function sessionForCredential(pool: Pool, header: string, at?: Date): Promise<Session | null> {
  const m = SHAPE.exec(header.replace(SCHEME, ""));
  if (!m) return null;
  const [, tenantId, id, secret] = m as unknown as [string, string, string, string];
  return withTenant(pool, tenantId, async (c) => {
    const r = await c.query(
      `SELECT clock_timestamp() AS db_now, k.principal_id, k.secret_hash, k.expires_at, k.revoked_at, k.last_used_at, mem.status
       FROM auth_credentials k JOIN members mem ON mem.tenant_id=k.tenant_id AND mem.principal_id=k.principal_id
       WHERE k.id=$1`, [id]);
    const row = r.rows[0];
    // The time is read when the lookup answers, not when the request arrived: a request that waited for a connection must not
    // be let in on a credential that ran out while it waited.
    const now = at ?? new Date(row?.db_now ?? Date.now());
    // Compare against a hash even when the row is missing, so a miss costs the same as a wrong secret.
    const stored = Buffer.from(row?.secret_hash ?? "0".repeat(64), "hex"), given = Buffer.from(hashOf(secret), "hex");
    const same = timingSafeEqual(stored, given);
    if (!row || !same || row.revoked_at || row.status !== "active" || new Date(row.expires_at) <= now) return null;
    if (!row.last_used_at || now.getTime() - new Date(row.last_used_at).getTime() > LAST_USED_EVERY_MS)
      await c.query("UPDATE auth_credentials SET last_used_at=$2 WHERE id=$1", [id, now]);
    return { tenantId, principalId: row.principal_id as string };
  });
}
