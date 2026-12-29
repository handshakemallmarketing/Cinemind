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
const root = mkdtempSync(join(tmpdir(), "cm-cr2-")); const store = new FsStorage(root);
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


// CM-009A, independent review round 2 (Codex, reviewing 4e7aa29). Each test reproduced a finding before it was fixed; the comment on each names it.
describe("CM-009A review round 2: stops, retries and cleanup", () => {
  it("[round 2, finding 3] a worker that disappears while the company is being stopped is not requeued; the stop completes through cancellation and escalation", async () => {
    const w = await newWorker("r2-lost-stop"); await w.register(); const id = await queue(); await claim(w);
    await suspendInference(app, A, USER, "round 2 test: stop while the worker is lost");
    await owner.query("UPDATE worker_heartbeats SET last_seen_at = clock_timestamp() - interval '30 seconds' WHERE worker_id=$1", [w.identity]);   // silent for twice the recovery limit, well inside the stop's grace
    const { Housekeeping } = await import("../src/inference/housekeeping");
    const hk = new Housekeeping(app, store, { holder: "r2-stop" }); await hk.prepare(); const due = () => owner.query("UPDATE housekeeping_jobs SET next_run_at = clock_timestamp() - interval '1 second'");
    await due(); expect((await hk.runJob("escalate_cancellations")).outcome).toBe("ok");
    expect(await status(id)).toBe("running");                                                                                    // before the fix this was "queued", and nothing ever finished the stop
    expect((await row(id)).cancel_requested_at).not.toBeNull();
    await owner.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp() - interval '10 minutes' WHERE id=$1", [id]);   // the grace period passes
    await due(); expect((await hk.runJob("escalate_cancellations")).outcome).toBe("ok");
    expect(await status(id)).toBe("cancelled");
    expect((await owner.query("SELECT quarantined_at FROM worker_heartbeats WHERE worker_id=$1", [w.identity])).rows[0].quarantined_at).not.toBeNull();   // the worker that never answered is put out of service
    expect(await events(id)).toContain("worker_quarantined");
  });
  it("[round 2, finding 3] a lost worker whose work has no stop pending is still recovered as before", async () => {
    const w = await newWorker("r2-lost-plain"); await w.register(); const id = await queue(); await claim(w);
    await owner.query("UPDATE worker_heartbeats SET last_seen_at = clock_timestamp() - interval '30 seconds' WHERE worker_id=$1", [w.identity]);
    expect(await recoverLost(app, A)).toBe(1); expect(await status(id)).toBe("queued");
  });
  const expireAddresses = async (ids: string[]) => { await new Promise((r) => setTimeout(r, 80)); await owner.query("ALTER TABLE worker_uploads DISABLE TRIGGER worker_uploads_guard"); await owner.query("UPDATE worker_uploads SET expires_at = clock_timestamp() - interval '10 milliseconds' WHERE id = ANY($1::uuid[])", [ids]); await owner.query("ALTER TABLE worker_uploads ENABLE TRIGGER worker_uploads_guard"); };   // review round 5: cleanup is final only after the signed address has expired
  it("[round 2, finding 1] objects whose removal keeps failing cannot keep newer ones from being cleaned up, a long outage is not a flood of receipts, and everything is removed once storage recovers", async () => {
    const ups: Array<{ id: string; key: string; req: string }> = [];
    for (const n of ["a", "b", "c"]) {                                                                                       // three uploads, issued in this order
      const w = await newWorker(`r2-sweep-${n}`); await w.register(); const id = await queue(); const job = (await claim(w)).job;
      const up = (await w.post("uploads", { identity: w.identity, request_id: id, attempt: job.attempt, mime: "video/mp4", bytes: 100 })).json(); await store.putBytes(up.key, Buffer.alloc(100, 1));
      ups.push({ id: up.upload_id, key: up.key, req: id }); await cancel(app, A, id);
    }
    await expireAddresses(ups.map((u) => u.id));                                                                              // these were issued long ago: the signed addresses have stopped working
    let broken = true; const poisoned = new Set([ups[0]!.key, ups[1]!.key]);
    const flaky: Storage = new Proxy(store, { get(t, p, r) { if (p === "remove") return async (k: string) => { if (broken && poisoned.has(k)) throw new Error("storage went away"); return t.remove(k); }; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } });
    expect(await sweepUploads(app, flaky, A, { batch: 2 })).toBe(0);                                                       // the first two are tried and fail
    expect(await sweepUploads(app, flaky, A, { batch: 2 })).toBe(1);                                                       // before the fix the same two were chosen again and the third was never reached
    expect(await store.head(ups[2]!.key)).toBeNull();
    expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE event='upload_cleanup_failed' AND detail->>'upload'=$1", [ups[0]!.id])).rows[0].n).toBe(1);   // two failed sweeps, one receipt
    broken = false;
    expect(await sweepUploads(app, flaky, A, { batch: 2 })).toBe(2);
    for (const u of ups) { expect(await store.head(u.key)).toBeNull(); expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE request_id=$1 AND event='upload_abandoned'", [u.req])).rows[0].n).toBe(1); }
    await expireAddresses(ups.map((u) => u.id));
    for (let i = 0; i < 5 && (await sweepUploads(app, flaky, A, { batch: 2 })) > 0; i++);                                   // the last removals, after the signed addresses stopped working
    expect(await sweepUploads(app, flaky, A, { batch: 2 })).toBe(0);                                                       // nothing is repeated
  });
});

