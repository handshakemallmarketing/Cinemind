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
import { recoverLost, escalateCancellations } from "../src/inference/gateway";
import type { Storage } from "../src/storage";
import { issueWorkerToken, keysFrom, revokeWorkerToken, verifyWorkerCall, recordAttestation, WorkerAuthRefused, type Scope } from "../src/inference/worker-auth";
import * as jobs from "../src/inference/worker-jobs";
import { runSynthetic } from "../src/inference/synthetic-provider";
import { assetVersion } from "./helpers-cast";
import { insertRights } from "../src/rights";
import { withTenant } from "../../../packages/db/src/withTenant";

// CM-009 (CM-R37, CM-R38, CM-R42): the worker talks to the API over HTTP and nothing else. These tests drive the real routes and the real database;
// the only simulated part is the model (the synthetic provider makes a labelled test pattern). Nothing here proves anything about a hosted network.
const root = mkdtempSync(join(tmpdir(), "cm-r3-")); const store = new FsStorage(root);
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

// CM-009A review round 3 (Codex on c029d9a): six findings, each reproduced here first. The honest reading of each test is in docs/registers/CM-009A-REVIEW-FINDINGS.md.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const bearer = (t: string) => `Bearer ${t}`;

describe("round 3 / quarantine: scoping and the database boundary", () => {
  it("[P1] a quarantine in another company under the same worker name cannot make this company's release stale or block its replacement credential", async () => {
    const name = "r3-same-name";
    const q = await quarantined(name); await settle(q.id);
    const c = (await list()).find((x) => x.worker === name)!.case;
    // The other company's worker of the same name registers and is quarantined LATER than ours.
    const wb = await newWorker(name, B); await wb.register();
    await owner.query("UPDATE worker_heartbeats SET quarantined_at = clock_timestamp() + interval '1 second' WHERE tenant_id=$1 AND base_id=$2", [B, name]);
    const r = await release(name, c); expect(r.statusCode, r.body).toBe(200);                                       // before the fix: 409 STALE_CASE, computed from B's newer quarantine
    const cred = await post(`/v1/inference/workers/quarantine-release/${r.json().release_id}/credential`, A, OWNER, { scopes: ["register", "heartbeat"], ttl_seconds: 300 });
    expect(cred.statusCode, cred.body).toBe(200);                                                                  // before the fix: NOT_RELEASED, because B is still quarantined
    expect(await owner.query("SELECT 1 FROM worker_heartbeats WHERE tenant_id=$1 AND base_id=$2 AND quarantine_released_at IS NULL AND quarantined_at IS NOT NULL", [B, name]).then((x) => x.rowCount)).toBe(1);   // B's quarantine is untouched
  });
  it("[P1] the application role cannot clear, move or erase a quarantine; it can still start one", async () => {
    const q = await quarantined("r3-clear"); const before = (await owner.query("SELECT quarantined_at FROM worker_heartbeats WHERE base_id=$1 AND quarantined_at IS NOT NULL", [q.name])).rows[0].quarantined_at as Date;
    await expect(withTenant(app, A, (c) => c.query("UPDATE worker_heartbeats SET quarantined_at = NULL WHERE base_id=$1", [q.name]))).rejects.toThrow(/quarantine/i);       // before the fix: succeeds
    await expect(withTenant(app, A, (c) => c.query("UPDATE worker_heartbeats SET quarantined_at = clock_timestamp() WHERE base_id=$1", [q.name]))).rejects.toThrow(/quarantine/i);   // moving it would change the case token
    await expect(app.query("DELETE FROM worker_heartbeats WHERE base_id=$1", [q.name])).rejects.toThrow(/permission denied|row-level security/);
    expect((await owner.query("SELECT quarantined_at FROM worker_heartbeats WHERE base_id=$1 AND quarantined_at IS NOT NULL", [q.name])).rows[0].quarantined_at).toEqual(before);
    const again = await newWorker(q.name); expect((await again.post("register")).statusCode).toBe(403);               // still out of service
    const w = await newWorker("r3-start"); await w.register();                                                      // starting a quarantine is still allowed (the stop path needs it)
    await withTenant(app, A, (c) => c.query("UPDATE worker_heartbeats SET quarantined_at = coalesce(quarantined_at, clock_timestamp()) WHERE base_id='r3-start'"));
    expect(await quarantinedCount("r3-start")).toBe(1);
  });
  it("[P2] release looks at every incarnation of the worker, not only the quarantined one: an earlier incarnation's unsettled work blocks it, and the list says so", async () => {
    const name = "r3-incarnations"; const w = await newWorker(name); await w.register(); const id = await queue(); await claim(w);
    expect(await status(id)).toBe("running");
    const first = w.identity; await w.register();                                                                  // a second incarnation supersedes the first and does not settle its work
    expect(w.identity).not.toBe(first); expect(await status(id)).toBe("running");
    await owner.query("UPDATE worker_heartbeats SET quarantined_at = clock_timestamp() WHERE worker_id=$1", [w.identity]);   // only the newest incarnation is quarantined
    const entry = (await list()).find((x) => x.worker === name)!;
    expect(entry.unsettled_requests).toBe(1);                                                                       // before the fix: 0
    const r = await release(name, entry.case); expect(r.statusCode, r.body).toBe(409); expect(r.json().code).toBe("EXPOSURE_OPEN");   // before the fix: 200 and a new credential
    expect(await quarantinedCount(name)).toBe(1);
  });
});

