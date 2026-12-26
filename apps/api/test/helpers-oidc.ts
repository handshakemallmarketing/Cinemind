import { createHash, generateKeyPairSync, createSign, createHmac, randomUUID, type KeyObject } from "node:crypto";
import { Oidc } from "../src/oidc";

// A stand-in identity provider that lives inside the test. It answers the same three calls a real one would (discovery, keys, token)
// through an injected `fetch`, so no network, account or key is involved. It checks PKCE like a real provider does.
export const ISSUER = "https://idp.test.invalid", CLIENT = "cinemind-test-client", REDIRECT = "https://studio.test.invalid/api/v1/auth/callback";
const b64u = (x: Buffer | string) => Buffer.from(x).toString("base64url");

export class FakeProvider {
  rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
  other = generateKeyPairSync("rsa", { modulusLength: 2048 });
  ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
  codes = new Map<string, { claims: Record<string, unknown>; challenge: string; tamper?: (t: string) => string }>();
  pendingClaims: Record<string, unknown> = {}; pendingTamper?: (t: string) => string;
  calls: string[] = [];
  jwk(k: KeyObject, kid: string, alg: string) { return { ...k.export({ format: "jwk" }), kid, alg, use: "sig" }; }
  sign(claims: object, o: { key?: KeyObject; alg?: string; kid?: string } = {}) {
    const alg = o.alg ?? "RS256", head = b64u(JSON.stringify({ alg, typ: "JWT", kid: o.kid ?? "k1" })), body = b64u(JSON.stringify(claims)), input = `${head}.${body}`;
    if (alg === "none") return `${input}.`;
    if (alg === "HS256") return `${input}.${createHmac("sha256", "any-secret").update(input).digest("base64url")}`;
    const s = createSign("sha256").update(input);
    return `${input}.${(alg === "ES256" ? s.sign({ key: o.key ?? this.ec.privateKey, dsaEncoding: "ieee-p1363" }) : s.sign(o.key ?? this.rsa.privateKey)).toString("base64url")}`;
  }
  idToken(nonce: string, over: Record<string, unknown> = {}) {
    const now = Math.floor(Date.now() / 1000);
    return { iss: ISSUER, aud: CLIENT, sub: "user-1", iat: now, exp: now + 300, nonce, email: "owner@example.test", email_verified: true, amr: ["pwd", "mfa"], ...over };
  }
  // Set to null for a provider that offers no logout address.
  logoutEndpoint: string | null = `${ISSUER}/logout`;
  fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url)); this.calls.push(u.pathname);
    const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
    if (u.pathname === "/.well-known/openid-configuration") return json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`, jwks_uri: `${ISSUER}/jwks`, ...(this.logoutEndpoint ? { end_session_endpoint: this.logoutEndpoint } : {}) });
    if (u.pathname === "/jwks") return json({ keys: [this.jwk(this.rsa.publicKey, "k1", "RS256"), this.jwk(this.ec.publicKey, "k2", "ES256")] });
    if (u.pathname === "/token") {
      const p = new URLSearchParams(String(init?.body)), c = this.codes.get(p.get("code") ?? "");
      if (!c || p.get("client_id") !== CLIENT || p.get("redirect_uri") !== REDIRECT) return new Response("{}", { status: 400 });
      // Real providers refuse a code that is not redeemed with the verifier whose hash was sent at the start.
      if (createHash("sha256").update(p.get("code_verifier") ?? "").digest("base64url") !== c.challenge) return new Response("{}", { status: 400 });
      this.codes.delete(p.get("code")!);
      return json({ id_token: c.tamper ? c.tamper("") : this.sign(c.claims), access_token: "unused" });
    }
    return new Response("{}", { status: 404 });
  };
  oidc() { return new Oidc({ issuer: ISSUER, clientId: CLIENT, redirectUri: REDIRECT, fetch: this.fetch as typeof fetch }); }
  // A code the provider would honour for a sign-in already started, so a test can show the server refusing the *state*, not the code.
  grant(nonce: string, challenge: string, over: Record<string, unknown> = {}) { const code = randomUUID(); this.codes.set(code, { claims: this.idToken(nonce, over), challenge }); return code; }
  // Plays the browser's part: start, let the person "log in at the provider" with these claims, come back.
  async signIn(srv: { inject: (o: any) => Promise<any> }, o: { sub?: string; email?: string | null; verified?: boolean; amr?: string[]; claims?: Record<string, unknown>; sign?: (claims: any) => string; returnTo?: string; headers?: Record<string, string> } = {}) {
    const start = await srv.inject({ method: "GET", url: `/v1/auth/sign-in${o.returnTo !== undefined ? `?return_to=${encodeURIComponent(o.returnTo)}` : ""}` });
    const loc = new URL(start.headers.location as string);
    const state = loc.searchParams.get("state")!, nonce = loc.searchParams.get("nonce")!, challenge = loc.searchParams.get("code_challenge")!;
    const code = randomUUID();
    const claims = this.idToken(nonce, { sub: o.sub ?? "user-1", email: o.email === undefined ? "owner@example.test" : o.email, email_verified: o.verified ?? true, amr: o.amr ?? ["pwd", "mfa"], ...(o.claims ?? {}) });
    this.codes.set(code, { claims, challenge, tamper: o.sign ? () => o.sign!(claims) : undefined });
    const back = await srv.inject({ method: "GET", url: `/v1/auth/callback?code=${code}&state=${state}` });
    const cookie = String(back.headers["set-cookie"] ?? "").split(";")[0] || "";
    return { start, back, state, cookie, code, claims, nonce, challenge };
  }
}
