import { createHash, timingSafeEqual } from "node:crypto";

// CM-009A (CM-R47): the worker door must not be reachable except through Cloudflare. Three independent checks sit in front of the database rules:
//   1. the network: the host's own firewall / a Cloudflare Tunnel (outside this code, hosted, NOT TESTED here);
//   2. this one: a shared origin secret that only Cloudflare adds (a Transform Rule adds the header on the way to the origin), checked here in constant time;
//   3. the Access assertion (access-verify.ts), whose audience is this application.
// A request sent straight to the origin has none of 2 and 3, so it is refused before the worker token is even looked at.
// This check proves the request passed through something that knows the secret. It is not a statement about the network, and it is only as good as the
// secret's secrecy: keep it in Railway's variables and Cloudflare's rule only, rotate by adding a second value first.
export const ORIGIN_HEADER = "x-cm-origin-auth";
export const MIN_ORIGIN_SECRET_LENGTH = 32;
export type OriginConfig = { secrets: Buffer[] };
export class OriginRefused extends Error { constructor(readonly reason: "MISSING" | "WRONG" | "NOT_CONFIGURED") { super("origin check failed"); } }

// CM_ORIGIN_SECRETS="current,previous" (comma separated; each at least 32 characters). Returns null when none are set.
export function originConfigFrom(spec: string | undefined): OriginConfig | null {
  const list = (spec ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (!list.length) return null;
  if (list.some((s) => s.length < MIN_ORIGIN_SECRET_LENGTH)) throw new Error(`Each origin secret must be at least ${MIN_ORIGIN_SECRET_LENGTH} characters.`);
  return { secrets: list.map((s) => createHash("sha256").update(s).digest()) };
}
export function verifyOrigin(cfg: OriginConfig | null, header: unknown): void {
  if (!cfg || !cfg.secrets.length) throw new OriginRefused("NOT_CONFIGURED");            // required but nothing configured: refuse everything
  if (typeof header !== "string" || !header) throw new OriginRefused("MISSING");
  const got = createHash("sha256").update(header).digest();                                // equal-length digests, so the comparison does not leak length or prefix
  let ok = false; for (const s of cfg.secrets) ok = timingSafeEqual(got, s) || ok;
  if (!ok) throw new OriginRefused("WRONG");
}
