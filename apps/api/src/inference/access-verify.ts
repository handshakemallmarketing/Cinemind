import { createPublicKey, createVerify, type KeyObject } from "node:crypto";

// CM-009 (CM-R39): checks the signed assertion Cloudflare Access puts in front of the worker door. This is NETWORK identity only: it says the call came
// through our Access application as an allowed service identity. It never says which company or job a worker may touch; that is the worker token's job,
// checked after this, and a valid assertion with no valid token gets nothing. All trust comes from configuration set by the operator (the signing keys
// are given to us, not fetched from whatever the assertion points at), so a forged header cannot name its own key.
export type AccessConfig = { issuer: string; audiences: readonly string[]; keys: Map<string, KeyObject>; allowedClients: ReadonlySet<string>; skewSeconds: number };
export class AccessRefused extends Error { constructor(readonly reason: "MISSING" | "MALFORMED" | "UNKNOWN_KEY" | "BAD_SIGNATURE" | "ISSUER" | "AUDIENCE" | "EXPIRED" | "NOT_YET" | "IDENTITY" | "ALGORITHM") { super("Access refused."); } }

const b64 = (s: string) => Buffer.from(s, "base64url");
// CM_ACCESS_JWKS is the JSON key set Cloudflare publishes for the team; keeping two keys in it is how rotation works.
export function accessConfigFrom(env: { issuer?: string; aud?: string; jwks?: string; clients?: string }): AccessConfig | null {
  if (!env.issuer || !env.aud || !env.jwks || !env.clients) return null;
  try {
    const set = JSON.parse(env.jwks) as { keys?: Array<Record<string, string>> };
    const keys = new Map<string, KeyObject>();
    for (const k of set.keys ?? []) { if (k.kty !== "RSA" || !k.kid) return null; keys.set(k.kid, createPublicKey({ key: k as never, format: "jwk" })); }
    const clients = new Set(env.clients.split(",").map((s) => s.trim()).filter(Boolean));
    const issuer = env.issuer.replace(/\/$/, "");
    if (!keys.size || !clients.size || !/^https:\/\//.test(issuer)) return null;
    return { issuer, audiences: env.aud.split(",").map((s) => s.trim()).filter(Boolean), keys, allowedClients: clients, skewSeconds: 30 };
  } catch { return null; }
}

export function verifyAccessAssertion(cfg: AccessConfig, header: string | string[] | undefined, now = Date.now()): { client: string } {
  if (typeof header !== "string" || !header) throw new AccessRefused("MISSING");
  const parts = header.split(".");
  if (parts.length !== 3 || header.length > 8192) throw new AccessRefused("MALFORMED");
  let head: { alg?: string; kid?: string }, claims: Record<string, unknown>;
  try { head = JSON.parse(b64(parts[0]!).toString()); claims = JSON.parse(b64(parts[1]!).toString()); } catch { throw new AccessRefused("MALFORMED"); }
  if (head.alg !== "RS256") throw new AccessRefused("ALGORITHM");                       // never "none", never a shared-secret algorithm
  const key = typeof head.kid === "string" ? cfg.keys.get(head.kid) : undefined;
  if (!key) throw new AccessRefused("UNKNOWN_KEY");
  const ok = createVerify("RSA-SHA256").update(`${parts[0]}.${parts[1]}`).verify(key, b64(parts[2]!));
  if (!ok) throw new AccessRefused("BAD_SIGNATURE");
  if (typeof claims.iss !== "string" || claims.iss.replace(/\/$/, "") !== cfg.issuer) throw new AccessRefused("ISSUER");
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.some((a) => typeof a === "string" && cfg.audiences.includes(a))) throw new AccessRefused("AUDIENCE");
  const t = Math.floor(now / 1000);
  if (typeof claims.exp !== "number" || claims.exp + cfg.skewSeconds < t) throw new AccessRefused("EXPIRED");
  if (typeof claims.iat !== "number" || claims.iat - cfg.skewSeconds > t) throw new AccessRefused("NOT_YET");
  if (typeof claims.nbf === "number" && claims.nbf - cfg.skewSeconds > t) throw new AccessRefused("NOT_YET");
  // A service-token call names its client in common_name. A person's assertion (which has an email, no common_name) is not an allowed worker identity.
  if (typeof claims.common_name !== "string" || !cfg.allowedClients.has(claims.common_name)) throw new AccessRefused("IDENTITY");
  return { client: claims.common_name };
}
