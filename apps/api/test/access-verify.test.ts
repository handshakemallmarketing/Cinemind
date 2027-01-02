import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { generateKeyPairSync, createSign, randomBytes, type KeyObject } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { FsStorage } from "../src/storage";
import { buildServer } from "../src/server";
import { accessConfigFrom, verifyAccessAssertion, AccessRefused } from "../src/inference/access-verify";
import { issueWorkerToken, keysFrom } from "../src/inference/worker-auth";

// CM-009 (CM-R39): the Cloudflare Access assertion is checked against operator-supplied keys. These tests make their OWN keys and tokens; nothing here talks
// to Cloudflare, and the real team domain, audience and keys are not in the repository. Passing these proves the checking code, not a Cloudflare setup.
const ISS = "https://example-team.cloudflareaccess.com", AUD = "a".repeat(64), CLIENT = "worker-client.access";
const mkKey = () => { const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 }); return { privateKey, jwk: { ...publicKey.export({ format: "jwk" }), alg: "RS256", use: "sig" } as Record<string, string> }; };
const b64 = (o: object | Buffer) => Buffer.from(Buffer.isBuffer(o) ? o : JSON.stringify(o)).toString("base64url");
const sign = (priv: KeyObject, kid: string, claims: Record<string, unknown>, alg = "RS256") => { const h = `${b64({ alg, kid, typ: "JWT" })}.${b64(claims)}`; return `${h}.${createSign("RSA-SHA256").update(h).sign(priv).toString("base64url")}`; };
const now = () => Math.floor(Date.now() / 1000);
const good = (o: Record<string, unknown> = {}) => ({ iss: ISS, aud: [AUD], iat: now() - 5, exp: now() + 300, common_name: CLIENT, type: "app", ...o });
const k1 = mkKey(), k2 = mkKey(), rogue = mkKey();
const cfg = accessConfigFrom({ issuer: ISS, aud: AUD, clients: CLIENT, jwks: JSON.stringify({ keys: [{ ...k1.jwk, kid: "k1" }] }) })!;
const refusal = (h: string | undefined, c = cfg, at?: number) => { try { verifyAccessAssertion(c, h, at); return "accepted"; } catch (e) { return e instanceof AccessRefused ? e.reason : String(e); } };

describe("Cloudflare Access assertion checking (local keys)", () => {
  it("accepts a correctly signed, current assertion from an allowed service identity", () => {
    expect(verifyAccessAssertion(cfg, sign(k1.privateKey, "k1", good()))).toEqual({ client: CLIENT });
  });
  it("refuses forged, unsigned and algorithm-confused assertions", () => {
    expect(refusal(sign(rogue.privateKey, "k1", good()))).toBe("BAD_SIGNATURE");                       // signed by someone else, claiming our key id
    expect(refusal(sign(rogue.privateKey, "k-unknown", good()))).toBe("UNKNOWN_KEY");
    expect(refusal(`${b64({ alg: "none", kid: "k1" })}.${b64(good())}.`)).toBe("ALGORITHM");
    expect(refusal(`${b64({ alg: "HS256", kid: "k1" })}.${b64(good())}.${b64(Buffer.from("x"))}`)).toBe("ALGORITHM");   // the public key cannot be used as a shared secret
    const tampered = sign(k1.privateKey, "k1", good()).split("."); tampered[1] = b64(good({ common_name: "someone-else", exp: now() + 99999 }));
    expect(refusal(tampered.join("."))).toBe("BAD_SIGNATURE");
    expect(refusal(undefined)).toBe("MISSING"); expect(refusal("")).toBe("MISSING"); expect(refusal("a.b")).toBe("MALFORMED"); expect(refusal("x".repeat(9000))).toBe("MALFORMED");
  });
  it("refuses the wrong issuer, wrong audience, expired, not-yet-valid and missing-claim assertions", () => {
    const s = (c: Record<string, unknown>) => sign(k1.privateKey, "k1", c);
    expect(refusal(s(good({ iss: "https://other.cloudflareaccess.com" })))).toBe("ISSUER");
    expect(refusal(s(good({ aud: ["b".repeat(64)] })))).toBe("AUDIENCE");
    expect(refusal(s(good({ aud: undefined })))).toBe("AUDIENCE");
    expect(refusal(s(good({ exp: now() - 3600 })))).toBe("EXPIRED");
    expect(refusal(s(good({ exp: undefined })))).toBe("EXPIRED");
    expect(refusal(s(good({ iat: now() + 3600 })))).toBe("NOT_YET");
    expect(refusal(s(good({ iat: undefined })))).toBe("NOT_YET");
    expect(refusal(s(good({ nbf: now() + 3600 })))).toBe("NOT_YET");
    expect(refusal(s(good({ common_name: undefined, email: "person@example.com" })))).toBe("IDENTITY");   // a person's assertion is not a worker identity
    expect(refusal(s(good({ common_name: "another-service.access" })))).toBe("IDENTITY");
  });
  it("key rotation: a second key added to the set is accepted at once; the retired key stops working when removed", () => {
    const both = accessConfigFrom({ issuer: ISS, aud: AUD, clients: CLIENT, jwks: JSON.stringify({ keys: [{ ...k1.jwk, kid: "k1" }, { ...k2.jwk, kid: "k2" }] }) })!;
    expect(refusal(sign(k2.privateKey, "k2", good()), both)).toBe("accepted"); expect(refusal(sign(k1.privateKey, "k1", good()), both)).toBe("accepted");
    const only2 = accessConfigFrom({ issuer: ISS, aud: AUD, clients: CLIENT, jwks: JSON.stringify({ keys: [{ ...k2.jwk, kid: "k2" }] }) })!;
    expect(refusal(sign(k1.privateKey, "k1", good()), only2)).toBe("UNKNOWN_KEY");
    expect(refusal(sign(k2.privateKey, "k2", good()), cfg)).toBe("UNKNOWN_KEY");                         // a key we were not given is not trusted
  });
  it("bad configuration is rejected rather than half-applied", () => {
    expect(accessConfigFrom({ issuer: ISS, aud: AUD, clients: CLIENT })).toBeNull();
    expect(accessConfigFrom({ issuer: "http://insecure.example", aud: AUD, clients: CLIENT, jwks: JSON.stringify({ keys: [{ ...k1.jwk, kid: "k1" }] }) })).toBeNull();
    expect(accessConfigFrom({ issuer: ISS, aud: AUD, clients: " , ", jwks: JSON.stringify({ keys: [{ ...k1.jwk, kid: "k1" }] }) })).toBeNull();
    expect(accessConfigFrom({ issuer: ISS, aud: AUD, clients: CLIENT, jwks: "not json" })).toBeNull();
    expect(accessConfigFrom({ issuer: ISS, aud: AUD, clients: CLIENT, jwks: JSON.stringify({ keys: [] }) })).toBeNull();
  });
});

