import { createHash, createPublicKey, randomBytes, verify as cryptoVerify, type JsonWebKey } from "node:crypto";

// Standard OpenID Connect sign-in (authorization code with PKCE), written against any issuer, so the vendor can change without
// changing this file. Nothing here talks to a vendor by name. The ID token is checked here, in full, rather than trusted because
// it arrived over TLS: signature, issuer, audience, expiry, issue time, nonce and (when present) authorized party.
export type OidcConfig = {
  issuer: string; clientId: string; clientSecret?: string; redirectUri: string;
  // Only for tests against a local fake provider. A real issuer must be https.
  allowInsecureHttp?: boolean;
  fetch?: typeof fetch;
  clockSkewSeconds?: number;
};

type Discovery = { issuer: string; authorization_endpoint: string; token_endpoint: string; jwks_uri: string; end_session_endpoint?: string };
type Jwk = JsonWebKey & { kid?: string; alg?: string; use?: string };

export class OidcFailure extends Error {
  constructor(public reason: string) { super(reason); }
}
const b64u = (b: Buffer) => b.toString("base64url");
export const sha256hex = (s: string) => createHash("sha256").update(s).digest("hex");
export const newSecret = () => b64u(randomBytes(32));
export const pkceChallenge = (verifier: string) => b64u(createHash("sha256").update(verifier).digest());

// Methods that count as a second factor when the issuer reports how the person signed in (the `amr` claim, RFC 8176).
// A password alone, an emailed link and a text message do not count; a hardware or software key and a one-time code do.
const SECOND_FACTOR_AMR = new Set(["mfa", "otp", "hwk", "swk", "fido", "webauthn"]);
export const usedSecondFactor = (amr: unknown) => Array.isArray(amr) && amr.some((m) => typeof m === "string" && SECOND_FACTOR_AMR.has(m.toLowerCase()));

export class Oidc {
  private disc?: { at: number; d: Discovery };
  private keys?: { at: number; keys: Jwk[] };
  constructor(public cfg: OidcConfig) {
    const u = new URL(cfg.issuer);
    if (u.protocol !== "https:" && !cfg.allowInsecureHttp) throw new Error("The sign-in issuer must use https");
  }
  private get f() { return this.cfg.fetch ?? fetch; }
  private checkUrl(u: string) {
    const x = new URL(u);
    if (x.protocol !== "https:" && !this.cfg.allowInsecureHttp) throw new OidcFailure("provider endpoint is not https");
    return x.toString();
  }
  private async getJson(url: string, init?: RequestInit) {
    const r = await this.f(this.checkUrl(url), { ...init, redirect: "error", signal: AbortSignal.timeout(8000) });
    if (!r.ok) throw new OidcFailure(`provider answered ${r.status}`);
    const t = await r.text();
    if (t.length > 200_000) throw new OidcFailure("provider answer too large");
    return JSON.parse(t);
  }
  async discovery(): Promise<Discovery> {
    // Provider settings are the same for everyone, so keeping them in memory is not tenant data.
    if (this.disc && Date.now() - this.disc.at < 3_600_000) return this.disc.d;
    const d = await this.getJson(`${this.cfg.issuer.replace(/\/$/, "")}/.well-known/openid-configuration`) as Discovery;
    if (d.issuer !== this.cfg.issuer) throw new OidcFailure(d.issuer === `${this.cfg.issuer}/` || `${d.issuer}` === this.cfg.issuer.replace(/\/$/, "")
      ? `issuer in discovery does not match the configured issuer; the provider writes it ${d.issuer.endsWith("/") ? "with" : "without"} a closing slash, so configure it exactly that way`
      : "issuer in discovery does not match the configured issuer");
    for (const k of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) if (typeof d[k] !== "string") throw new OidcFailure(`discovery has no ${k}`);
    this.disc = { at: Date.now(), d };
    return d;
  }
  private async jwks(force: boolean): Promise<Jwk[]> {
    if (!force && this.keys && Date.now() - this.keys.at < 600_000) return this.keys.keys;
    // A forced refresh (an unknown key id) is limited, so a stream of made-up key ids cannot make this server hammer the provider.
    if (force && this.keys && Date.now() - this.keys.at < 30_000) return this.keys.keys;
    const d = await this.discovery();
    const j = await this.getJson(d.jwks_uri) as { keys?: Jwk[] };
    this.keys = { at: Date.now(), keys: Array.isArray(j.keys) ? j.keys : [] };
    return this.keys.keys;
  }

  async authorizationUrl(a: { state: string; nonce: string; verifier: string }) {
    const d = await this.discovery();
    const u = new URL(d.authorization_endpoint);
    u.search = new URLSearchParams({
      response_type: "code", client_id: this.cfg.clientId, redirect_uri: this.cfg.redirectUri, scope: "openid email profile",
      // Always ask for the password (and second step) again. Without this a provider that still remembers the browser signs
      // someone straight back in as the last person, which is wrong on a shared computer and makes switching person impossible.
      prompt: "login",
      state: a.state, nonce: a.nonce, code_challenge: pkceChallenge(a.verifier), code_challenge_method: "S256" }).toString();
    return u.toString();
  }

