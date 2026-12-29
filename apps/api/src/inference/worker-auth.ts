import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { Pool } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";

// CM-008: how a worker that is NOT on the control plane's private network proves who it is.
//
// A worker token is signed by the API (HMAC-SHA-256, key id in the token so keys can be rotated), names one company and one worker, lists what it
// may do, and lives at most 15 minutes. The signature says "the API made this"; the database row says "it has not been revoked, it has not run
// out, and this is call number N". Both must agree. The database clock decides expiry, never the worker's clock.
//
// Every failure answers the caller the same way (an opaque refusal); the specific reason is returned to the code that called us, for tests and logs.
export const MAX_TOKEN_SECONDS = 15 * 60;
export type Scope = "register" | "heartbeat" | "attest" | "claim" | "settle";
export const SCOPES: readonly Scope[] = ["register", "heartbeat", "attest", "claim", "settle"];
export type RefusalReason = "MALFORMED" | "UNKNOWN_KEY" | "BAD_SIGNATURE" | "BAD_CLAIMS" | "NO_GRANT" | "EXPIRED" | "REVOKED" | "SCOPE" | "REPLAYED" | "SUSPENDED" | "NOT_ATTESTED";
export class WorkerAuthRefused extends Error { constructor(readonly reason: RefusalReason) { super("The worker was not accepted."); } }

export type Keys = { active: { kid: string; key: Buffer }; all: ReadonlyMap<string, Buffer> };
// CM_WORKER_SIGNING_KEYS="kid1:<hex>,kid2:<hex>": the first is used to sign, all are accepted for checking, so a key is retired by listing it last, then dropping it.
export function keysFrom(spec: string | undefined): Keys | null {
  if (!spec) return null;
  const all = new Map<string, Buffer>(); let first: { kid: string; key: Buffer } | null = null;
  for (const part of spec.split(",")) {
    const m = /^([A-Za-z0-9_-]{1,16}):([0-9a-f]{64,})$/.exec(part.trim());
    if (!m) return null;                                            // one malformed entry makes the whole setting unusable, never half-used
    const key = Buffer.from(m[2]!, "hex"); all.set(m[1]!, key); first ??= { kid: m[1]!, key };
  }
  return first ? { active: first, all } : null;
}

type Claims = { v: 1; kid: string; jti: string; tid: string; wid: string; sc: Scope[]; iat: number; exp: number; aud: "cinemind-worker" };
const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64url");
const mac = (key: Buffer, body: string) => createHmac("sha256", key).update(body).digest();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function issueWorkerToken(pool: Pool, keys: Keys, a: { tenantId: string; workerBaseId: string; scopes: readonly Scope[]; ttlSeconds: number; issuedBy: string }): Promise<{ token: string; id: string; expiresAt: Date }> {
  const ttl = Math.floor(a.ttlSeconds);
  if (!(ttl >= 1 && ttl <= MAX_TOKEN_SECONDS)) throw new Error(`A worker token lives between 1 second and ${MAX_TOKEN_SECONDS} seconds.`);
  if (!a.scopes.length || a.scopes.some((s) => !SCOPES.includes(s))) throw new Error("A worker token needs at least one known scope.");
  // One reading of the clock for both times: read separately, the expiry of a longest-life credential could land a microsecond past the 15 minutes the table allows.
  const jti = randomUUID();
  const row = await withTenant(pool, a.tenantId, async (c) => (await c.query(
    GRANT_INSERT + " extract(epoch FROM issued_at)::bigint AS iat, extract(epoch FROM expires_at)::bigint AS exp, expires_at",
    [jti, a.tenantId, a.workerBaseId, [...a.scopes], a.issuedBy, ttl])).rows[0]);
  return { token: sign(keys, jti, a.tenantId, a.workerBaseId, a.scopes, Number(row.iat), Number(row.exp)), id: jti, expiresAt: row.expires_at as Date };
}
function sign(keys: Keys, jti: string, tid: string, wid: string, scopes: readonly Scope[], iat: number, exp: number): string {
  const claims: Claims = { v: 1, kid: keys.active.kid, jti, tid, wid, sc: [...scopes], iat, exp, aud: "cinemind-worker" };
  const body = b64(JSON.stringify(claims));
  return `cmw_${body}.${b64(mac(keys.active.key, body))}`;
}

