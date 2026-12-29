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
import { submit, cancel, suspendInference, resumeInference, type Submission } from "../src/inference/gateway";
import { sweepUploads, stopReport } from "../src/inference/worker-jobs";
import { recoverLost, escalateCancellations } from "../src/inference/gateway";
import type { Storage } from "../src/storage";
import { issueWorkerToken, keysFrom, revokeWorkerToken, type Scope } from "../src/inference/worker-auth";
import { runSynthetic } from "../src/inference/synthetic-provider";
import { assetVersion } from "./helpers-cast";
import { insertRights } from "../src/rights";
import { withTenant } from "../../../packages/db/src/withTenant";

// CM-009 (CM-R37, CM-R38, CM-R42): the worker talks to the API over HTTP and nothing else. These tests drive the real routes and the real database;
// the only simulated part is the model (the synthetic provider makes a labelled test pattern). Nothing here proves anything about a hosted network.
const root = mkdtempSync(join(tmpdir(), "cm-cr1-")); const store = new FsStorage(root);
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

// CM-009A, independent review round 1 (Codex, reviewing 268a353). Each test reproduced a finding before it was fixed; the comment on each names it.
describe("CM-009A review round 1: worker identity and stop", () => {
  it("[finding 1] a worker that was put out of service cannot come back by registering again with the same credential", async () => {
    const w = await newWorker("r1-quar"); await w.register(); const id = await queue(); const job = (await claim(w)).job;
    await owner.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp() - interval '10 minutes' WHERE id=$1", [id]);
    expect((await escalateCancellations(app, A, 5)).cancelled).toBe(1);
    expect((await owner.query("SELECT quarantined_at FROM worker_heartbeats WHERE worker_id=$1", [w.identity])).rows[0].quarantined_at).not.toBeNull();
    const again = await w.post("register"); expect(again.statusCode).toBe(403); expect(again.json().identity).toBeUndefined();
    const other = await newWorker("r1-quar");                                                     // a fresh credential for the same worker name is no way back either
    expect((await other.post("register")).statusCode).toBe(403);
    const clean = await newWorker("r1-clean"); expect((await clean.post("register")).statusCode).toBe(200);   // other workers are unaffected
    void job;
  });

  it("[finding 2] a worker that acknowledges a cancellation is recorded as acknowledging, and its termination report is kept (no 500)", async () => {
    const w = await newWorker("r1-ack"); await w.register(); const id = await queue(); const job = (await claim(w)).job;
    await owner.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp() WHERE id=$1", [id]);
    const r = await w.post("cancel-ack", { identity: w.identity, request_id: id, attempt: job.attempt, termination: "exited_after_request" });
    expect(r.statusCode, r.body).toBe(200);
    expect((await row(id)).cancel_acked_at).not.toBeNull(); expect((await row(id)).termination_report).toBe("exited_after_request");
    expect(await events(id)).toContain("cancel_acknowledged");
    expect(await stopReport(app, A, id)).toMatchObject({ request_status: "cancelled", cancellation_acknowledged_by_worker: true, process_termination: { state: "reported_by_worker", independently_confirmed: false } });
  });

  it("[finding 5] automatic fencing of an earlier attempt, or of synthetic work at all, is never reported as independent confirmation for a later attempt's process", async () => {
    const w1 = await newWorker("r1-ev1"); await w1.register(); const id = await queue(); await claim(w1);
    await owner.query("UPDATE inference_requests SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id=$1", [id]); await recoverLost(app, A);   // attempt 1 lost: fenced and requeued
    expect((await owner.query("SELECT count(*)::int n FROM termination_evidence WHERE request_id=$1 AND kind='synthetic_fenced'", [id])).rows[0].n).toBe(1);
    const w2 = await newWorker("r1-ev2"); await w2.register(); const job2 = (await claim(w2)).job; expect(job2.attempt).toBe(2);
    await owner.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp() WHERE id=$1", [id]);
    await w2.post("cancel-ack", { identity: w2.identity, request_id: id, attempt: 2, termination: "could_not_stop" });
    const sr = await stopReport(app, A, id);
    expect(sr).toMatchObject({ process_termination: { report: "could_not_stop", independently_confirmed: false } });
  });

  it("[finding 9] a worker lost without saying goodbye is recovered by the background jobs alone, and a replacement finishes the work exactly once", async () => {
    const w1 = await newWorker("r1-lost"); await w1.register(); const id = await queue(); await claim(w1);                    // w1 simply vanishes
    await owner.query("UPDATE inference_requests SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id=$1", [id]);
    const { Housekeeping } = await import("../src/inference/housekeeping");
    const hk = new Housekeeping(app, store, { holder: "r1-test" }); await hk.prepare(); await owner.query("UPDATE housekeeping_jobs SET next_run_at = clock_timestamp() - interval '1 second'");
    await hk.runDue();
    expect(await status(id)).toBe("queued");                                                                                   // nobody called recoverLost by hand
    const w2 = await newWorker("r1-heir"); await w2.register(); const job = (await claim(w2)).job; expect(job.attempt).toBe(2);
    const d = await deliver(w2, job); expect((await d.register()).statusCode).toBe(200); expect((await d.settle()).statusCode).toBe(200);
    expect(await status(id)).toBe("succeeded"); expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE request_id=$1 AND event='succeeded'", [id])).rows[0].n).toBe(1);
  });
});

