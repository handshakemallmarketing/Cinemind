import { createHash } from "node:crypto";
import type { PoolClient } from "pg";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

export type Replay = { replay: { status: number; body: unknown } } | { conflict: true } | { fresh: true };

// Same key and same request returns the stored answer; same key with a different request is a conflict.
export async function checkKey(c: PoolClient, tenantId: string, key: string | undefined, requestHash: string): Promise<Replay> {
  if (!key) return { fresh: true };
  // Serialise requests sharing a key so a simultaneous retry replays instead of colliding on the primary key.
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${tenantId}:${key}`]);
  const r = await c.query("SELECT request_hash, status, response FROM idempotency_keys WHERE tenant_id=$1 AND key=$2", [tenantId, key]);
  const row = r.rows[0];
  if (!row) return { fresh: true };
  return row.request_hash === requestHash ? { replay: { status: row.status, body: row.response } } : { conflict: true };
}

export async function storeKey(c: PoolClient, tenantId: string, principal: string, key: string | undefined, requestHash: string, status: number, body: unknown) {
  if (!key) return;
  await c.query("INSERT INTO idempotency_keys(tenant_id,key,request_hash,status,response,created_by) VALUES ($1,$2,$3,$4,$5,$6)",
    [tenantId, key, requestHash, status, JSON.stringify(body), principal]);
}
