import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint, type Fixture } from "../../../packages/db/test/registry-fixture";
import { FsStorage } from "../src/storage";
import { buildServer } from "../src/server";
import { submit, cancel, suspendInference, resumeInference, reconcileExposure, type Submission } from "../src/inference/gateway";
import { recoverLost, escalateCancellations, claimNext, WorkerOutOfService } from "../src/inference/gateway";
import type { Storage } from "../src/storage";
import { issueWorkerToken, keysFrom, revokeWorkerToken, verifyWorkerCall, recordAttestation, WorkerAuthRefused, type Scope } from "../src/inference/worker-auth";
import * as jobs from "../src/inference/worker-jobs";
import { runSynthetic } from "../src/inference/synthetic-provider";
import { assetVersion } from "./helpers-cast";
import { insertRights } from "../src/rights";
import { withTenant } from "../../../packages/db/src/withTenant";

// CM-009 (CM-R37, CM-R38, CM-R42): the worker talks to the API over HTTP and nothing else. These tests drive the real routes and the real database;
// the only simulated part is the model (the synthetic provider makes a labelled test pattern). Nothing here proves anything about a hosted network.
const root = mkdtempSync(join(tmpdir(), "cm-r4-")); const store = new FsStorage(root);
const putRaw = async (key: string, b: Buffer) => { const f = join(root, key); await mkdir(dirname(f), { recursive: true }); await writeFile(f, b); };
const USER = "00000000-0000-0000-0000-0000000000a1";
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string, PA: string, video: Fixture, n = 0;
const keys = keysFrom(`h1:${randomBytes(32).toString("hex")}`)!;
const base = (o: Partial<Submission> = {}): Submission => ({ tenantId: A, principalId: USER, projectId: PA, kind: "text_to_video", role: "preview", checkpointId: video.id, manifestSha256: video.manifest, mode: "simulation", territory: "GH", use: "internal_testing", idempotencyKey: `cr1-${++n}-${Date.now()}`, payload: { prompt: "a lantern", seconds: 1 }, ...o });
const row = async (id: string) => (await owner.query("SELECT * FROM inference_requests WHERE id=$1", [id])).rows[0];
const events = async (id: string) => (await owner.query("SELECT event FROM inference_receipts WHERE request_id=$1 ORDER BY id", [id])).rows.map((r) => r.event as string);

// One worker as the outside world sees it: a token, a call counter, a way to post. It never touches the database.
const SCOPES: Scope[] = ["register", "heartbeat", "claim", "settle", "attest"];
async function newWorker(name: string, tenant = A, o: { ttl?: number; scopes?: Scope[]; server?: typeof srv } = {}) {
  const t = await issueWorkerToken(app, keys, { tenantId: tenant, workerBaseId: name, scopes: o.scopes ?? SCOPES, ttlSeconds: o.ttl ?? 600, issuedBy: "wh-test" });
  let seq = 0;
  const post = (path: string, body: Record<string, unknown> = {}, extra: { seq?: number } = {}) => (o.server ?? srv).inject({ method: "POST", url: `/internal/worker/v1/${path}`, headers: { authorization: `Bearer ${t.token}` }, payload: { seq: extra.seq ?? ++seq, ...body } as never });
  const w = { t, post, identity: "", async register(vram = 48, kinds = ["text_to_video", "text"]) { w.identity = (await post("register")).json().identity; await post("capabilities", { identity: w.identity, vram_gb: vram, kinds }); return w; } };
  return w;
}
type W = Awaited<ReturnType<typeof newWorker>>;
const claim = async (w: W) => (await w.post("claim", { identity: w.identity })).json();
// Does the work the way a real worker would: makes bytes, asks for an upload, puts them where it was told, registers them, settles.
async function deliver(w: W, job: { request_id: string; attempt: number; kind: string; request_hash: string; payload: Record<string, unknown> }, tamper?: (b: Buffer) => Buffer) {
  const out = await runSynthetic({ requestId: job.request_id, requestHash: job.request_hash, kind: job.kind as never, payload: job.payload, scenario: "ok" }, async () => undefined, async () => undefined);
  let bytes: Buffer = Buffer.from(await readFile(out.path)); const sha = createHash("sha256").update(bytes).digest("hex");
  if (tamper) bytes = tamper(bytes);
  const up = (await w.post("uploads", { identity: w.identity, request_id: job.request_id, attempt: job.attempt, mime: out.mime, bytes: bytes.length })).json();
  if (up.upload_id) await store.putBytes(up.key, bytes);
  return { up, sha, bytes, mime: out.mime, register: () => w.post("artifacts", { identity: w.identity, request_id: job.request_id, attempt: job.attempt, upload_id: up.upload_id, sha256: sha, bytes: bytes.length }), settle: () => w.post("settle", { identity: w.identity, request_id: job.request_id, attempt: job.attempt, upload_id: up.upload_id }) };
}
const queue = async (o: Partial<Submission> = {}) => (await submit(app, base(o))).id as string;