describe("CM-009A review round 1: results and uploads", () => {
  it("[finding 10] a success that is waiting on a stop that commits first is refused, with no success receipt", async () => {
    const w = await newWorker("r1-race"); await w.register(); const id = await queue(); const job = (await claim(w)).job;
    const d = await deliver(w, job); expect((await d.register()).statusCode).toBe(200);
    const blocker = await owner.connect();
    try {
      await blocker.query("BEGIN"); await blocker.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      await blocker.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp() WHERE id=$1", [id]);                       // the stop is under way, not yet committed
      const settling = d.settle();                                                                                                           // reads the old state and then has to wait
      await new Promise((r) => setTimeout(r, 400));
      await blocker.query("COMMIT");
      const r = await settling; expect(r.statusCode, r.body).toBeGreaterThanOrEqual(409);
    } finally { blocker.release(); }
    expect(await status(id)).not.toBe("succeeded"); expect(await events(id)).not.toContain("succeeded");
  });

  it("[finding 8] a cancellation that happens while the server is still checking an artifact stops it being accepted", async () => {
    let release!: () => void; const gate = new Promise<void>((r) => { release = r; }); let entered!: () => void; const inside = new Promise<void>((r) => { entered = r; });
    const slow: Storage = new Proxy(store, { get(t, p, r) { if (p === "verifyAndPromote") return async (...a: Parameters<Storage["verifyAndPromote"]>) => { entered(); await gate; return t.verifyAndPromote(...a); }; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } });
    const slowSrv = await buildServer({ pool: app, allowTestSessions: true, storage: slow, workerApi: true, workerKeys: keys, housekeeping: false });
    try {
      const w = await newWorker("r1-reg", A, { server: slowSrv }); await w.register(); const id = await queue(); const job = (await claim(w)).job;
      const out = await runSynthetic({ requestId: job.request_id, requestHash: job.request_hash, kind: job.kind as never, payload: job.payload, scenario: "ok" }, async () => undefined, async () => undefined);
      const bytes = Buffer.from(await readFile(out.path)); const up = (await w.post("uploads", { identity: w.identity, request_id: id, attempt: job.attempt, mime: out.mime, bytes: bytes.length })).json(); await store.putBytes(up.key, bytes);
      const registering = w.post("artifacts", { identity: w.identity, request_id: id, attempt: job.attempt, upload_id: up.upload_id, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: bytes.length });
      await inside;                                                                                                                    // the server is part-way through checking the bytes
      await owner.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp() WHERE id=$1", [id]);                   // and now the work is cancelled
      release(); const r = await registering;
      expect(r.statusCode, r.body).toBe(409); expect(r.json().code).toBe("CANCEL_REQUESTED");
      expect(await state(up.upload_id)).not.toBe("accepted"); expect(await events(id)).not.toContain("artifact_accepted");
    } finally { release(); await slowSrv.close(); }
  });

  const expireAddresses = async (ids: string[]) => { await new Promise((r) => setTimeout(r, 80)); await owner.query("ALTER TABLE worker_uploads DISABLE TRIGGER worker_uploads_guard"); await owner.query("UPDATE worker_uploads SET expires_at = clock_timestamp() - interval '10 milliseconds' WHERE id = ANY($1::uuid[])", [ids]); await owner.query("ALTER TABLE worker_uploads ENABLE TRIGGER worker_uploads_guard"); };   // review round 5: cleanup is final only after the signed address has expired
  it("[finding 3] an object whose removal failed is removed by a later sweep, and the sweep does not claim it finished until it has", async () => {
    const w = await newWorker("r1-sweep"); await w.register(); const id = await queue(); const job = (await claim(w)).job;
    const up = (await w.post("uploads", { identity: w.identity, request_id: id, attempt: job.attempt, mime: "video/mp4", bytes: 100 })).json(); await store.putBytes(up.key, Buffer.alloc(100, 1));
    await cancel(app, A, id);                                                                                                      // work that is no longer running: its open upload is due to be swept
    let fail = 1; const flaky: Storage = new Proxy(store, { get(t, p, r) { if (p === "remove") return async (k: string) => { if (k === up.key && fail-- > 0) throw new Error("storage went away"); return t.remove(k); }; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } });   // fails once, for THIS object only
    await sweepUploads(app, flaky, A);
    expect(await store.head(up.key)).not.toBeNull();                                                                               // removal failed: the object is still there
    expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE request_id=$1 AND event='upload_abandoned'", [id])).rows[0].n).toBe(0);   // and nothing says it was cleaned up
    await sweepUploads(app, flaky, A);
    expect(await store.head(up.key)).toBeNull();                                                                                   // the next sweep retried and finished
    expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE request_id=$1 AND event='upload_abandoned'", [id])).rows[0].n).toBe(1);
    await expireAddresses([up.upload_id]);
    await sweepUploads(app, flaky, A);                                                                                             // one last removal, after the signed address stopped working
    await sweepUploads(app, flaky, A); expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE request_id=$1 AND event='upload_abandoned'", [id])).rows[0].n).toBe(2);   // and then it is not repeated
  });
});