describe("the worker door with Access required: network identity and application identity are separate checks", () => {
  let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
  const keys = keysFrom(`a1:${randomBytes(32).toString("hex")}`)!;
  const tok = async (tenant: string, base: string) => (await issueWorkerToken(app, keys, { tenantId: tenant, workerBaseId: base, scopes: ["register", "heartbeat", "claim", "settle", "attest"], ttlSeconds: 600, issuedBy: "t" })).token;
  const call = (token: string | null, assertion: string | null, seq = 1, path = "register", body: object = {}) => srv.inject({ method: "POST", url: `/internal/worker/v1/${path}`, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(assertion ? { "cf-access-jwt-assertion": assertion } : {}) }, payload: { seq, ...body } as never });
  beforeAll(async () => {
    ({ owner, app } = await freshDb());
    A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
    srv = await buildServer({ pool: app, allowTestSessions: true, storage: new FsStorage(mkdtempSync(join(tmpdir(), "cm-acc-"))), workerApi: true, workerKeys: keys, access: cfg, requireAccess: true });
  }, 60000);
  afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });
  it("direct-origin bypass: a perfectly good worker token with no Access assertion is refused, with the same answer as any other refusal", async () => {
    const t = await tok(A, "direct");
    const r = await call(t, null); expect(r.statusCode).toBe(401); expect(r.json().code).toBe("WORKER_NOT_ACCEPTED");
    expect((await call(t, "garbage")).statusCode).toBe(401);
    expect((await call(t, sign(rogue.privateKey, "k1", good()))).statusCode).toBe(401);                // forged assertion
    expect((await call(t, sign(k1.privateKey, "k1", good({ aud: ["z".repeat(64)] })))).statusCode).toBe(401);
    expect((await call(t, sign(k1.privateKey, "k1", good({ exp: now() - 600 })))).statusCode).toBe(401);
    expect((await owner.query("SELECT count(*)::int n FROM worker_heartbeats WHERE tenant_id=$1", [A])).rows[0].n).toBe(0);      // nothing happened
  });
  it("a valid assertion with no worker token gets nothing, and the refused attempts did not use up the real token's call numbers", async () => {
    const assertion = sign(k1.privateKey, "k1", good());
    expect((await call(null, assertion)).statusCode).toBe(401);
    expect((await call("cmw_x.y", assertion)).statusCode).toBe(401);
    const t = await tok(A, "both");
    expect((await call(t, null, 1)).statusCode).toBe(401);
    expect((await call(t, assertion, 1)).statusCode).toBe(200);                                       // seq 1 was not burned by the call that never got past Access
  });
  it("a valid Cloudflare identity does not authorize any company or job: the token still decides which company the worker is", async () => {
    const assertion = sign(k1.privateKey, "k1", good());
    const a = await tok(A, "cf-a"), b = await tok(B, "cf-b");
    const ida = (await call(a, assertion, 1)).json().identity as string;
    const sneaky = await call(b, assertion, 1, "heartbeat", { identity: ida, tenant_id: A });
    expect(sneaky.statusCode).toBe(403);                                                              // company B's worker cannot pulse for company A's worker
    expect((await call(a, assertion, 2, "heartbeat", { identity: ida })).json()).toEqual({ alive: true });
    expect((await owner.query("SELECT tenant_id FROM worker_heartbeats WHERE worker_id=$1", [ida])).rows[0].tenant_id).toBe(A);
  });
  it("with Access required but not configured, the door refuses everything rather than failing open", async () => {
    const open = await buildServer({ pool: app, allowTestSessions: true, workerApi: true, workerKeys: keys, access: null, requireAccess: true });
    const t = await tok(A, "unconfigured");
    const r = await open.inject({ method: "POST", url: "/internal/worker/v1/register", headers: { authorization: `Bearer ${t}`, "cf-access-jwt-assertion": sign(k1.privateKey, "k1", good()) }, payload: { seq: 1 } as never });
    expect(r.statusCode).toBe(401); await open.close();
  });
});