beforeAll(async () => {
  ({ owner, app } = await freshDb()); app.on("error", () => undefined); app.on("connect", (c) => { c.on("error", () => undefined); });
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  PA = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'p') RETURNING id", [A])).rows[0].id;
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000), ($2, 1000000000)", [A, B]);
  await owner.query("SELECT provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
  const { reviewer } = await reviewers(owner);
  video = await syntheticCheckpoint(owner, reviewer, "sh-video", { family: "wan", role: "preview", modes: ["text_to_video", "image_to_video", "text"], vram: 12 });
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: store, workerApi: true, workerKeys: keys, housekeeping: false });
}, 90000);
beforeEach(async () => { for (const t of [A, B]) { await resumeInference(app, t, USER).catch(() => undefined); for (const r of (await owner.query("SELECT id FROM inference_requests WHERE tenant_id=$1 AND status IN ('queued','running','quarantined')", [t])).rows) await cancel(app, t, r.id).catch(() => undefined); } });
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

const state = async (uploadId: string) => (await owner.query("SELECT state FROM worker_uploads WHERE id=$1", [uploadId])).rows[0].state as string;
const status = async (id: string) => (await row(id)).status as string;


// CM-009A: lifting a worker's quarantine. Tested as an attacker would try it: the wrong person, an old case, a replay, an old credential, money still open.
const OWNER = "00000000-0000-0000-0000-0000000000a1", DIRECTOR = "00000000-0000-0000-0000-0000000000a2", EDITOR = "00000000-0000-0000-0000-0000000000a3", STRANGER = "00000000-0000-0000-0000-0000000000a4", OWNER_B = "00000000-0000-0000-0000-0000000000b1";
const as = (tenant: string, who: string) => ({ authorization: `Bearer test:${tenant}:${who}` });
const post = (url: string, tenant: string, who: string, payload: object = {}) => srv.inject({ method: "POST", url, headers: as(tenant, who), payload });
const list = async (tenant = A, who = OWNER) => (await srv.inject({ method: "GET", url: "/v1/inference/workers/quarantined", headers: as(tenant, who) })).json().workers as Array<{ worker: string; case: string; since: string; unsettled_requests: number }>;
const REASON = "Reinstalled the machine from a clean image; the owner checked it.";
const release = (worker: string, c: string, who = OWNER, reason = REASON, tenant = A, machine_replaced = true) => post(`/v1/inference/workers/${encodeURIComponent(worker)}/quarantine-release`, tenant, who, { case: c, reason, machine_replaced });
const quarantinedCount = async (base: string) => (await owner.query("SELECT count(*)::int n FROM worker_heartbeats WHERE base_id=$1 AND quarantined_at IS NOT NULL AND quarantine_released_at IS NULL", [base])).rows[0].n as number;

