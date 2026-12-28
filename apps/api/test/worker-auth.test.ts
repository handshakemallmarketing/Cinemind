import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { createServer } from "node:net";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint } from "../../../packages/db/test/registry-fixture";
import { withTenant } from "../../../packages/db/src/withTenant";
import { FsStorage } from "../src/storage";
import { buildServer } from "../src/server";
import { submit, runNext, suspendInference, resumeInference, GatewayRefused } from "../src/inference/gateway";
import { issueWorkerToken, verifyWorkerCall, keysFrom, revokeWorkerToken, recordAttestation, WorkerAuthRefused, type Keys, type Scope } from "../src/inference/worker-auth";
import { probeEgress, type Dial } from "../src/inference/egress-probe";

// CM-008 (infrastructure-independent): who may speak as a worker, how a stolen or replayed call fails, and how a company's inference is stopped.
// Everything here is synthetic and runs against the real database. It is evidence about the code, not about any hosting provider.
let owner: pg.Pool, app: pg.Pool, A: string, B: string, PA: string, ck: { id: string; manifest: string }, keys: Keys, oldKeys: Keys, srv: Awaited<ReturnType<typeof buildServer>>;
const hex = () => randomBytes(32).toString("hex");
const KEYSPEC = `k2:${hex()},k1:${hex()}`;
const store = new FsStorage(mkdtempSync(join(tmpdir(), "cm-wauth-")));
const OWNER = "00000000-0000-0000-0000-0000000000a1", EDITOR = "00000000-0000-0000-0000-0000000000a2";
const as = (p: string) => ({ authorization: `Bearer test:${A}:${p}` });
const bearer = (t: string) => `Bearer ${t}`;
const mint = (tenantId = A, workerBaseId = "w1", scopes: Scope[] = ["register", "heartbeat", "attest"], ttlSeconds = 300) => issueWorkerToken(app, keys, { tenantId, workerBaseId, scopes, ttlSeconds, issuedBy: "test" });
const reason = async (p: Promise<unknown>) => { try { await p; return "ACCEPTED"; } catch (e) { if (e instanceof WorkerAuthRefused) return e.reason; throw e; } };
const call = (t: string, scope: Scope, seq: number, o = {}) => verifyWorkerCall(app, keys, bearer(t), { scope, seq, ...o });
// Forge a token the way someone holding the signing key (or the key's owner, in a bug) would: any claims, correctly signed.
const forge = (kid: string, key: Buffer, claims: object) => { const body = Buffer.from(JSON.stringify(claims)).toString("base64url"); return `cmw_${body}.${createHmac("sha256", key).update(body).digest("base64url")}`; };
const claimsOf = (t: string) => JSON.parse(Buffer.from(t.slice(4).split(".")[0]!, "base64url").toString());
const req = (key: string) => submit(app, { tenantId: A, principalId: OWNER, projectId: PA, kind: "text_to_video", role: "preview", checkpointId: ck.id, manifestSha256: ck.manifest, mode: "simulation", territory: "GH", use: "internal_testing", idempotencyKey: key, payload: { seconds: 1 } });
const status = async (id: string) => (await owner.query("SELECT status FROM inference_requests WHERE id=$1", [id])).rows[0].status as string;

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  keys = keysFrom(KEYSPEC)!;
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES ($1,$2,'owner','all'),($1,$3,'editor','all')", [A, OWNER, EDITOR]);
  PA = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'p') RETURNING id", [A])).rows[0].id;
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000), ($2, 1000000000)", [A, B]);
  await owner.query("SELECT provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
  const { reviewer } = await reviewers(owner);
  ck = await syntheticCheckpoint(owner, reviewer, "wauth-wan", { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
  oldKeys = keysFrom(KEYSPEC.split(",")[1]!)!;
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: store, workerApi: true, workerKeys: keys });
}, 60000);
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

