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
import { recoverLost, escalateCancellations, claimNext, WorkerOutOfService, GrantNoLongerValid } from "../src/inference/gateway";
import type { Storage } from "../src/storage";
import { issueWorkerToken, keysFrom, revokeWorkerToken, verifyWorkerCall, recordAttestation, WorkerAuthRefused, type Scope } from "../src/inference/worker-auth";
import * as jobs from "../src/inference/worker-jobs";
import { runSynthetic } from "../src/inference/synthetic-provider";
import { assetVersion } from "./helpers-cast";
import { insertRights } from "../src/rights";
import { withTenant } from "../../../packages/db/src/withTenant";

// CM-009 (CM-R37, CM-R38, CM-R42): the worker talks to the API over HTTP and nothing else. These tests drive the real routes and the real database;
// the only simulated part is the model (the synthetic provider makes a labelled test pattern). Nothing here proves anything about a hosted network.
const root = mkdtempSync(join(tmpdir(), "cm-conc-")); const store = new FsStorage(root);
const putRaw = async (key: string, b: Buffer) => { const f = join(root, key); await mkdir(dirname(f), { recursive: true }); await writeFile(f, b); };
const USER = "00000000-0000-0000-0000-0000000000a1";
let REVIEWER: Awaited<ReturnType<typeof reviewers>>["reviewer"];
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
  const { reviewer } = await reviewers(owner); REVIEWER = reviewer;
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

// CM-010-B: concurrency between a claim that waits on the fleet lock and a change to who may claim. A held transaction on the fleet lock is the barrier; whether a
// statement is waiting is read from the server (pg_stat_activity), never assumed from a sleep.
const lockWaiters = async () => Number((await owner.query("SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid <> pg_backend_pid()")).rows[0].n);
const untilWaiters = async (n: number) => { for (let i = 0; i < 400; i++) { if ((await lockWaiters()) >= n) return; await new Promise((r) => setTimeout(r, 25)); } throw new Error(`expected ${n} statements waiting on a lock, saw ${await lockWaiters()}`); };
async function holdFleetLock() {
  const c = await owner.connect(); await c.query("BEGIN"); await c.query("SELECT pg_advisory_xact_lock(hashtext('cinemind:fleet'))");
  return { release: async () => { await c.query("COMMIT"); c.release(); } };
}
const counts = async (id: string) => ({ row: await row(id), started: (await events(id)).filter((e) => e === "started").length, reserved: Number((await owner.query("SELECT count(*)::int n FROM gpu_reservations WHERE request_id=$1", [id]).catch(() => ({ rows: [{ n: -1 }] }))).rows[0].n) });

describe("CM-010-B: a claim waiting on the fleet lock", () => {
  it("while the claim waits, a quarantine of the worker waits behind the claim's lock on the worker; once released the claim finishes FIRST and the quarantine lands after, and the next claim is refused", async () => {
    const w = await newWorker("conc-quarantine"); await w.register(); const id = await queue();
    const hold = await holdFleetLock();
    const claiming = claimNext(app, A, { workerId: w.identity, grantId: w.t.id });
    await untilWaiters(1);                                                              // the claim is inside dispatch, past its worker checks, waiting for capacity
    const quarantining = owner.query("UPDATE worker_heartbeats SET quarantined_at = clock_timestamp() WHERE worker_id=$1", [w.identity]);
    await untilWaiters(2);                                                              // the quarantine cannot overtake the claim: it waits for the claim's lock on the worker
    expect((await owner.query("SELECT quarantined_at FROM worker_heartbeats WHERE worker_id=$1", [w.identity])).rows[0].quarantined_at).toBeNull();
    await hold.release();
    const got = await claiming; await quarantining;
    expect(got && "id" in got && got.id).toBe(id);                                      // a defined order: dispatched, then quarantined
    const c = await counts(id); expect(c.row.status).toBe("running"); expect(c.row.lease_owner).toBe(w.identity); expect(c.started).toBe(1);
    await expect(claimNext(app, A, { workerId: w.identity, grantId: w.t.id })).rejects.toBeInstanceOf(WorkerOutOfService);   // and from here on nothing more
  });

  it("a credential that expires while the claim waits does not authorize the dispatch: nothing is reserved, started, counted or recorded", async () => {
    const w = await newWorker("conc-expiry"); await w.register(); const id = await queue();
    await owner.query("ALTER TABLE worker_token_grants DISABLE TRIGGER USER");
    await owner.query("UPDATE worker_token_grants SET expires_at = clock_timestamp() + interval '4 seconds' WHERE id=$1", [w.t.id]);
    await owner.query("ALTER TABLE worker_token_grants ENABLE TRIGGER USER");
    const hold = await holdFleetLock();
    const claiming = claimNext(app, A, { workerId: w.identity, grantId: w.t.id }).then((r) => ({ r }), (e) => ({ e }));
    await untilWaiters(1);
    for (let i = 0; i < 400; i++) { if ((await owner.query("SELECT expires_at < clock_timestamp() AS gone FROM worker_token_grants WHERE id=$1", [w.t.id])).rows[0].gone) break; await new Promise((r) => setTimeout(r, 25)); }
    await hold.release();
    const out = await claiming;
    expect("e" in out && out.e).toBeInstanceOf(GrantNoLongerValid);                      // before the fix: the job was handed over under an expired credential
    const c = await counts(id); expect(c.row.status).toBe("queued"); expect(c.row.attempts).toBe(0); expect(c.row.lease_owner).toBeNull(); expect(c.started).toBe(0); expect(c.reserved).toBe(0);
  });

  it("a credential revoked while the claim waits is refused or ordered the same way: the revocation waits for the claim, and every later call is refused", async () => {
    const w = await newWorker("conc-revoke"); await w.register(); const id = await queue();
    const hold = await holdFleetLock();
    const claiming = claimNext(app, A, { workerId: w.identity, grantId: w.t.id });
    await untilWaiters(1);
    const revoking = revokeWorkerToken(app, A, w.t.id);
    await untilWaiters(2);
    await hold.release();
    const got = await claiming; await revoking;
    expect(got && "id" in got && got.id).toBe(id);                                      // dispatched before the revocation took effect, as for the quarantine
    await expect(claimNext(app, A, { workerId: w.identity, grantId: w.t.id })).rejects.toBeInstanceOf(GrantNoLongerValid);
    expect((await w.post("claim", { identity: w.identity })).statusCode).toBe(401);
  });
});