// The ONE way back in for a worker an owner has released from quarantine. It makes a new credential (never the old one), only for a release that has not
// had one yet, only for the owner named in the release's database check, and the database refuses a second one for the same release. The grant and the claim
// are one transaction: if the claim is refused, no credential exists.
export async function issueReplacementToken(pool: Pool, keys: Keys, a: { tenantId: string; releaseId: string; scopes: readonly Scope[]; ttlSeconds: number; issuedBy: string }): Promise<{ token: string; id: string; workerBaseId: string; expiresAt: Date }> {
  const ttl = Math.floor(a.ttlSeconds);
  if (!(ttl >= 1 && ttl <= MAX_TOKEN_SECONDS)) throw new Error(`A worker token lives between 1 second and ${MAX_TOKEN_SECONDS} seconds.`);
  if (!a.scopes.length || a.scopes.some((s) => !SCOPES.includes(s))) throw new Error("A worker token needs at least one known scope.");
  if (!UUID.test(a.releaseId) || !UUID.test(a.issuedBy)) throw new Error("NO_SUCH_RELEASE");
  const jti = randomUUID();
  return withTenant(pool, a.tenantId, async (c) => {
    const rel = (await c.query("SELECT worker_base_id FROM worker_quarantine_releases WHERE id=$1", [a.releaseId])).rows[0];
    if (!rel) throw new Error("NO_SUCH_RELEASE");
    const row = (await c.query(
      GRANT_INSERT + " extract(epoch FROM issued_at)::bigint AS iat, extract(epoch FROM expires_at)::bigint AS exp, expires_at",
      [jti, a.tenantId, rel.worker_base_id, [...a.scopes], `owner:${a.issuedBy}`, ttl])).rows[0];
    await c.query("SELECT claim_worker_replacement($1,$2,$3)", [a.releaseId, jti, a.issuedBy]);
    return { token: sign(keys, jti, a.tenantId, rel.worker_base_id as string, a.scopes, Number(row.iat), Number(row.exp)), id: jti, workerBaseId: rel.worker_base_id as string, expiresAt: row.expires_at as Date };
  });
}

// One reading of the clock for both times (see issueWorkerToken). Shared by both ways a credential is made.
const GRANT_INSERT = "WITH n AS (SELECT clock_timestamp() AS t) INSERT INTO worker_token_grants(id, tenant_id, worker_base_id, scopes, issued_by, issued_at, expires_at) SELECT $1,$2,$3,$4,$5, n.t, n.t + make_interval(secs => $6) FROM n RETURNING";
export type Verified = { grantId: string; tenantId: string; workerBaseId: string; scopes: readonly Scope[]; egressOk: boolean; egressAttestedAt: Date | null };