describe("worker tokens: what is accepted", () => {
  it("accepts a fresh token for a scope it holds, and counts the call", async () => {
    const t = await mint();
    const v = await call(t.token, "heartbeat", 1);
    expect(v).toMatchObject({ tenantId: A, workerBaseId: "w1", grantId: t.id });
    expect((await owner.query("SELECT last_seq FROM worker_token_grants WHERE id=$1", [t.id])).rows[0].last_seq).toBe("1");
  });
  it("never lives longer than fifteen minutes, in the code and in the database", async () => {
    await expect(mint(A, "w1", ["heartbeat"], 16 * 60)).rejects.toThrow(/between 1 second and 900 seconds/);
    await expect(mint(A, "w1", ["heartbeat"], 0)).rejects.toThrow();
    await expect(owner.query("INSERT INTO worker_token_grants(tenant_id, worker_base_id, scopes, issued_by, expires_at) VALUES ($1,'x','{heartbeat}','t', now() + interval '2 hours')", [A])).rejects.toThrow(/check/i);
  });
  it("refuses a scope that does not exist when issuing", async () => { await expect(mint(A, "w1", ["admin" as Scope])).rejects.toThrow(/known scope/); });
});

describe("worker tokens: what is refused, and why (attacks)", () => {
  it("refuses anything that is not a worker token, the same way each time", async () => {
    const t = await mint();
    for (const h of [undefined, "", "Basic abc", "Bearer", "Bearer cmw_", "Bearer cmw_a.b", "Bearer cmk_x.y.z", "Bearer test:x:y", `Bearer ${t.token}x`, `Bearer ${t.token.replace(/\.[^.]+$/, ".AAAA")}`])
      expect(["MALFORMED", "BAD_SIGNATURE", "UNKNOWN_KEY"], String(h)).toContain(await reason(verifyWorkerCall(app, keys, h, { scope: "heartbeat", seq: 1 })));
  });
  it("refuses everything when no signing key is configured", async () => {
    const t = await mint();
    expect(await reason(verifyWorkerCall(app, null, bearer(t.token), { scope: "heartbeat", seq: 1 }))).toBe("UNKNOWN_KEY");
    expect(keysFrom(undefined)).toBeNull(); expect(keysFrom("k1:short")).toBeNull(); expect(keysFrom(`k1:${hex()},oops`)).toBeNull();   // one bad entry spoils the setting
  });
  it("refuses a token whose claims were edited, even to a company that exists", async () => {
    const t = await mint(); const [body, sig] = t.token.slice(4).split(".") as [string, string];
    const edited = Buffer.from(JSON.stringify({ ...claimsOf(t.token), tid: B })).toString("base64url");
    expect(await reason(call(`cmw_${edited}.${sig}`, "heartbeat", 1))).toBe("BAD_SIGNATURE");
    expect(body).not.toBe(edited);
  });
  it("refuses a replayed call, an older number, and a zero or fractional one", async () => {
    const t = await mint();
    await call(t.token, "heartbeat", 5);
    expect(await reason(call(t.token, "heartbeat", 5))).toBe("REPLAYED");       // the exact call sent again
    expect(await reason(call(t.token, "heartbeat", 4))).toBe("REPLAYED");       // an earlier one
    expect(await reason(call(t.token, "heartbeat", 0))).toBe("REPLAYED");
    expect(await reason(call(t.token, "heartbeat", 6.5))).toBe("REPLAYED");
    expect(await reason(call(t.token, "heartbeat", 6))).toBe("ACCEPTED");
  });
  it("lets exactly one of several simultaneous copies of one call win", async () => {
    const t = await mint();
    const outcomes = await Promise.all(Array.from({ length: 8 }, () => reason(call(t.token, "heartbeat", 1))));
    expect(outcomes.filter((o) => o === "ACCEPTED")).toHaveLength(1);
    expect(outcomes.filter((o) => o === "REPLAYED")).toHaveLength(7);
  });
  it("refuses an expired token by the database clock, not the worker's", async () => {
    const t = await mint();
    await owner.query("UPDATE worker_token_grants SET issued_at = issued_at - interval '10 minutes', expires_at = expires_at - interval '10 minutes' WHERE id=$1", [t.id]);
    expect(await reason(call(t.token, "heartbeat", 1))).toBe("EXPIRED");
  });
  it("refuses a token signed with a valid key but a lifetime beyond the cap", async () => {
    const t = await mint(); const c = claimsOf(t.token);
    expect(await reason(call(forge("k2", Buffer.from(KEYSPEC.split(",")[0]!.split(":")[1]!, "hex"), { ...c, exp: c.iat + 86_400 }), "heartbeat", 1))).toBe("BAD_CLAIMS");
  });
  it("refuses a token for another company's grant even when correctly signed (the database is a second lock)", async () => {
    const t = await mint(A); const c = claimsOf(t.token);
    const k2 = Buffer.from(KEYSPEC.split(",")[0]!.split(":")[1]!, "hex");
    expect(await reason(call(forge("k2", k2, { ...c, tid: B }), "heartbeat", 1))).toBe("NO_GRANT");         // A's grant id presented as B's
    expect(await reason(call(forge("k2", k2, { ...c, wid: "someone-else" }), "heartbeat", 1))).toBe("NO_GRANT");  // right company, wrong worker name
  });
  it("refuses a scope the grant was never given, whatever the token says", async () => {
    const t = await mint(A, "w1", ["heartbeat"]); const c = claimsOf(t.token);
    expect(await reason(call(t.token, "claim", 1))).toBe("SCOPE");
    const k2 = Buffer.from(KEYSPEC.split(",")[0]!.split(":")[1]!, "hex");
    expect(await reason(call(forge("k2", k2, { ...c, sc: ["heartbeat", "claim"] }), "claim", 1))).toBe("SCOPE");  // token says yes, the database says no
  });
  it("refuses a revoked token at once", async () => {
    const t = await mint(); await call(t.token, "heartbeat", 1);
    expect(await revokeWorkerToken(app, A, t.id)).toBe(true);
    expect(await reason(call(t.token, "heartbeat", 2))).toBe("REVOKED");
    expect(await revokeWorkerToken(app, B, t.id)).toBe(false);                 // another company cannot revoke (or even see) it
  });
  it("keeps working across a key rotation, and refuses a retired key", async () => {
    const old = await issueWorkerToken(app, oldKeys, { tenantId: A, workerBaseId: "w1", scopes: ["heartbeat"], ttlSeconds: 300, issuedBy: "test" });   // signed with k1 when k1 was the active key
    expect(await reason(call(old.token, "heartbeat", 1))).toBe("ACCEPTED");                                        // k1 is still listed
    expect(await reason(verifyWorkerCall(app, keysFrom(KEYSPEC.split(",")[0]!), bearer(old.token), { scope: "heartbeat", seq: 2 }))).toBe("UNKNOWN_KEY");  // k1 dropped
  });
  it("a token cannot be a person's sign-in, and a person's sign-in cannot be a worker's", async () => {
    const t = await mint();
    const r = await srv.inject({ method: "GET", url: "/v1/inference/suspension", headers: { authorization: bearer(t.token) } });
    expect(r.statusCode).toBe(401);
    const r2 = await srv.inject({ method: "POST", url: "/internal/worker/v1/heartbeat", headers: as(OWNER), payload: { seq: 1, identity: "w1#x" } });
    expect(r2.statusCode).toBe(401);
  });
});