describe("CM-009A review round 1 [finding 4]: a company stuck behind a lock gives its connection back and cannot resume", () => {
  it("the blocked statement is cancelled at the company limit, nothing is left waiting, the stuck work never happens later, and the next company still runs", async () => {
    const w = await newWorker("r1-hk"); await w.register(); const id = await queue(); const job = (await claim(w)).job;
    const up = (await w.post("uploads", { identity: w.identity, request_id: id, attempt: job.attempt, mime: "video/mp4", bytes: 100 })).json(); await store.putBytes(up.key, Buffer.alloc(100, 1));
    await cancel(app, A, id);                                                                                                         // its open upload is now due to be swept
    const { Housekeeping } = await import("../src/inference/housekeeping");
    const hk = new Housekeeping(app, store, { holder: "r1-lock", perCompanyMs: 700 }); await hk.prepare(); await owner.query("UPDATE housekeeping_jobs SET next_run_at = clock_timestamp() - interval '1 second'");
    const lock = await owner.connect(); await lock.query("BEGIN"); await lock.query("SELECT 1 FROM worker_uploads WHERE id=$1 FOR UPDATE", [up.upload_id]);     // someone else holds the very row the sweep must change
    try {
      const t0 = Date.now(); const out = await hk.runJob("sweep_uploads"); const took = Date.now() - t0;
      expect(out.outcome).toBe("failed"); expect(took).toBeLessThan(5000);
      const run = (await owner.query("SELECT companies_visited, companies_failed FROM housekeeping_runs WHERE job='sweep_uploads' ORDER BY started_at DESC LIMIT 1")).rows[0];
      expect(run.companies_visited).toBeGreaterThanOrEqual(2); expect(run.companies_failed).toBe(1);                                  // the stuck company failed; the other was still visited
      await new Promise((r) => setTimeout(r, 300));
      expect((await owner.query("SELECT count(*)::int n FROM pg_stat_activity WHERE usename='cinemind_app' AND wait_event_type='Lock'")).rows[0].n).toBe(0);   // no statement is still waiting
      expect(app.waitingCount).toBe(0); expect(app.totalCount - app.idleCount).toBe(0);                                              // every connection went back to the pool
    } finally { await lock.query("ROLLBACK"); lock.release(); }
    await new Promise((r) => setTimeout(r, 500));
    expect(await state(up.upload_id)).toBe("issued");                                                                                 // the abandoned attempt did not run once the lock was gone
  });

  it("work that only gets going after its company's time has run out never touches the database", async () => {
    const w = await newWorker("r1-late"); await w.register(); const id = await queue(); const job = (await claim(w)).job;
    const up = (await w.post("uploads", { identity: w.identity, request_id: id, attempt: job.attempt, mime: "video/mp4", bytes: 100 })).json(); await store.putBytes(up.key, Buffer.alloc(100, 1));
    await cancel(app, A, id);                                                                                                         // due to be swept, if the sweep were allowed to run
    const { Housekeeping } = await import("../src/inference/housekeeping");
    const hk = new Housekeeping(app, store, { holder: "r1-late", perCompanyMs: 300, beforeCompany: () => new Promise((r) => setTimeout(r, 900)) });   // each company is held up past its limit before it starts
    await hk.prepare(); await owner.query("UPDATE housekeeping_jobs SET next_run_at = clock_timestamp() - interval '1 second'");
    const out = await hk.runJob("sweep_uploads"); expect(out.outcome).toBe("failed");
    await new Promise((r) => setTimeout(r, 1200));                                                                                    // long enough for the late work to try
    expect(await state(up.upload_id)).toBe("issued"); expect(await store.head(up.key)).not.toBeNull();                               // it was refused its connection: nothing was swept, nothing removed
    expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE request_id=$1 AND event='upload_abandoned'", [id])).rows[0].n).toBe(0);
  });
});