describe("round 3 / worker calls", () => {
  it("[P2] a revocation that commits while a call is being verified refuses that call; so does an expiry during the wait", async () => {
    const w = await newWorker("r3-revoke"); await w.register();
    const hold = await owner.connect();
    try {
      await hold.query("BEGIN"); await hold.query("UPDATE worker_token_grants SET revoked_at = clock_timestamp() WHERE id=$1", [w.t.id]);   // revocation in flight, not yet committed
      const call = verifyWorkerCall(app, keys, bearer(w.t.token), { scope: "claim", seq: 9_000 }).then(() => "accepted", (e) => (e instanceof WorkerAuthRefused ? e.reason : String(e)));
      await sleep(400); await hold.query("COMMIT");
      expect(await call).toBe("REVOKED");                                                                           // before the fix: accepted
    } finally { hold.release(); }
    const short = await issueWorkerToken(app, keys, { tenantId: A, workerBaseId: "r3-expire", scopes: ["claim"], ttlSeconds: 2, issuedBy: "wh-test" });
    const hold2 = await owner.connect();
    try {
      await hold2.query("BEGIN"); await hold2.query("SELECT 1 FROM worker_token_grants WHERE id=$1 FOR UPDATE", [short.id]);
      const call = verifyWorkerCall(app, keys, bearer(short.token), { scope: "claim", seq: 1 }).then(() => "accepted", (e) => (e instanceof WorkerAuthRefused ? e.reason : String(e)));
      await sleep(2600); await hold2.query("COMMIT");
      expect(await call).toBe("EXPIRED");                                                                           // before the fix: accepted
    } finally { hold2.release(); }
  });
  it("[P2] work is not dispatched to a grant that was revoked after the call was verified", async () => {
    const w = await newWorker("r3-dispatch"); await w.register(); const id = await queue();
    const v = await verifyWorkerCall(app, keys, bearer(w.t.token), { scope: "claim", seq: 5_000 });                // the call was fine when it was checked...
    await revokeWorkerToken(app, A, w.t.id);                                                                        // ...and the credential was revoked before dispatch
    await expect(jobs.claimHttp(app, v, w.identity)).rejects.toMatchObject({ code: "WORKER_NOT_ACCEPTED" });        // before the fix: the request was handed over
    expect(await status(id)).toBe("queued");
  });
  it("[P2] at most three uploads are open per attempt, even when requests arrive together", async () => {
    const w = await newWorker("r3-uploads"); await w.register(); const id = await queue(); const job = (await claim(w)).job;
    await owner.query("CREATE OR REPLACE FUNCTION r3_slow_upload() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.4); RETURN NEW; END $$");
    await owner.query("CREATE TRIGGER r3_slow BEFORE INSERT ON worker_uploads FOR EACH ROW EXECUTE FUNCTION r3_slow_upload()");     // widens the window between the count and the insert
    try {
      const asks = []; for (let i = 0; i < 6; i++) { asks.push(w.post("uploads", { identity: w.identity, request_id: id, attempt: job.attempt, mime: "video/mp4", bytes: 1000 + i })); await sleep(40); }
      const answers = await Promise.all(asks);
      const ok = answers.filter((a) => a.statusCode === 200).length;
      expect((await owner.query("SELECT count(*)::int n FROM worker_uploads WHERE request_id=$1 AND state='issued'", [id])).rows[0].n).toBeLessThanOrEqual(3);   // before the fix: 6
      expect(ok).toBe(3); expect(answers.filter((a) => a.statusCode === 429).length).toBe(3);
    } finally { await owner.query("DROP TRIGGER r3_slow ON worker_uploads"); }
  });
  it("[P1] the isolation reporter and the worker can share one credential: a report never makes the worker's next call a replay", async () => {
    const w = await newWorker("r3-shared"); await w.register();                                                    // register, capabilities: seq 1 and 2
    expect((await w.post("heartbeat", { identity: w.identity })).statusCode).toBe(200);                              // seq 3
    const report = await verifyWorkerCall(app, keys, bearer(w.t.token), { scope: "attest", seq: Date.now() * 1000 }); await recordAttestation(app, report, true);   // what isolation-report-cli sends
    const next = await w.post("heartbeat", { identity: w.identity });                                                // seq 4
    expect(next.statusCode, next.body).toBe(200);                                                                    // before the fix: 401, so the worker stops as untrusted
    await expect(verifyWorkerCall(app, keys, bearer(w.t.token), { scope: "attest", seq: 5 })).rejects.toMatchObject({ reason: "REPLAYED" });       // the reporter's own numbers are still protected
    await expect(verifyWorkerCall(app, keys, bearer(w.t.token), { scope: "heartbeat", seq: 3 })).rejects.toMatchObject({ reason: "REPLAYED" });    // and so are the worker's
  });
  it("[P1] a report sent with its own credential attests the worker it belongs to, and a failing report un-attests it", async () => {
    const worker = await newWorker("r3-split"); await worker.register();
    const rep = await issueWorkerToken(app, keys, { tenantId: A, workerBaseId: "r3-split", scopes: ["attest"], ttlSeconds: 300, issuedBy: "wh-test" });
    const need = () => verifyWorkerCall(app, keys, bearer(worker.t.token), { scope: "heartbeat", seq: ++seqNo, requireAttestation: true }).then(() => "ok", (e) => (e instanceof WorkerAuthRefused ? e.reason : String(e)));
    let seqNo = 100;
    expect(await need()).toBe("NOT_ATTESTED");
    const send = async (ok: boolean, seq: number) => recordAttestation(app, await verifyWorkerCall(app, keys, bearer(rep.token), { scope: "attest", seq }), ok);
    await send(true, 1); expect(await need()).toBe("ok");                                                            // before the fix: still NOT_ATTESTED, the report landed on the reporter's own grant
    await send(false, 2); expect(await need()).toBe("NOT_ATTESTED");
    const other = await newWorker("r3-someone-else"); await other.register();
    const bystander = verifyWorkerCall(app, keys, bearer(other.t.token), { scope: "heartbeat", seq: 50, requireAttestation: true });
    await expect(bystander).rejects.toMatchObject({ reason: "NOT_ATTESTED" });                                       // a report for one worker never attests another
  });
});

describe("round 3 / found by CI on 35fc30a", () => {
  it("a credential for the longest time allowed is always issued, however fast the machine is (the two timestamps come from one reading of the clock)", async () => {
    const failures: string[] = [];
    for (let i = 0; i < 300; i++) { try { await issueWorkerToken(app, keys, { tenantId: A, workerBaseId: `r3-long-${i % 5}`, scopes: ["register"], ttlSeconds: 900, issuedBy: "wh-test" }); } catch (e) { failures.push((e as Error).message.slice(0, 100)); } }
    expect(failures, failures[0]).toEqual([]);
    const g = (await owner.query("SELECT extract(epoch FROM (expires_at - issued_at))::int AS s FROM worker_token_grants WHERE worker_base_id LIKE 'r3-long-%'")).rows;
    expect(new Set(g.map((r) => r.s))).toEqual(new Set([900]));
  });
});