describe("the worker door over HTTP", () => {
  const w = (path: string, token: string | undefined, body: object) => srv.inject({ method: "POST", url: `/internal/worker/v1/${path}`, headers: token ? { authorization: bearer(token) } : {}, payload: body as never });
  it("answers 404 when the door is not switched on", async () => {
    const closed = await buildServer({ pool: app, allowTestSessions: true, storage: store, workerApi: false, workerKeys: keys });
    const t = await mint();
    expect((await closed.inject({ method: "POST", url: "/internal/worker/v1/register", headers: { authorization: bearer(t.token) }, payload: { seq: 1 } })).statusCode).toBe(404);
    const noKey = await buildServer({ pool: app, allowTestSessions: true, storage: store, workerApi: true, workerKeys: null });
    expect((await noKey.inject({ method: "POST", url: "/internal/worker/v1/register", headers: { authorization: bearer(t.token) }, payload: { seq: 1 } })).statusCode).toBe(404);
    await closed.close(); await noKey.close();
  });
  it("refuses with one plain 401 whatever was wrong, and says nothing about why", async () => {
    const t = await mint(A, "w1", ["register"]);
    const bodies = [await w("register", undefined, { seq: 1 }), await w("register", "cmw_x.y", { seq: 1 }), await w("heartbeat", t.token, { seq: 1, identity: "w1#a" }) /* scope */, await w("register", t.token, {}) /* no seq */];
    for (const r of bodies) { expect(r.statusCode).toBe(401); expect(r.json()).toMatchObject({ code: "WORKER_NOT_ACCEPTED" }); expect(JSON.stringify(r.json())).not.toMatch(/REPLAY|EXPIRED|SCOPE|REVOKED|SIGNATURE/); }
  });
  it("registers a worker, pulses for it, and will not pulse for a different worker's name", async () => {
    const t = await mint(A, "httpw", ["register", "heartbeat"]);
    const reg = await w("register", t.token, { seq: 1 }); expect(reg.statusCode).toBe(200);
    const identity = reg.json().identity as string; expect(identity).toMatch(/^httpw#/);
    expect((await w("heartbeat", t.token, { seq: 2, identity })).json()).toEqual({ alive: true });
    expect((await w("heartbeat", t.token, { seq: 3, identity: "other#1234" })).statusCode).toBe(403);
    expect((await w("heartbeat", t.token, { seq: 3, identity })).statusCode).toBe(401);        // a refused call still used its number: the same one cannot be tried again
    expect((await w("heartbeat", t.token, { seq: 4, identity })).statusCode).toBe(200);
  });
  it("sees the company's workers only inside that company", async () => {
    const t = await mint(B, "bw", ["register"]);
    expect((await w("register", t.token, { seq: 1 })).statusCode).toBe(200);
    const mine = (await owner.query("SELECT worker_id FROM worker_heartbeats WHERE tenant_id=$1", [A])).rows.map((r) => r.worker_id as string);
    expect(mine.some((x) => x.startsWith("bw#"))).toBe(false);
  });
});

describe("network isolation is reported, and a missing or stale report stops work", () => {
  it("only a fresh passing report lets a work-taking call through when attestation is required", async () => {
    const t = await mint(A, "attw", ["claim", "attest", "heartbeat"]);
    expect(await reason(call(t.token, "claim", 1, { requireAttestation: true }))).toBe("NOT_ATTESTED");              // nothing reported yet
    const v = await call(t.token, "attest", 2);
    await recordAttestation(app, v, false);
    expect(await reason(call(t.token, "claim", 3, { requireAttestation: true }))).toBe("NOT_ATTESTED");              // reported a failure
    await recordAttestation(app, v, true);
    expect(await reason(call(t.token, "claim", 4, { requireAttestation: true }))).toBe("ACCEPTED");
    await owner.query("UPDATE worker_token_grants SET egress_attested_at = now() - interval '10 minutes' WHERE id=$1", [t.id]);
    expect(await reason(call(t.token, "claim", 5, { requireAttestation: true }))).toBe("NOT_ATTESTED");              // too old: a report is about the past
    expect(await reason(call(t.token, "claim", 6, { requireAttestation: true, maxAttestationAgeSeconds: 3600 }))).toBe("ACCEPTED");
  });
  it("a worker that fails to report is not trusted: heartbeat over HTTP is refused while attestation is required", async () => {
    const strict = await buildServer({ pool: app, allowTestSessions: true, storage: store, workerApi: true, workerKeys: keys, requireWorkerAttestation: true });
    const t = await mint(A, "strictw", ["register", "heartbeat", "attest"]);
    const h = (path: string, body: object) => strict.inject({ method: "POST", url: `/internal/worker/v1/${path}`, headers: { authorization: bearer(t.token) }, payload: body as never });
    const id = (await h("register", { seq: 1 })).json().identity as string;
    expect((await h("heartbeat", { seq: 2, identity: id })).statusCode).toBe(401);
    expect((await h("attest", { seq: 3, ok: true })).statusCode).toBe(200);
    expect((await h("heartbeat", { seq: 4, identity: id })).statusCode).toBe(200);
    expect((await h("attest", { seq: 5, ok: false })).statusCode).toBe(200);
    expect((await h("heartbeat", { seq: 6, identity: id })).statusCode).toBe(401);
    await strict.close();
  });
});

describe("the egress probe fails closed", () => {
  const dialWith = (m: Record<string, "connected" | "blocked" | "error">): Dial => async (t) => m[`${t.host}:${t.port}`] ?? "blocked";
  const need = [{ host: "control.internal", port: 443 }], never = [{ host: "1.1.1.1", port: 443 }, { host: "169.254.169.254", port: 80 }];
  it("passes only when every forbidden address is closed and every needed one answers", async () => {
    expect(await probeEgress({ mustReach: need, mustNotReach: never, dial: dialWith({ "control.internal:443": "connected" }) })).toMatchObject({ ok: true, checked: { reached: 1, refused: 2 } });
  });
  it("fails when a forbidden address answers, when the needed one does not, or when the answer is unclear", async () => {
    expect((await probeEgress({ mustReach: need, mustNotReach: never, dial: dialWith({ "control.internal:443": "connected", "1.1.1.1:443": "connected" }) })).ok).toBe(false);
    expect((await probeEgress({ mustReach: need, mustNotReach: never, dial: dialWith({}) })).ok).toBe(false);                      // a worker with no network at all is not a working worker
    expect((await probeEgress({ mustReach: need, mustNotReach: never, dial: dialWith({ "control.internal:443": "connected", "169.254.169.254:80": "error" }) })).ok).toBe(false);
    expect((await probeEgress({ mustReach: need, mustNotReach: never, dial: async () => { throw new Error("boom"); } })).ok).toBe(false);
  });
  it("proves nothing when given nothing to check", async () => {
    expect((await probeEgress({ mustReach: need, mustNotReach: [], dial: dialWith({ "control.internal:443": "connected" }) })).ok).toBe(false);
    expect((await probeEgress({ mustReach: [], mustNotReach: never, dial: dialWith({}) })).ok).toBe(false);
  });
  it("with the real dialer, sees an open local port as reachable and a closed one as refused", async () => {
    const open = createServer((s) => s.end()); await new Promise<void>((r) => open.listen(0, "127.0.0.1", r));
    const openPort = (open.address() as { port: number }).port;
    const closed = createServer(); await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r)); const closedPort = (closed.address() as { port: number }).port; await new Promise((r) => closed.close(r));
    try {
      expect((await probeEgress({ mustReach: [{ host: "127.0.0.1", port: openPort }], mustNotReach: [{ host: "127.0.0.1", port: closedPort }] })).ok).toBe(true);
      expect((await probeEgress({ mustReach: [{ host: "127.0.0.1", port: closedPort }], mustNotReach: [{ host: "127.0.0.1", port: openPort }] })).ok).toBe(false);
    } finally { open.close(); }
  });
});