  // Where to send the browser so the provider forgets this person too (OpenID "RP-initiated logout"). The studio's own sign-out
  // only ends the studio's session; without this the provider would still know the browser. Nothing comes back when the provider
  // does not offer a logout address, or cannot be reached: signing out of the studio must never wait on or fail because of them.
  // The return address is built from our own settings, never from the request, so it cannot be used to send someone elsewhere.
  async endSessionUrl(): Promise<string | null> {
    let d: Discovery;
    try { d = await this.discovery(); } catch { return null; }
    if (typeof d.end_session_endpoint !== "string") return null;
    let u: URL;
    try { u = new URL(this.checkUrl(d.end_session_endpoint)); } catch { return null; }
    u.searchParams.set("client_id", this.cfg.clientId);
    u.searchParams.set("post_logout_redirect_uri", `${new URL(this.cfg.redirectUri).origin}/`);
    return u.toString();
  }

  async exchange(code: string, verifier: string, nonce: string, now = new Date()) {
    const d = await this.discovery();
    const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: this.cfg.redirectUri, client_id: this.cfg.clientId, code_verifier: verifier });
    if (this.cfg.clientSecret) body.set("client_secret", this.cfg.clientSecret);
    const t = await this.getJson(d.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body }) as { id_token?: unknown };
    if (typeof t.id_token !== "string") throw new OidcFailure("no id_token in the token answer");
    return this.verifyIdToken(t.id_token, nonce, now);
  }

  async verifyIdToken(token: string, nonce: string, now = new Date()) {
    const parts = token.split(".");
    if (parts.length !== 3) throw new OidcFailure("id_token is not a signed token");
    const [h, p, s] = parts as [string, string, string];
    let header: { alg?: string; kid?: string }, claims: Record<string, unknown>;
    try { header = JSON.parse(Buffer.from(h, "base64url").toString()); claims = JSON.parse(Buffer.from(p, "base64url").toString()); } catch { throw new OidcFailure("id_token is not readable"); }
    // Only these two algorithms. Never "none", and never a symmetric one, which would let the client secret forge a token.
    if (header.alg !== "RS256" && header.alg !== "ES256") throw new OidcFailure(`algorithm ${String(header.alg)} not allowed`);
    const find = (ks: Jwk[]) => ks.filter((k) => (!k.use || k.use === "sig") && (!k.alg || k.alg === header.alg) && (header.kid ? k.kid === header.kid : ks.length === 1) && (header.alg === "RS256" ? k.kty === "RSA" : k.kty === "EC"));
    let cands = find(await this.jwks(false));
    if (!cands.length) cands = find(await this.jwks(true));
    if (cands.length !== 1) throw new OidcFailure("no single matching signing key");
    const key = createPublicKey({ key: cands[0]!, format: "jwk" });
    const ok = cryptoVerify(header.alg === "RS256" ? "sha256" : "sha256", Buffer.from(`${h}.${p}`), header.alg === "ES256" ? { key, dsaEncoding: "ieee-p1363" } : key, Buffer.from(s, "base64url"));
    if (!ok) throw new OidcFailure("signature does not match");
    const skew = this.cfg.clockSkewSeconds ?? 60, t = Math.floor(now.getTime() / 1000);
    if (claims.iss !== this.cfg.issuer) throw new OidcFailure("wrong issuer");
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(this.cfg.clientId)) throw new OidcFailure("wrong audience");
    if (aud.length > 1 && claims.azp !== this.cfg.clientId) throw new OidcFailure("wrong authorized party");
    if (claims.azp !== undefined && claims.azp !== this.cfg.clientId) throw new OidcFailure("wrong authorized party");
    if (typeof claims.exp !== "number" || claims.exp + skew <= t) throw new OidcFailure("token expired");
    if (typeof claims.iat !== "number" || claims.iat - skew > t) throw new OidcFailure("token issued in the future");
    if (typeof claims.nbf === "number" && claims.nbf - skew > t) throw new OidcFailure("token not yet valid");
    if (claims.nonce !== nonce) throw new OidcFailure("nonce does not match");
    if (typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 255) throw new OidcFailure("no subject");
    return {
      subject: claims.sub,
      email: typeof claims.email === "string" ? claims.email.trim().toLowerCase().slice(0, 320) : null,
      // Only an explicit true counts. Some providers send the string "true"; that is accepted, nothing else is.
      emailVerified: claims.email_verified === true || claims.email_verified === "true",
      secondFactor: usedSecondFactor(claims.amr), amr: (Array.isArray(claims.amr) ? claims.amr.filter((x): x is string => typeof x === "string").slice(0, 10) : []) };
  }
}

// Reads the sign-in settings from the environment. Returns nothing when none are set, so sign-in stays off; a half-set
// configuration is an error, because a server that quietly runs with sign-in off when someone meant it on is worse than one that stops.
export function oidcFromEnv(env: Record<string, string | undefined>): Oidc | undefined {
  const keys = ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_REDIRECT_URI"] as const;
  if (!keys.some((k) => env[k]) && !env.OIDC_CLIENT_SECRET) return undefined;
  const missing = keys.filter((k) => !env[k]);
  if (missing.length) throw new Error(`Sign-in is half set up; also needs ${missing.join(", ")}`);
  return new Oidc({ issuer: env.OIDC_ISSUER!, clientId: env.OIDC_CLIENT_ID!, clientSecret: env.OIDC_CLIENT_SECRET || undefined, redirectUri: env.OIDC_REDIRECT_URI! });
}