// A worker that ignored a stop: its request is cancelled, the stop is fenced, and the worker is put out of service.
async function quarantined(name: string) {
  const w = await newWorker(name); await w.register(); const id = await queue(); await claim(w);
  await owner.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp() - interval '10 minutes' WHERE id=$1", [id]);
  expect((await escalateCancellations(app, A, 5)).cancelled).toBe(1);
  return { w, id, name };
}
// The money a cancelled request left open is settled by a person's reconciliation; only then can its worker be released.
const settle = async (id: string) => { expect((await row(id)).exposure_open).toBe(true); await reconcileExposure(app, A, id, { source: "operator-test", amountMicros: 0 }); expect((await row(id)).exposure_open).toBe(false); };
beforeAll(async () => {
  await owner.query("INSERT INTO members(tenant_id, principal_id, role) VALUES ($1,$2,'owner'), ($1,$3,'director'), ($1,$4,'editor'), ($5,$6,'owner')", [A, OWNER, DIRECTOR, EDITOR, B, OWNER_B]);
});

// CM-009A review round 4 (Codex on b5ef729). Each test failed on that head for the reason the reviewer gave.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bearer = (t: string) => `Bearer ${t}`;

describe("round 4 / a worker that registered again", () => {
  it("[P1] when an earlier incarnation is quarantined, a later incarnation of the same worker gets no work either, and a claim already racing it is refused", async () => {
    const name = "r4-sibling"; const w = await newWorker(name); await w.register(); const id = await queue(); await claim(w);
    const first = w.identity; await w.register();                                                                       // a second incarnation, same credential; the first still holds the request
    expect(w.identity).not.toBe(first);
    await owner.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp() - interval '10 minutes', cancel_worker_id = lease_owner WHERE id=$1", [id]);   // a stop nobody acknowledged
    expect((await escalateCancellations(app, A, 5)).cancelled).toBe(1);                                                 // quarantines the incarnation that held the work
    expect(await quarantinedCount(name)).toBe(1);
    await queue();
    const got = await w.post("claim", { identity: w.identity });                                                        // before the fix: the new incarnation was handed the next request
    expect(got.statusCode, got.body).toBe(403);
    expect((await owner.query("SELECT count(*)::int n FROM inference_requests WHERE tenant_id=$1 AND status='running' AND lease_owner=$2", [A, w.identity])).rows[0].n).toBe(0);
    // Each layer alone must hold. The identity check: any call by the later incarnation is refused, whatever it asks for.
    const caps = await w.post("capabilities", { identity: w.identity, vram_gb: 24, kinds: ["text"] }); expect(caps.statusCode, caps.body).toBe(403);
    // The dispatch itself: even a claim that got past the identity check is refused inside the dispatch transaction, and takes nothing.
    const grant = (await owner.query("SELECT grant_id FROM worker_heartbeats WHERE worker_id=$1", [w.identity])).rows[0].grant_id as string;
    await expect(claimNext(app, A, { workerId: w.identity, grantId: grant })).rejects.toBeInstanceOf(WorkerOutOfService);
  });
});

describe("round 4 / deadlines on the remote worker path", () => {
  it("[P2] a request that runs past its deadline is told to stop when it renews, and a result delivered after the deadline is discarded as timed out", async () => {
    const w = await newWorker("r4-deadline"); await w.register(); const id = await queue(); const job = (await claim(w)).job;
    const d = await deliver(w, job); expect((await d.register()).statusCode).toBe(200);
    await owner.query("UPDATE inference_requests SET deadline_at = clock_timestamp() - interval '1 second' WHERE id=$1", [id]);
    const renew = await w.post("renew", { identity: w.identity, request_id: id, attempt: job.attempt });
    expect(renew.json().cancel_requested, renew.body).toBe(true);                                                       // before the fix: false, the worker kept the GPU
    expect((await owner.query("SELECT cancel_requested_at IS NOT NULL AS asked FROM inference_requests WHERE id=$1", [id])).rows[0].asked).toBe(true);
    expect((await events(id))).toContain("cancel_requested");
    // A second attempt that never renewed: its result arrives after the deadline.
    const w2 = await newWorker("r4-deadline-2"); await w2.register(); const id2 = await queue(); const job2 = (await claim(w2)).job;
    const d2 = await deliver(w2, job2); expect((await d2.register()).statusCode).toBe(200);
    await owner.query("UPDATE inference_requests SET deadline_at = clock_timestamp() - interval '1 second' WHERE id=$1", [id2]);
    await d2.settle();
    const r2 = await row(id2); expect(r2.status).toBe("timed_out"); expect(r2.error_code).toBe("TIMED_OUT");          // before the fix: succeeded
  });
  it("a request inside its deadline is unaffected", async () => {
    const w = await newWorker("r4-in-time"); await w.register(); const id = await queue(); const job = (await claim(w)).job;
    const renew = await w.post("renew", { identity: w.identity, request_id: id, attempt: job.attempt }); expect(renew.json().cancel_requested).toBe(false);
    const d = await deliver(w, job); await d.register(); expect((await d.settle()).statusCode).toBe(200); expect(await status(id)).toBe("succeeded");
  });
});