describe("emergency suspension", () => {
  it("stops new work, stops queued work from starting, revokes worker tokens, and leaves other companies alone", async () => {
    const t = await mint(A, "susp", ["heartbeat", "attest"]); await call(t.token, "heartbeat", 1);
    const queued = await req("susp-queued-0001");
    const res = await suspendInference(app, A, OWNER, "synthetic drill");
    expect(res.revokedGrants).toBeGreaterThan(0);
    await expect(req("susp-new-0002")).rejects.toMatchObject({ code: "INFERENCE_SUSPENDED" });                       // refused at the gateway, with a receipt
    expect(await runNext(app, A, { storage: store, workerId: "susp#1", sleep: async () => undefined })).toBeNull();   // nothing dispatched
    expect(await status(queued.id)).toBe("queued");
    expect(await reason(call(t.token, "heartbeat", 2))).toBe("REVOKED");
    const fresh = await mint(A, "susp2", ["heartbeat", "attest"]);                                                    // a new token does not get around it
    expect(await reason(call(fresh.token, "heartbeat", 1))).toBe("SUSPENDED");
    expect(await reason(call(fresh.token, "attest", 2))).toBe("ACCEPTED");                                           // it may still say it is shut
    // Other company: untouched.
    const bTok = await mint(B, "bw2", ["heartbeat"]); expect(await reason(call(bTok.token, "heartbeat", 1))).toBe("ACCEPTED");
    const receipts = (await owner.query("SELECT event FROM inference_receipts WHERE tenant_id=$1 AND event IN ('inference_suspended','refused')", [A])).rows.map((r) => r.event);
    expect(receipts).toContain("inference_suspended"); expect(receipts).toContain("refused");
  });
  it("is backed by the database: even a bug that tries to start a queued request is refused", async () => {
    const queued = (await owner.query("SELECT id FROM inference_requests WHERE tenant_id=$1 AND status='queued' LIMIT 1", [A])).rows[0].id as string;
    await expect(withTenant(app, A, (c) => c.query("UPDATE inference_requests SET status='running', lease_owner='x', lease_expires_at=now()+interval '1 minute' WHERE id=$1", [queued]))).rejects.toThrow(/INFERENCE_SUSPENDED/);
    const row = (await owner.query("SELECT * FROM inference_requests WHERE id=$1", [queued])).rows[0]; delete row.id; row.idempotency_key = "direct-insert-0001";
    const cols = Object.keys(row);
    await expect(owner.query(`INSERT INTO inference_requests(${cols.join(",")}) VALUES (${cols.map((_, n) => `$${n + 1}`).join(",")})`, cols.map((k) => (row[k] !== null && typeof row[k] === "object" && !(row[k] instanceof Date) ? JSON.stringify(row[k]) : row[k])))).rejects.toThrow(/INFERENCE_SUSPENDED/);
  });
  it("cannot be lifted by a member who is not an owner, and is reported and lifted by the owner over HTTP", async () => {
    expect((await srv.inject({ method: "POST", url: "/v1/inference/suspension", headers: as(EDITOR), payload: { suspended: false } })).statusCode).toBe(403);
    expect((await srv.inject({ method: "GET", url: "/v1/inference/suspension", headers: as(OWNER) })).json()).toEqual({ suspended: true });
    expect((await srv.inject({ method: "POST", url: "/v1/inference/suspension", headers: as(OWNER), payload: { suspended: "no" } })).statusCode).toBe(422);
    const r = await srv.inject({ method: "POST", url: "/v1/inference/suspension", headers: as(OWNER), payload: { suspended: false } });
    expect(r.json()).toEqual({ suspended: false });
  });
  it("after it is lifted, the queued request runs, and the tokens that were revoked stay revoked", async () => {
    const old = (await owner.query("SELECT id FROM worker_token_grants WHERE tenant_id=$1 AND worker_base_id='susp'", [A])).rows[0].id as string;
    expect((await owner.query("SELECT revoked_at FROM worker_token_grants WHERE id=$1", [old])).rows[0].revoked_at).not.toBeNull();
    const done = await runNext(app, A, { storage: store, workerId: "susp#2", sleep: async () => undefined });
    expect(done).toMatchObject({ outcome: "succeeded" });
  });
  it("the owner can suspend over HTTP, with a reason, and a second suspension changes nothing", async () => {
    expect((await srv.inject({ method: "POST", url: "/v1/inference/suspension", headers: as(OWNER), payload: { suspended: true } })).statusCode).toBe(422);
    const a = await srv.inject({ method: "POST", url: "/v1/inference/suspension", headers: as(OWNER), payload: { suspended: true, reason: "drill" } });
    expect(a.json()).toMatchObject({ suspended: true });
    expect((await srv.inject({ method: "POST", url: "/v1/inference/suspension", headers: as(OWNER), payload: { suspended: true, reason: "again" } })).statusCode).toBe(200);
    expect((await owner.query("SELECT count(*)::int n FROM inference_halts WHERE tenant_id=$1", [A])).rows[0].n).toBe(1);
    expect(await resumeInference(app, A, OWNER)).toBe(true); expect(await resumeInference(app, A, OWNER)).toBe(false);
    void GatewayRefused;
  });
});