// CM-010-R7: an ambiguous outcome. The database commits, and the answer never reaches the caller (the connection drops, or the process dies, between COMMIT and
// the reply). The caller cannot know, so it retries. The retry must find the committed state and change nothing a second time. This pool commits for real and
// then throws on the commit's reply, which is exactly that situation, and does it once per call so the retry itself goes through.
function losesCommitAnswer(real: pg.Pool, times = 1): pg.Pool {
  let left = times;
  return new Proxy(real, { get(t, k) {
    if (k !== "connect") return (t as never)[k];
    return async () => {
      const c = await real.connect(); const q = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
      (c as unknown as { query: unknown }).query = async (...a: unknown[]) => {
        const r = await q(...a);
        if (typeof a[0] === "string" && a[0] === "COMMIT" && left > 0) { left--; throw new Error("connection lost after commit (simulated)"); }
        return r;
      };
      return c;
    };
  } });
}

describe("CM-010-R7: the commit's answer is lost, and the caller retries", () => {
  it("a submit is accepted once: the retry under the same key is the same request, one row, one cost", async () => {
    const key = `lost-ack-${Date.now()}`;
    await expect(submit(losesCommitAnswer(app), base({ idempotencyKey: key }))).rejects.toThrow(/lost after commit/);
    const again = await submit(app, base({ idempotencyKey: key }));
    expect(again.replayed).toBe(true);
    const n = (await owner.query("SELECT count(*)::int n FROM inference_requests WHERE idempotency_key=$1", [key])).rows[0].n;
    expect(n).toBe(1);
    expect((await events(again.id)).filter((e) => e === "accepted")).toHaveLength(1);
  });

  it("a claim whose answer was lost leaves the job owned exactly once: the retry gets nothing, and a second worker cannot take it", async () => {
    const w = await newWorker("lost-claim"); await w.register(); const other = await newWorker("lost-claim-2"); await other.register();
    const id = await queue();
    await expect(claimNext(losesCommitAnswer(app), A, { workerId: w.identity, grantId: w.t.id })).rejects.toThrow(/lost after commit/);
    const r = await row(id); expect(r.status).toBe("running"); expect(r.lease_owner).toBe(w.identity); expect(Number(r.attempts)).toBe(1);
    expect(await claimNext(app, A, { workerId: w.identity, grantId: w.t.id })).toBeNull();           // the retry is not given it again
    expect(await claimNext(app, A, { workerId: other.identity, grantId: other.t.id })).toBeNull();   // nor is anyone else
    expect((await events(id)).filter((e) => e === "started")).toHaveLength(1);
    const held = (await owner.query("SELECT count(*)::int n FROM gpu_reservations WHERE request_id=$1", [id]).catch(() => ({ rows: [{ n: 1 }] }))).rows[0].n;
    expect(held).toBe(1);                                                                              // capacity reserved once, not twice
  });

  it("a settlement whose answer was lost is applied once: the retry is refused as already done and records nothing more", async () => {
    const w = await newWorker("lost-settle"); await w.register(); const id = await queue();
    const got = await claimNext(app, A, { workerId: w.identity, grantId: w.t.id }); expect(got && "id" in got && got.id).toBe(id);
    const taken = { id, attempt: Number((await row(id)).attempts) };
    await expect(import("../src/inference/gateway").then((g) => g.settleClaim(losesCommitAnswer(app), A, w.identity, taken, "failed", { code: "PROVIDER_ERROR", message: "x" }))).rejects.toThrow(/lost after commit/);
    expect((await row(id)).status).toBe("failed");
    const g = await import("../src/inference/gateway");
    expect(await g.settleClaim(app, A, w.identity, taken, "failed", { code: "PROVIDER_ERROR", message: "x" })).toBe(false);
    expect((await events(id)).filter((e) => e === "failed")).toHaveLength(1);
  });
});