describe("round 4 / credential rollover", () => {
  it("[P2] a worker can move its identity to a newer credential of the same worker; only that, only forwards, never from a revoked credential", async () => {
    const name = "r4-roll"; const w = await newWorker(name); await w.register(); const identity = w.identity;
    const other = await newWorker("r4-roll-other"); await other.register();                                            // made BEFORE the new credential, so only the same-worker rule can refuse it
    const n1 = await issueWorkerToken(app, keys, { tenantId: A, workerBaseId: name, scopes: SCOPES, ttlSeconds: 600, issuedBy: "wh-test" });
    const send = (token: string, body: Record<string, unknown>) => srv.inject({ method: "POST", url: "/internal/worker/v1/rollover", headers: { authorization: `Bearer ${token}` }, payload: body as never });
    const before = await srv.inject({ method: "POST", url: "/internal/worker/v1/claim", headers: { authorization: `Bearer ${n1.token}` }, payload: { seq: 1, identity } });
    expect(before.statusCode).toBe(403);                                                                                // the new credential alone does not carry the identity
    // not another worker's identity, not a name the credential is not for
    expect((await send(n1.token, { seq: 2, identity: other.identity })).statusCode).toBe(403);
    const rolled = await send(n1.token, { seq: 3, identity }); expect(rolled.statusCode, rolled.body).toBe(200);        // before the fix: no such route
    expect((await srv.inject({ method: "POST", url: "/internal/worker/v1/claim", headers: { authorization: `Bearer ${n1.token}` }, payload: { seq: 4, identity } })).statusCode).toBe(200);
    expect((await w.post("claim", { identity })).statusCode).toBe(403);                                                 // the old credential no longer carries it
    expect((await owner.query("SELECT detail->>'worker' AS w FROM inference_receipts WHERE event='worker_credential_rolled' ORDER BY id DESC LIMIT 1")).rows[0].w).toBe(identity);
    // never from a revoked credential: an owner who revoked it meant it
    const w3 = await newWorker("r4-roll-revoked"); await w3.register(); await revokeWorkerToken(app, A, w3.t.id);
    const n3 = await issueWorkerToken(app, keys, { tenantId: A, workerBaseId: "r4-roll-revoked", scopes: SCOPES, ttlSeconds: 600, issuedBy: "wh-test" });
    expect((await send(n3.token, { seq: 1, identity: w3.identity })).statusCode).toBe(403);
    // never backwards onto an older credential
    const w4 = await newWorker("r4-roll-back"); const n4 = await issueWorkerToken(app, keys, { tenantId: A, workerBaseId: "r4-roll-back", scopes: SCOPES, ttlSeconds: 600, issuedBy: "wh-test" });
    const id4 = (await srv.inject({ method: "POST", url: "/internal/worker/v1/register", headers: { authorization: `Bearer ${n4.token}` }, payload: { seq: 1 } })).json().identity;
    expect((await send(w4.t.token, { seq: 2, identity: id4 })).statusCode).toBe(403);
  });
});