// Checks a token for one call. `seq` must be greater than every number this grant has used; the database accepts it in the same statement that
// checks everything else, so two copies of one call cannot both win. `requireAttestation` makes work-taking scopes also need a fresh, passing
// network-isolation report from this worker.
export async function verifyWorkerCall(pool: Pool, keys: Keys | null, header: string | undefined, o: { scope: Scope; seq: number; maxAttestationAgeSeconds?: number; requireAttestation?: boolean }): Promise<Verified> {
  const refuse = (r: RefusalReason): never => { throw new WorkerAuthRefused(r); };
  if (!keys) return refuse("UNKNOWN_KEY");                           // no key configured: nobody can be a worker
  const m = /^bearer +cmw_([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/i.exec(header ?? "");
  if (!m) return refuse("MALFORMED");
  const [, body, sig] = m as unknown as [string, string, string];
  let claims: Claims;
  try { claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8")); } catch { return refuse("MALFORMED"); }
  const key = typeof claims?.kid === "string" ? keys.all.get(claims.kid) : undefined;
  if (!key) return refuse("UNKNOWN_KEY");
  const want = mac(key, body), got = Buffer.from(sig, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return refuse("BAD_SIGNATURE");
  // Only now is the content trusted enough to look at.
  if (claims.v !== 1 || claims.aud !== "cinemind-worker" || !UUID.test(claims.jti) || !UUID.test(claims.tid) || typeof claims.wid !== "string" || !Array.isArray(claims.sc)
    || !Number.isInteger(claims.iat) || !Number.isInteger(claims.exp) || claims.exp - claims.iat > MAX_TOKEN_SECONDS || claims.exp <= claims.iat) return refuse("BAD_CLAIMS");
  if (!Number.isSafeInteger(o.seq) || o.seq < 1) return refuse("REPLAYED");
  if (!claims.sc.includes(o.scope)) return refuse("SCOPE");
  return withTenant(pool, claims.tid, async (c) => {
    // Queue behind anything changing this credential first (a revocation in flight, another call of the same worker), THEN look. Everything below, the expiry
    // included, is judged after the wait and not before it.
    await c.query("SELECT 1 FROM worker_token_grants WHERE id = $1 FOR NO KEY UPDATE", [claims.jti]);
    const g = (await c.query(
      "SELECT worker_base_id, scopes, revoked_at, egress_ok, egress_attested_at, (expires_at <= clock_timestamp()) AS expired, extract(epoch FROM (clock_timestamp() - egress_attested_at)) AS attest_age, EXISTS (SELECT 1 FROM inference_halts) AS halted FROM worker_token_grants WHERE id = $1", [claims.jti])).rows[0];
    if (!g || g.worker_base_id !== claims.wid) return refuse("NO_GRANT");
    if (g.revoked_at) return refuse("REVOKED");
    if (g.expired) return refuse("EXPIRED");
    if (!(g.scopes as string[]).includes(o.scope)) return refuse("SCOPE");
    if (g.halted && o.scope !== "attest") return refuse("SUSPENDED");
    if (o.requireAttestation && (!g.egress_ok || g.attest_age === null || Number(g.attest_age) > (o.maxAttestationAgeSeconds ?? 300))) return refuse("NOT_ATTESTED");
    // The call number is taken in the SAME statement that checks the grant is still good. A revocation (or an expiry) that lands while this call waits for the
    // row is seen when the statement resumes, so a call that was fine when we first looked cannot slip through on a grant that has just been revoked. The
    // isolation report counts on its own number: it may share the worker's credential without either one making the other look like a replay.
    const col = o.scope === "attest" ? "last_attest_seq" : "last_seq";
    const bumped = await c.query(`UPDATE worker_token_grants SET ${col} = $2 WHERE id = $1 AND ${col} < $2 AND revoked_at IS NULL AND expires_at > clock_timestamp() AND $3 = ANY(scopes)`, [claims.jti, o.seq, o.scope]);
    if (!bumped.rowCount) {
      const now = (await c.query("SELECT revoked_at IS NOT NULL AS revoked, (expires_at <= clock_timestamp()) AS expired FROM worker_token_grants WHERE id = $1", [claims.jti])).rows[0];
      return refuse(now?.revoked ? "REVOKED" : now?.expired ? "EXPIRED" : "REPLAYED");
    }
    return { grantId: claims.jti, tenantId: claims.tid, workerBaseId: claims.wid, scopes: g.scopes as Scope[], egressOk: g.egress_ok === true, egressAttestedAt: g.egress_attested_at as Date | null };
  });
}

export async function revokeWorkerToken(pool: Pool, tenantId: string, grantId: string): Promise<boolean> {
  return withTenant(pool, tenantId, async (c) => ((await c.query("UPDATE worker_token_grants SET revoked_at = clock_timestamp() WHERE id = $1 AND revoked_at IS NULL", [grantId])).rowCount ?? 0) > 0);
}
// A report is about the worker's machine, not about the credential that carried it. It lands on every live credential of that worker (and of no other worker), so
// a reporter with its own credential attests the worker it belongs to, and a failing report un-attests all of them.
export async function recordAttestation(pool: Pool, v: Verified, ok: boolean): Promise<void> {
  await withTenant(pool, v.tenantId, (c) => c.query(
    "UPDATE worker_token_grants SET egress_ok = $3, egress_attested_at = clock_timestamp() WHERE tenant_id = $1 AND worker_base_id = $2 AND revoked_at IS NULL AND expires_at > clock_timestamp()", [v.tenantId, v.workerBaseId, ok]));
}