describe("CM-010-B: a claim waiting on the fleet lock, against a cancellation and a company stop", () => {
  it("cancel arriving while the claim waits: the cancel queues behind the claim's row lock; afterwards the job is cancelled once, capacity is released and the cost stays open", async () => {
    const w = await newWorker("conc-cancel"); await w.register(); const id = await queue();
    const hold = await holdFleetLock();
    const claiming = claimNext(app, A, { workerId: w.identity, grantId: w.t.id });
    await untilWaiters(1);
    const cancelling = cancel(app, A, id);
    await untilWaiters(2);
    await hold.release();
    const got = await claiming; const out = await cancelling;
    expect(got && "id" in got && got.id).toBe(id); expect(out).toBe("cancelled");
    const r = await row(id); expect(r.status).toBe("cancelled"); expect(r.lease_owner).toBeNull(); expect(r.exposure_open).toBe(true);   // it had started, so it may have cost something
    const ev = await events(id); expect(ev.filter((e) => e === "started")).toHaveLength(1); expect(ev.filter((e) => e === "cancelled")).toHaveLength(1);
    expect((await owner.query("SELECT count(*)::int n FROM gpu_reservations WHERE request_id=$1 AND released_at IS NULL", [id]).catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n).toBe(0);
  });

  it("cancel that lands first: the claim finds nothing to take, and nothing is reserved or started", async () => {
    const w = await newWorker("conc-cancel-first"); await w.register(); const id = await queue();
    await cancel(app, A, id);
    expect(await claimNext(app, A, { workerId: w.identity, grantId: w.t.id })).toBeNull();
    const r = await row(id); expect(r.status).toBe("cancelled"); expect(r.exposure_open).toBe(false);                      // never started: no cost to settle
    expect((await events(id)).filter((e) => e === "started")).toHaveLength(0);
  });

  it("a company stop arriving while the claim waits: the claim finishes first, the stop then marks that job to stop, and the worker's next claim is refused", async () => {
    const w = await newWorker("conc-halt"); await w.register(); const id = await queue();
    const hold = await holdFleetLock();
    const claiming = claimNext(app, A, { workerId: w.identity, grantId: w.t.id });
    await untilWaiters(1);
    const halting = suspendInference(app, A, USER, "concurrency test");
    await untilWaiters(2);
    await hold.release();
    const got = await claiming; const h = await halting;
    expect(got && "id" in got && got.id).toBe(id);
    expect(h.cancelRequested).toBe(1);                                                                                       // the stop found the job the claim had just dispatched
    expect((await row(id)).cancel_requested_at).not.toBeNull();
    await expect(claimNext(app, A, { workerId: w.identity, grantId: w.t.id })).rejects.toBeInstanceOf(GrantNoLongerValid);
    await resumeInference(app, A, USER);
  });
});

// A pool that really commits, then throws on the commit's reply, but only for a transaction that ran a statement matching `when`. The ordinary requests around it (the
// token check, the lookups) go through untouched, so the lost answer lands on the write being tested.
function losesCommitAfter(real: pg.Pool, when: RegExp, times = 1): pg.Pool {
  let left = times;
  return new Proxy(real, { get(t, k) {
    if (k !== "connect") return (t as never)[k];
    return async () => {
      const c = await real.connect(); const q = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>; let hit = false;
      (c as unknown as { query: unknown }).query = async (...a: unknown[]) => {
        const text = typeof a[0] === "string" ? a[0] : "";
        if (text === "BEGIN") hit = false;
        if (when.test(text)) hit = true;
        const r = await q(...a);
        if (text === "COMMIT" && hit && left > 0) { left--; throw new Error("connection lost after commit (simulated)"); }
        return r;
      };
      return c;
    };
  } }) as pg.Pool;
}

describe("CM-010-R7: more lost answers (heartbeat, lease renewal, artifact registration, money reconciliation)", () => {
  it("a heartbeat whose answer was lost is harmless: the pulse is recorded and the retry is simply another pulse", async () => {
    const w = await newWorker("lost-hb"); await w.register();
    const before = (await owner.query("SELECT last_seen_at FROM worker_heartbeats WHERE worker_id=$1", [w.identity])).rows[0].last_seen_at as Date;
    const g = await import("../src/inference/gateway");
    await expect(g.heartbeat(losesCommitAfter(app, /UPDATE worker_heartbeats/), A, w.identity, 4242)).rejects.toThrow(/lost after commit/);
    const mid = (await owner.query("SELECT last_seen_at, pid FROM worker_heartbeats WHERE worker_id=$1", [w.identity])).rows[0];
    expect(new Date(mid.last_seen_at).getTime()).toBeGreaterThan(new Date(before).getTime()); expect(mid.pid).toBe(4242);
    expect(await g.heartbeat(app, A, w.identity, 4242)).toBe(true);
    expect((await owner.query("SELECT count(*)::int n FROM worker_heartbeats WHERE worker_id=$1", [w.identity])).rows[0].n).toBe(1);
  });

  it("a lease renewal whose answer was lost leaves the request running under the same attempt, and the retry renews it again without a second claim", async () => {
    const w = await newWorker("lost-renew"); await w.register(); const id = await queue(); await claim(w);
    const taken = { id, attempt: Number((await row(id)).attempts) };
    const g = await import("../src/inference/gateway");
    await expect(g.renewLease(losesCommitAfter(app, /UPDATE inference_requests SET progress/), A, w.identity, taken, 60, 40)).rejects.toThrow(/lost after commit/);
    const r1 = await row(id); expect(r1.status).toBe("running"); expect(Number(r1.attempts)).toBe(taken.attempt); expect(r1.progress).toBe(40);
    await expect(g.renewLease(app, A, w.identity, taken, 60, 40)).resolves.toEqual({ cancelRequested: false });
    const r2 = await row(id); expect(Number(r2.attempts)).toBe(taken.attempt); expect(new Date(r2.lease_expires_at).getTime()).toBeGreaterThanOrEqual(new Date(r1.lease_expires_at).getTime());
    expect((await events(id)).filter((e) => e === "started")).toHaveLength(1);
  });

  it("an artifact registration whose answer was lost is accepted once: the worker's retry gets the same answer and nothing is recorded twice", async () => {
    const lossy = await buildServer({ pool: losesCommitAfter(app, /UPDATE worker_uploads SET state='accepted'/), allowTestSessions: true, storage: store, workerApi: true, workerKeys: keys, housekeeping: false });
    try {
      const w = await newWorker("lost-artifact", A, { server: lossy }); await w.register(); const id = await queue();
      const job = (await claim(w)).job; expect(job.request_id).toBe(id);
      const d = await deliver(w, job);
      const first = await d.register();
      expect(first.statusCode, "the caller was not told").toBeGreaterThanOrEqual(500);
      expect((await owner.query("SELECT state FROM worker_uploads WHERE id=$1", [d.up.upload_id])).rows[0].state).toBe("accepted");          // but the database has it
      const retry = await d.register();
      expect(retry.statusCode, JSON.stringify(retry.json())).toBe(200); expect(retry.json().replayed).toBe(true); expect(retry.json().sha256).toBe(d.sha);
      expect((await events(id)).filter((e) => e === "artifact_accepted")).toHaveLength(1);
      // and the job can still be settled once, with that artifact
      const done = await d.settle();
      expect(done.statusCode, JSON.stringify(done.json())).toBe(200);
      expect((await row(id)).status).toBe("succeeded");
    } finally { await lossy.close(); }
  });

  it("a money reconciliation whose answer was lost is counted once: the same report again changes nothing, a different figure is refused", async () => {
    const { id } = await quarantined("lost-reconcile");
    expect((await row(id)).exposure_open).toBe(true);
    await expect(reconcileExposure(losesCommitAfter(app, /reconcile_exposure/), A, id, { source: "operator-test", amountMicros: 7 })).rejects.toThrow(/lost after commit/);
    expect((await row(id)).exposure_open).toBe(false);                                                    // it is on record
    const money = async () => ({ reports: (await owner.query("SELECT count(*)::int n FROM inference_billing_reports WHERE request_id=$1", [id])).rows[0].n as number, settled: String((await row(id)).settled_micros) });
    expect(await money()).toEqual({ reports: 1, settled: "7" });                                           // counted once, at the figure reported
    await expect(reconcileExposure(app, A, id, { source: "operator-test", amountMicros: 7 })).resolves.toBeDefined();
    expect(await money()).toEqual({ reports: 1, settled: "7" });                                           // the same report again changes no money and adds no report
    await expect(reconcileExposure(app, A, id, { source: "operator-test", amountMicros: 9 })).rejects.toMatchObject({ code: "BILLING_CONFLICT" });
    expect(await money()).toEqual({ reports: 1, settled: "7" });
  });
});

// CM-010 stale-worker matrix. A worker that was replaced (its lease ran out and the job went to someone else, or it restarted under the same name) must not be able to do ANYTHING with the
// job afterwards: not renew, not ask for an upload, not register an artifact it had already been authorized to upload, not settle as a success or a failure. The new holder finishes the job
// once, and the GPU and the money follow the new holder only.
describe("CM-010 stale worker delivery after the job was reassigned", () => {
  const expireLease = (id: string) => owner.query("UPDATE inference_requests SET lease_expires_at = now() - interval '1 minute' WHERE id=$1", [id]);
  const stale = async (w: W, job: { request_id: string; attempt: number }, d: Awaited<ReturnType<typeof deliver>>) => ({
    renew: await w.post("renew", { identity: w.identity, request_id: job.request_id, attempt: job.attempt, progress: 50 }),
    newUpload: await w.post("uploads", { identity: w.identity, request_id: job.request_id, attempt: job.attempt, mime: d.mime, bytes: d.bytes.length }),
    register: await d.register(),
    settle: await d.settle(),
    fail: await w.post("fail", { identity: w.identity, request_id: job.request_id, attempt: job.attempt, code: "PROVIDER_ERROR", message: "late" }),
  });
  // holds_gpu() only answers inside a company's own session, so the check reads the reservations directly.
  const held = async (id: string) => (await owner.query("SELECT count(*)::int n FROM gpu_reservations WHERE request_id=$1 AND state='held'", [id])).rows[0].n === 1;

  it("another machine took over: every late call by the first is refused, the second finishes once, and the GPU and the money follow the second", async () => {
    const w1 = await newWorker("stale-1"); await w1.register(); const w2 = await newWorker("stale-2"); await w2.register();
    const id = await queue(); const job1 = (await claim(w1)).job; expect(job1.attempt).toBe(1);
    const d1 = await deliver(w1, job1);                                                  // it even has bytes uploaded and an upload id issued
    await expireLease(id); expect(await recoverLost(app, A)).toBe(1);
    expect((await row(id)).status).toBe("queued"); expect(await held(id)).toBe(false);
    const job2 = (await claim(w2)).job; expect(job2.attempt).toBe(2); expect(await held(id), "the new holder has the GPU").toBe(true);
    const late = await stale(w1, job1, d1);
    for (const [what, r] of Object.entries(late)) { expect(r.statusCode, `${what}: ${JSON.stringify(r.json())}`).toBeGreaterThanOrEqual(400); expect(r.statusCode, what).toBeLessThan(500); }
    const mid = await row(id); expect(mid.status).toBe("running"); expect(mid.lease_owner).toBe(w2.identity); expect(Number(mid.attempts)).toBe(2); expect(await held(id), "still held after the late calls").toBe(true);
    expect((await owner.query("SELECT count(*)::int n FROM worker_uploads WHERE request_id=$1 AND state='accepted'", [id])).rows[0].n).toBe(0);      // nothing the stale worker did was accepted
    const d2 = await deliver(w2, job2); expect((await d2.register()).statusCode).toBe(200); expect((await d2.settle()).statusCode).toBe(200);
    const end = await row(id); expect(end.status).toBe("succeeded"); expect(Number(end.attempts)).toBe(2);
    const ev = await events(id);
    expect(ev.filter((e) => e === "succeeded")).toHaveLength(1); expect(ev.filter((e) => e === "artifact_accepted")).toHaveLength(1);
    expect(await held(id), "released after the new holder finished").toBe(false);
    // the stale worker, after all of that, is still refused
    expect((await stale(w1, job1, d1)).settle.statusCode).toBeGreaterThanOrEqual(400);
    expect((await row(id)).status).toBe("succeeded");
  });

  it("a worker that restarted under the same name while it held a job: the old incarnation is refused everywhere, the new one finishes the job", async () => {
    const w = await newWorker("stale-restart"); await w.register(); const old = w.identity;
    const id = await queue(); const job1 = (await claim(w)).job; const d1 = await deliver(w, job1);
    await w.register(); const fresh = w.identity; expect(fresh).not.toBe(old);                                          // the restart
    const oldW = { ...w, identity: old };
    const late = await stale(oldW as W, job1, d1);
    for (const [what, r] of Object.entries(late)) expect(r.statusCode, `${what}: ${JSON.stringify(r.json())}`).toBeGreaterThanOrEqual(400);
    expect((await w.post("heartbeat", { identity: old })).json()).toEqual({ alive: false });
    await expireLease(id); expect(await recoverLost(app, A)).toBe(1);
    w.identity = fresh; const job2 = (await claim(w)).job; expect(job2.attempt).toBe(2);
    const d2 = await deliver(w, job2); expect((await d2.register()).statusCode).toBe(200); expect((await d2.settle()).statusCode).toBe(200);
    expect((await row(id)).status).toBe("succeeded"); expect((await events(id)).filter((e) => e === "succeeded")).toHaveLength(1);
    expect((await stale(oldW as W, job1, d1)).register.statusCode).toBeGreaterThanOrEqual(400);                           // and still refused after the job is done
  });

  it("several recoverers at the same moment requeue a lost job once: one requeue, one piece of evidence, one attempt on the next claim", async () => {
    const w1 = await newWorker("stale-race-1"); await w1.register(); const id = await queue(); await claim(w1);
    await expireLease(id);
    const counts = await Promise.all([recoverLost(app, A), recoverLost(app, A), recoverLost(app, A), recoverLost(app, A)]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(1);
    expect((await events(id)).filter((e) => e === "requeued")).toHaveLength(1);
    expect((await owner.query("SELECT count(*)::int n FROM termination_evidence WHERE request_id=$1", [id])).rows[0].n).toBe(1);
    expect((await row(id)).status).toBe("queued"); expect(await held(id)).toBe(false);
    const w2 = await newWorker("stale-race-2"); await w2.register();
    const [a, b] = await Promise.all([claim(w2), (async () => { const w3 = await newWorker("stale-race-3"); await w3.register(); return claim(w3); })()]);
    expect([a.job, b.job].filter(Boolean)).toHaveLength(1);                                                   // two machines asked, one got it
    expect(Number((await row(id)).attempts)).toBe(2);
  });
});

// A database interruption in the MIDDLE of a write, before it commits: the connection is cut by the server just as the statement under test is about to run. Nothing may be left half
// done (no partial rows, no reservation without its request, no receipt without its change), and the retry must then succeed exactly once. This is the opposite case from the lost
// answers above, where the change is committed and the caller does not know.
function cutsConnectionAt(real: pg.Pool, when: RegExp, times = 1): pg.Pool {
  let left = times;
  return new Proxy(real, { get(t, k) {
    if (k !== "connect") return (t as never)[k];
    return async () => {
      const c = await real.connect(); const q = c.query.bind(c) as (...a: unknown[]) => Promise<{ rows: { pid: number }[] }>;
      const pid = (await q("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
      c.on("error", () => undefined);
      (c as unknown as { query: unknown }).query = async (...a: unknown[]) => {
        const text = typeof a[0] === "string" ? a[0] : "";
        if (when.test(text) && left > 0) { left--; await owner.query("SELECT pg_terminate_backend($1)", [pid]); await new Promise((r) => setTimeout(r, 50)); }
        return q(...a);
      };
      return c;
    };
  } }) as pg.Pool;
}

describe("CM-010-A: the database is cut in the middle of a write; nothing is left half done and the retry works once", () => {
  const rejectedInterrupted = (p: Promise<unknown>) => expect(p).rejects.toThrow(/terminat|Connection|closed|ECONNRESET|57P01/i);
  it("cost reservation: a request whose acceptance is cut leaves no row and no cost; the retry under the same key accepts it once", async () => {
    const key = `cut-submit-${Date.now()}`;
    await rejectedInterrupted(submit(cutsConnectionAt(app, /INSERT INTO inference_requests/), base({ idempotencyKey: key })));
    expect((await owner.query("SELECT count(*)::int n FROM inference_requests WHERE idempotency_key=$1", [key])).rows[0].n).toBe(0);
    const ok = await submit(app, base({ idempotencyKey: key })); expect(ok.replayed).toBe(false);
    expect((await owner.query("SELECT count(*)::int n FROM inference_requests WHERE idempotency_key=$1", [key])).rows[0].n).toBe(1);
    expect((await events(ok.id)).filter((e) => e === "accepted")).toHaveLength(1);
  });
  it("GPU reservation and claim: cut while the GPU is being reserved, the job stays queued with no reservation; the retry claims it once", async () => {
    const w = await newWorker("cut-claim"); await w.register(); const id = await queue();
    await rejectedInterrupted(claimNext(cutsConnectionAt(app, /reserve_gpu/), A, { workerId: w.identity, grantId: w.t.id }));
    const r = await row(id); expect(r.status).toBe("queued"); expect(r.lease_owner).toBeNull(); expect(Number(r.attempts)).toBe(0);
    expect((await owner.query("SELECT count(*)::int n FROM gpu_reservations WHERE request_id=$1 AND state='held'", [id])).rows[0].n).toBe(0);
    const got = await claimNext(app, A, { workerId: w.identity, grantId: w.t.id }); expect(got && "id" in got && got.id).toBe(id);
    expect((await row(id)).attempts).toBe(1); expect((await events(id)).filter((e) => e === "started")).toHaveLength(1);
  });
  it("heartbeat and lease renewal: cut, nothing changes; the next pulse works", async () => {
    const w = await newWorker("cut-hb"); await w.register(); const id = await queue(); await claim(w);
    const taken = { id, attempt: Number((await row(id)).attempts) }; const g = await import("../src/inference/gateway");
    const lease = (await row(id)).lease_expires_at as Date; const seen = (await owner.query("SELECT last_seen_at FROM worker_heartbeats WHERE worker_id=$1", [w.identity])).rows[0].last_seen_at as Date;
    await rejectedInterrupted(g.heartbeat(cutsConnectionAt(app, /UPDATE worker_heartbeats/), A, w.identity));
    expect((await owner.query("SELECT last_seen_at FROM worker_heartbeats WHERE worker_id=$1", [w.identity])).rows[0].last_seen_at).toEqual(seen);
    await rejectedInterrupted(g.renewLease(cutsConnectionAt(app, /UPDATE inference_requests SET progress/), A, w.identity, taken, 60, 30));
    const after = await row(id); expect(after.lease_expires_at).toEqual(lease); expect(after.progress).toBe(0);
    expect(await g.heartbeat(app, A, w.identity)).toBe(true);
    await expect(g.renewLease(app, A, w.identity, taken, 60, 30)).resolves.toEqual({ cancelRequested: false });
  });
  it("artifact registration: cut at the moment of acceptance, the upload is still open and nothing is accepted; the retry registers it once", async () => {
    const cut = await buildServer({ pool: cutsConnectionAt(app, /UPDATE worker_uploads SET state='accepted'/), allowTestSessions: true, storage: store, workerApi: true, workerKeys: keys, housekeeping: false });
    try {
      const w = await newWorker("cut-artifact", A, { server: cut }); await w.register(); const id = await queue(); const job = (await claim(w)).job;
      const d = await deliver(w, job);
      const first = await d.register(); expect(first.statusCode).toBeGreaterThanOrEqual(500);
      expect((await owner.query("SELECT state FROM worker_uploads WHERE id=$1", [d.up.upload_id])).rows[0].state).toBe("issued");
      expect((await events(id)).filter((e) => e === "artifact_accepted")).toHaveLength(0);
      const retry = await d.register(); expect(retry.statusCode, JSON.stringify(retry.json())).toBe(200);
      expect((await events(id)).filter((e) => e === "artifact_accepted")).toHaveLength(1);
      expect((await d.settle()).statusCode).toBe(200); expect((await row(id)).status).toBe("succeeded");
    } finally { await cut.close(); }
  });
  it("money reconciliation: cut while the billing report is written, the cost stays open and no report exists; the retry settles it once", async () => {
    const { id } = await quarantined("cut-reconcile");
    expect((await row(id)).exposure_open).toBe(true);
    await rejectedInterrupted(reconcileExposure(cutsConnectionAt(app, /reconcile_exposure/), A, id, { source: "operator-test", amountMicros: 5 }));
    expect((await row(id)).exposure_open, "still open").toBe(true);
    expect((await owner.query("SELECT count(*)::int n FROM inference_billing_reports WHERE request_id=$1", [id])).rows[0].n).toBe(0);
    await reconcileExposure(app, A, id, { source: "operator-test", amountMicros: 5 });
    expect((await row(id)).exposure_open).toBe(false);
    expect((await owner.query("SELECT count(*)::int n FROM inference_billing_reports WHERE request_id=$1", [id])).rows[0].n).toBe(1);
  });
  it("settlement: cut while a failure is being recorded, the request is still running under its holder; the retry settles it once", async () => {
    const w = await newWorker("cut-settle"); await w.register(); const id = await queue(); await claim(w);
    const taken = { id, attempt: Number((await row(id)).attempts) }; const g = await import("../src/inference/gateway");
    await rejectedInterrupted(g.settleClaim(cutsConnectionAt(app, /UPDATE inference_requests SET status/), A, w.identity, taken, "failed", { code: "PROVIDER_ERROR", message: "x" }));
    expect((await row(id)).status).toBe("running"); expect((await events(id)).filter((e) => e === "failed")).toHaveLength(0);
    expect(await g.settleClaim(app, A, w.identity, taken, "failed", { code: "PROVIDER_ERROR", message: "x" })).toBeTruthy();
    expect((await row(id)).status).toBe("failed"); expect((await events(id)).filter((e) => e === "failed")).toHaveLength(1);
  });
});

describe("CM-010 failed storage upload and controlled recovery", () => {
  // The object store is unavailable at the moment the artifact is promoted (a transient fault, not a bad file). The upload must stay open, nothing may be recorded as accepted or
  // rejected, and once the store is back the same worker retry succeeds. A permanently missing upload (the worker never sent the bytes) is refused and closed.
  it("the store is down while the artifact is promoted: 5xx, upload still open, nothing recorded; after recovery the retry is accepted", async () => {
    let down = 1;
    const flaky: Storage = Object.create(store, { verifyAndPromote: { value: async (...a: Parameters<Storage["verifyAndPromote"]>) => { if (down > 0) { down--; throw new Error("object store unavailable (simulated)"); } return store.verifyAndPromote(...a); } } });
    const sv = await buildServer({ pool: app, allowTestSessions: true, storage: flaky, workerApi: true, workerKeys: keys, housekeeping: false });
    try {
      const w = await newWorker("store-down", A, { server: sv }); await w.register(); const id = await queue(); const job = (await claim(w)).job; const d = await deliver(w, job);
      const first = await d.register(); expect(first.statusCode).toBeGreaterThanOrEqual(500);
      expect((await owner.query("SELECT state FROM worker_uploads WHERE id=$1", [d.up.upload_id])).rows[0].state).toBe("issued");
      expect((await events(id)).filter((e) => e === "artifact_accepted" || e === "artifact_rejected")).toHaveLength(0);
      const retry = await d.register(); expect(retry.statusCode, JSON.stringify(retry.json())).toBe(200);
      expect((await d.settle()).statusCode).toBe(200); expect((await row(id)).status).toBe("succeeded");
    } finally { await sv.close(); }
  });
  it("the worker never sent the bytes: the registration is refused and the upload is closed, so it cannot be registered later", async () => {
    const w = await newWorker("store-empty"); await w.register(); const id = await queue(); const job = (await claim(w)).job;
    const up = (await w.post("uploads", { identity: w.identity, request_id: job.request_id, attempt: job.attempt, mime: "video/mp4", bytes: 1000 })).json();
    const r = await w.post("artifacts", { identity: w.identity, request_id: id, attempt: job.attempt, upload_id: up.upload_id, sha256: "a".repeat(64), bytes: 1000 });
    expect(r.statusCode).toBeGreaterThanOrEqual(400); expect(r.statusCode).toBeLessThan(500);
    expect((await owner.query("SELECT state FROM worker_uploads WHERE id=$1", [up.upload_id])).rows[0].state).toBe("rejected");
    expect((await row(id)).status).toBe("running");                                                          // the job is still the worker's to fail or redo
  });
});

// CM-010-B, remaining orderings (R6 section 4). Where the order is forced, a held lock is the barrier and pg_stat_activity says who is waiting. Where a test can only run the two orders one
// after the other, it says so in its name: a sequence of two orders is weaker evidence than a forced interleaving and is labelled that way.
describe("CM-010-B: a claim that waits on the fleet lock, against a change of the model and of the budget", () => {
  const EVID = "Synthetic fixture for software tests only; no real license or benchmark exists.";
  const suspend = (id: string) => owner.query("SELECT advance_model($1,$2,'suspended',$3)", [REVIEWER.secret, id, EVID]);
  it("model suspended while a claim waits: the claim finishes first (it holds the model's row), the suspension lands after, and the next queued job on that model is refused at dispatch", async () => {
    const ck = await syntheticCheckpoint(owner, REVIEWER, `sh-susp-${++n}`, { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
    const one = (await submit(app, base({ checkpointId: ck.id, manifestSha256: ck.manifest }))).id, two = (await submit(app, base({ checkpointId: ck.id, manifestSha256: ck.manifest }))).id;
    const w = await newWorker("susp-w"); await w.register();
    const lock = await holdFleetLock();
    const first = claim(w); await untilWaiters(1);
    const suspension = suspend(ck.id); await untilWaiters(2);                      // the suspension is queued behind the claim's share lock on the model
    await lock.release();
    const got = await first; expect(got.job.request_id).toBe(one); await suspension;
    expect((await owner.query("SELECT lifecycle FROM model_checkpoints WHERE id=$1", [ck.id])).rows[0].lifecycle).toBe("suspended");
    expect((await row(one)).status).toBe("running");                                  // work already handed over is the recovery paths' to deal with, not silently lost
    const next = await claimNext(app, A, { workerId: w.identity, grantId: w.t.id });
    expect(next && "refused" in next && next.refused).toBe("MODEL_NOT_APPROVED");
    const r2 = await row(two); expect(r2.status).toBe("failed"); expect(r2.error_code).toBe("MODEL_NOT_APPROVED"); expect(Number(r2.attempts)).toBe(0);
    expect((await owner.query("SELECT count(*)::int n FROM gpu_reservations WHERE request_id=$1", [two])).rows[0].n).toBe(0);
    expect((await events(two)).filter((e) => e === "started")).toHaveLength(0);
  });

  it("two submissions racing for the last of the budget: exactly one is accepted, the other is refused BUDGET_EXHAUSTED, and committed money never passes the ceiling", async () => {
    const C = (await owner.query("INSERT INTO tenants(name) VALUES('C') RETURNING id")).rows[0].id as string;
    const PC = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'c') RETURNING id", [C])).rows[0].id as string;
    await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000)", [C]);
    const probe = await submit(app, base({ tenantId: C, projectId: PC })); await cancel(app, C, probe.id);
    await owner.query("UPDATE spend_ceilings SET ceiling_micros=$2 WHERE tenant_id=$1", [C, probe.estimateMicros]);               // room for exactly one request
    const results = await Promise.allSettled([1, 2, 3, 4].map((i) => submit(app, base({ tenantId: C, projectId: PC, idempotencyKey: `budget-race-${n}-${i}` }))));
    const won = results.filter((r) => r.status === "fulfilled"), lost = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
    expect(won).toHaveLength(1); for (const l of lost) expect((l.reason as { code?: string }).code, String(l.reason)).toBe("BUDGET_EXHAUSTED");
    const committed = (await owner.query("SELECT coalesce(sum(estimate_micros),0)::bigint n FROM inference_requests WHERE tenant_id=$1 AND status IN ('queued','running','succeeded')", [C])).rows[0].n;
    expect(Number(committed)).toBeLessThanOrEqual(probe.estimateMicros);
    // and a claim that is waiting does not free or double-count that money: the new submission is still refused while the winner is dispatched
    const winner = (won[0] as PromiseFulfilledResult<{ id: string }>).value.id;
    const lock = await holdFleetLock(); const dispatch = claimNext(app, C, { workerId: "budget-w" }); await untilWaiters(1);
    await expect(submit(app, base({ tenantId: C, projectId: PC, idempotencyKey: `budget-late-${n}` }))).rejects.toMatchObject({ code: "BUDGET_EXHAUSTED" });
    await lock.release(); const taken = await dispatch; expect(taken && "id" in taken && taken.id).toBe(winner);
    expect((await owner.query("SELECT status FROM inference_requests WHERE id=$1", [winner])).rows[0].status).toBe("running");
    await owner.query("UPDATE inference_requests SET lease_expires_at = now() - interval '1 minute' WHERE id=$1", [winner]); await cancel(app, C, winner).catch(() => undefined);
  });
});

describe("CM-010-B: a heartbeat against a quarantine, and a settlement against a lease that was reassigned", () => {
  const expireLease = (id: string) => owner.query("UPDATE inference_requests SET lease_expires_at = now() - interval '1 minute' WHERE id=$1", [id]);
  it("heartbeat and quarantine landing together, in whichever order: the worker ends up quarantined, a later heartbeat never lifts it, and its next claim is refused", async () => {
    const g = await import("../src/inference/gateway");
    const w = await newWorker("hb-q"); await w.register(); const id = await queue(); await claim(w);
    await owner.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp() - interval '10 minutes' WHERE id=$1", [id]);
    const rowLock = await owner.connect(); await rowLock.query("BEGIN"); await rowLock.query("SELECT 1 FROM worker_heartbeats WHERE worker_id=$1 FOR UPDATE", [w.identity]);
    const pulse = g.heartbeat(app, A, w.identity), stop = escalateCancellations(app, A, 5); await untilWaiters(2);
    await rowLock.query("COMMIT"); rowLock.release(); await Promise.all([pulse, stop]);
    expect(await quarantinedCount("hb-q"), "quarantined in either order").toBe(1);
    await g.heartbeat(app, A, w.identity).catch(() => undefined); await w.post("heartbeat", { identity: w.identity });
    expect(await quarantinedCount("hb-q"), "a heartbeat after the quarantine does not lift it").toBe(1);
    await expect(claimNext(app, A, { workerId: w.identity, grantId: w.t.id })).rejects.toBeInstanceOf(WorkerOutOfService);
    expect((await row(id)).status).toBe("cancelled");
  });

  it("settlement holding the row while recovery runs: recovery skips it, the late settlement is refused, the next recovery requeues, and only the new holder's result counts", async () => {
    const w1 = await newWorker("sr-1"); await w1.register(); const w2 = await newWorker("sr-2"); await w2.register();
    const id = await queue(); const job1 = (await claim(w1)).job; const d1 = await deliver(w1, job1); await d1.register();
    await expireLease(id);
    const rowLock = await owner.connect(); await rowLock.query("BEGIN"); await rowLock.query("SELECT 1 FROM inference_requests WHERE id=$1 FOR UPDATE", [id]);
    const late = d1.settle(); await untilWaiters(1);                                    // the late settlement waits for the row
    expect(await recoverLost(app, A), "recovery skips a row somebody holds instead of waiting for it or overwriting their work").toBe(0);
    await rowLock.query("COMMIT"); rowLock.release();
    const lateAnswer = await late; expect(lateAnswer.statusCode, JSON.stringify(lateAnswer.json())).toBeGreaterThanOrEqual(400); expect(lateAnswer.statusCode).toBeLessThan(500);
    expect((await row(id)).status, "the expired lease was not revived by the late settlement").toBe("running");
    expect(await recoverLost(app, A)).toBe(1);
    expect((await row(id)).status).toBe("queued");
    const job2 = (await claim(w2)).job; expect(job2.attempt).toBe(2);
    const d2 = await deliver(w2, job2); expect((await d2.register()).statusCode).toBe(200); expect((await d2.settle()).statusCode).toBe(200);
    const end = await row(id); expect(end.status).toBe("succeeded"); expect(Number(end.attempts)).toBe(2);
    expect((await events(id)).filter((e) => e === "succeeded")).toHaveLength(1);
  });
});

describe("CM-010-B: artifact registration and settlement against a revocation of rights (the two orders, one after the other; not a forced interleaving)", () => {
  const grant = async (asset: string) => { const r = await post("/v1/rights", A, OWNER, { subject: { kind: "asset_version", id: asset }, source: "licence", purposes: ["internal_review"] }); expect(r.statusCode, r.body).toBe(201); return r.json().id as string; };
  const revoke = async (id: string) => expect((await post(`/v1/rights/${id}/revoke`, A, OWNER, { reason: "withdrawn" })).statusCode).toBeLessThan(300);
  const withInput = async () => { const asset = await assetVersion(owner, A, randomBytes(8).toString("hex")); const g = await grant(asset); return { g, id: await queue({ inputs: [{ kind: "asset_version", id: asset }] }) }; };
  it("rights revoked after the job started and before the artifact is registered: the artifact is recorded but the settlement fails the job; nothing becomes a successful result", async () => {
    const w = await newWorker("rr-before"); await w.register(); const { g, id } = await withInput(); const job = (await claim(w)).job; expect(job.request_id).toBe(id);
    const d = await deliver(w, job); await revoke(g);
    const reg = await d.register(), fin = await d.settle();
    // Observed behavior, kept as it is: registration only checks the upload, so the bytes are recorded as an accepted artifact; the settlement asks about rights again and turns the
    // job into a FAILED one (answer 200 with the outcome). Nothing becomes a successful result, and the artifact link route refuses (see media-rights.test.ts).
    expect(reg.statusCode, reg.body).toBe(200); expect(fin.statusCode, fin.body).toBe(200); expect(fin.json()).toMatchObject({ status: "failed", code: "RIGHTS_NOT_CLEARED" });
    expect((await row(id)).status).toBe("failed"); expect((await row(id)).error_code).toBe("RIGHTS_NOT_CLEARED");
    expect((await events(id)).filter((e) => e === "succeeded")).toHaveLength(0);
  });
  it("rights revoked after the artifact was accepted and before settlement: the settlement fails the job and nothing succeeds", async () => {
    const w = await newWorker("rr-after"); await w.register(); const { g, id } = await withInput(); const job = (await claim(w)).job;
    const d = await deliver(w, job); expect((await d.register()).statusCode).toBe(200); await revoke(g);
    const fin = await d.settle(); expect(fin.statusCode, fin.body).toBe(200); expect(fin.json()).toMatchObject({ status: "failed", code: "RIGHTS_NOT_CLEARED" });
    expect((await row(id)).status).toBe("failed"); expect((await events(id)).filter((e) => e === "succeeded")).toHaveLength(0);
  });
});

