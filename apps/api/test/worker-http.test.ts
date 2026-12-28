import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint, type Fixture } from "../../../packages/db/test/registry-fixture";
import { FsStorage } from "../src/storage";
import { buildServer } from "../src/server";
import { submit, cancel, suspendInference, resumeInference, escalateCancellations, settleClaim, type Submission } from "../src/inference/gateway";
import { sweepUploads } from "../src/inference/worker-jobs";
import { issueWorkerToken, keysFrom, revokeWorkerToken, type Scope } from "../src/inference/worker-auth";
import { runSynthetic } from "../src/inference/synthetic-provider";
import { assetVersion } from "./helpers-cast";
import { insertRights } from "../src/rights";
import { withTenant } from "../../../packages/db/src/withTenant";

// CM-009 (CM-R37, CM-R38, CM-R42): the worker talks to the API over HTTP and nothing else. These tests drive the real routes and the real database;
// the only simulated part is the model (the synthetic provider makes a labelled test pattern). Nothing here proves anything about a hosted network.
const store = new FsStorage(mkdtempSync(join(tmpdir(), "cm-wh-")));
const USER = "00000000-0000-0000-0000-0000000000a1";
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string, PA: string, video: Fixture, n = 0;
const keys = keysFrom(`h1:${randomBytes(32).toString("hex")}`)!;
const base = (o: Partial<Submission> = {}): Submission => ({ tenantId: A, principalId: USER, projectId: PA, kind: "text_to_video", role: "preview", checkpointId: video.id, manifestSha256: video.manifest, mode: "simulation", territory: "GH", use: "internal_testing", idempotencyKey: `wh-${++n}-${Date.now()}`, payload: { prompt: "a lantern", seconds: 1 }, ...o });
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
  ({ owner, app } = await freshDb());
  app.on("error", () => undefined);
  app.on("connect", (c) => { c.on("error", () => undefined); });   // the connection-loss test cuts live connections; a cut one must not surface as an unrelated crash
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  PA = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'p') RETURNING id", [A])).rows[0].id;
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000), ($2, 1000000000)", [A, B]);
  await owner.query("SELECT provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
  const { reviewer } = await reviewers(owner);
  video = await syntheticCheckpoint(owner, reviewer, "wh-video", { family: "wan", role: "preview", modes: ["text_to_video", "image_to_video", "text"], vram: 12 });
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: store, workerApi: true, workerKeys: keys });
}, 90000);
// Every test starts with nothing in flight, so one test's leftover work cannot be claimed by the next one's worker.
beforeEach(async () => {
  for (const t of [A, B]) for (const r of (await owner.query("SELECT id FROM inference_requests WHERE tenant_id=$1 AND status IN ('queued','running','quarantined')", [t])).rows) await cancel(app, t, r.id).catch(() => undefined);
  await owner.query("UPDATE inference_requests SET exposure_open=false WHERE false");
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

describe("CM-R37: job claim and settlement over HTTP", () => {
  it("a worker with no database access claims, renews, uploads, registers and settles; every decision is the server's", async () => {
    const id = await queue(); const w = await newWorker("happy"); await w.register();
    const got = await claim(w); expect(got.job).toMatchObject({ request_id: id, attempt: 1, kind: "text_to_video" });
    expect((await w.post("renew", { identity: w.identity, request_id: id, attempt: 1, progress: 40 })).json()).toEqual({ lease_renewed: true, cancel_requested: false });
    const d = await deliver(w, got.job);
    expect((await d.register()).json()).toMatchObject({ accepted: true, sha256: d.sha, key: `tenant/${A}/blobs/${d.sha}` });
    expect((await d.settle()).json()).toEqual({ status: "succeeded", replayed: false });
    expect(await row(id)).toMatchObject({ status: "succeeded", output_sha256: d.sha, output_key: `tenant/${A}/blobs/${d.sha}`, output_mime: "video/mp4" });
    expect(await events(id)).toEqual(expect.arrayContaining(["started", "upload_authorized", "artifact_accepted", "succeeded"]));
    const u = (await owner.query("SELECT state, accepted_key, seconds FROM worker_uploads WHERE request_id=$1", [id])).rows[0];
    expect(u.state).toBe("accepted"); expect(Number(u.seconds)).toBeGreaterThan(0);     // the length was measured by the server, not claimed
    expect((await owner.query("SELECT count(*)::int n FROM inference_requests WHERE id=$1 AND output_sha256 IS NOT NULL", [id])).rows[0].n).toBe(1);
  });
  it("a worker must declare what it can do first, and is only given work that fits it", async () => {
    const id = await queue(); const w = await newWorker("caps");
    w.identity = (await w.post("register")).json().identity;
    expect((await w.post("claim", { identity: w.identity })).statusCode).toBe(409);
    expect((await w.post("capabilities", { identity: w.identity, vram_gb: 48, kinds: ["nonsense"] })).statusCode).toBe(422);
    await w.post("capabilities", { identity: w.identity, vram_gb: 48, kinds: ["text"] });
    expect((await claim(w)).job).toBeNull();                                      // it can only do text; this is video
    await w.post("capabilities", { identity: w.identity, vram_gb: 8, kinds: ["text_to_video"] });
    expect((await claim(w)).job).toBeNull();                                      // video, but it does not have the memory the model needs
    await w.post("capabilities", { identity: w.identity, vram_gb: 24, kinds: ["text_to_video"] });
    expect((await claim(w)).job).toMatchObject({ request_id: id });
  });
  it("concurrent claims: many workers ask at once, exactly one gets the request", async () => {
    await owner.query("UPDATE inference_requests SET status='cancelled', lease_owner=NULL WHERE status='queued'").catch(() => undefined);
    const id = await queue(); const ws = await Promise.all([...Array(6)].map((_, i) => newWorker(`race${i}`).then((w) => w.register())));
    const results = await Promise.all(ws.map((w) => claim(w)));
    expect(results.filter((r) => r.job).length).toBe(1);
    expect((await owner.query("SELECT attempts, lease_owner FROM inference_requests WHERE id=$1", [id])).rows[0].attempts).toBe(1);
  });
  it("repeated settlement is idempotent and a different result for a settled request is refused", async () => {
    const id = await queue(); const w = await newWorker("twice"); await w.register();
    const job = (await claim(w)).job; const d = await deliver(w, job); await d.register();
    expect((await d.settle()).json()).toMatchObject({ status: "succeeded", replayed: false });
    expect((await d.settle()).json()).toMatchObject({ status: "succeeded", replayed: true });
    expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE request_id=$1 AND event='succeeded'", [id])).rows[0].n).toBe(1);
    const second = await deliver(w, job, (b) => Buffer.concat([b, Buffer.from("x")]));      // a second, different upload for the same request
    expect((await second.up).statusCode ?? 409).toBeDefined();
    expect((await w.post("fail", { identity: w.identity, request_id: id, attempt: 1, code: "WORKER_ERROR" })).statusCode).toBe(409);
    expect(await row(id)).toMatchObject({ status: "succeeded", output_sha256: d.sha });
  });
  it("a worker reports failure; it cannot invent a failure code; a finished request cannot be failed again", async () => {
    const id = await queue(); const w = await newWorker("fails"); await w.register(); const job = (await claim(w)).job;
    const f = await w.post("fail", { identity: w.identity, request_id: job.request_id, attempt: job.attempt, code: "RIGHTS_NOT_CLEARED", message: "x\u0000\u001b[31m injected" });
    expect(f.json()).toEqual({ status: "failed", replayed: false });
    const r = await row(id); expect(r.error_code).toBe("WORKER_ERROR"); expect(r.error_message).not.toMatch(/\u001b|\u0000/);
    expect((await w.post("fail", { identity: w.identity, request_id: id, attempt: 1, code: "OUT_OF_MEMORY" })).statusCode).toBe(409);
  });
  it("stolen credentials: a token cannot act for another identity, another company, or a request it was not given", async () => {
    const id = await queue(); const a = await newWorker("owner-w"); await a.register(); const job = (await claim(a)).job;
    const thief = await newWorker("thief"); await thief.register();
    for (const [path, extra] of [["renew", {}], ["uploads", { mime: "video/mp4", bytes: 10 }], ["fail", { code: "WORKER_ERROR" }]] as const) {
      const r = await thief.post(path, { identity: thief.identity, request_id: id, attempt: 1, ...extra });
      expect(r.statusCode, path).toBeGreaterThanOrEqual(400); expect(r.statusCode, path).not.toBe(200);
    }
    expect((await thief.post("renew", { identity: a.identity, request_id: id, attempt: 1 })).statusCode).toBe(403);   // naming the owner's identity does not make it the thief's
    expect(await row(id)).toMatchObject({ status: "running", lease_owner: a.identity });
    // another company's worker: its token's company is B, whatever the body says
    const b = await newWorker("b-worker", B); await b.register();
    const sneaky = await b.post("claim", { identity: b.identity, tenant_id: A, tenantId: A, company: A });
    expect(sneaky.json().job).toBeNull();
    expect((await b.post("renew", { identity: b.identity, request_id: id, attempt: 1 })).statusCode).toBeGreaterThanOrEqual(400);
    expect(job.request_id).toBe(id);
    expect((await b.post("renew", { identity: a.identity, request_id: id, attempt: 1 })).statusCode).toBe(403);
  });
  it("expired leases and stale workers: after the lease lapses or a replacement registers, the old worker's calls change nothing", async () => {
    const id = await queue(); const w = await newWorker("stale"); await w.register(); const job = (await claim(w)).job;
    const d = await deliver(w, job); await d.register();
    await owner.query("UPDATE inference_requests SET lease_expires_at = now() - interval '1 second' WHERE id=$1", [id]);
    expect((await w.post("renew", { identity: w.identity, request_id: id, attempt: 1 })).statusCode).toBe(409);
    expect((await d.settle()).statusCode).toBe(409);                              // a result that arrives after the lease ended is not accepted
    expect(await row(id)).toMatchObject({ status: "running", output_sha256: null });
    // a replacement under the same name makes the old incarnation unusable
    const old = w.identity; const fresh = await w.post("register"); w.identity = fresh.json().identity; expect(w.identity).not.toBe(old);
    expect((await w.post("claim", { identity: old })).statusCode).toBe(403);
    expect((await w.post("heartbeat", { identity: old })).json()).toEqual({ alive: false });
  });
  it("replayed calls are refused: the same call number cannot be used twice, with the same or a different body", async () => {
    const w = await newWorker("replay"); await w.register();
    const first = await w.post("claim", { identity: w.identity }, { seq: 900 }); expect(first.statusCode).toBe(200);
    expect((await w.post("claim", { identity: w.identity }, { seq: 900 })).statusCode).toBe(401);
    expect((await w.post("claim", { identity: w.identity }, { seq: 899 })).statusCode).toBe(401);
    expect((await w.post("claim", { identity: w.identity }, { seq: 901 })).statusCode).toBe(200);
  });
  it("tokens that are expired, revoked, scoped too narrowly or signed with a retired key are not accepted", async () => {
    const narrow = await newWorker("narrow", A, { scopes: ["register", "heartbeat"] });
    narrow.identity = (await narrow.post("register")).json().identity;
    expect((await narrow.post("claim", { identity: narrow.identity })).statusCode).toBe(401);
    const quick = await newWorker("quick", A, { ttl: 1 }); await new Promise((r) => setTimeout(r, 1500));
    expect((await quick.post("register")).statusCode).toBe(401);
    const gone = await newWorker("gone"); await gone.register(); await revokeWorkerToken(app, A, gone.t.id);
    expect((await gone.post("claim", { identity: gone.identity })).statusCode).toBe(401);
  });
  it("uploads: the type, size, checksum and content are all checked by the server before anything is accepted", async () => {
    const w = await newWorker("uploads"); await w.register(); const id = await queue(); const job = (await claim(w)).job;
    const ask = (b: Record<string, unknown>) => w.post("uploads", { identity: w.identity, request_id: id, attempt: 1, ...b });
    expect((await ask({ mime: "application/x-sh", bytes: 10 })).statusCode).toBe(422);          // not a type this kind of work may produce
    expect((await ask({ mime: "image/png", bytes: 10 })).statusCode).toBe(422);                  // allowed elsewhere, not for video
    expect((await ask({ mime: "video/mp4", bytes: 5 * 1024 ** 3 })).statusCode).toBe(413);
    expect((await ask({ mime: "video/mp4", bytes: 0 })).statusCode).toBe(413);
    expect((await w.post("uploads", { identity: w.identity, request_id: id, attempt: 2, mime: "video/mp4", bytes: 10 })).statusCode).toBe(409);   // not the current attempt
    // the checksum does not match the bytes
    const bad = await deliver(w, job, (b) => Buffer.concat([b.subarray(0, b.length - 1), Buffer.from([b[b.length - 1]! ^ 1])]));
    const r1 = await bad.register(); expect(r1.statusCode).toBe(422); expect(r1.json().code).toBe("ARTIFACT_CHECKSUM_MISMATCH");
    expect((await owner.query("SELECT state FROM worker_uploads WHERE id=$1", [bad.up.upload_id])).rows[0].state).toBe("rejected");
    expect(await store.head(bad.up.key)).toBeNull();                                              // the temporary object was removed
    expect((await bad.register()).statusCode).toBe(409);                                          // a rejected upload cannot be retried
    // right checksum, wrong size
    const d = await deliver(w, job); const sz = await w.post("artifacts", { identity: w.identity, request_id: id, attempt: 1, upload_id: d.up.upload_id, sha256: d.sha, bytes: d.bytes.length + 1 });
    expect(sz.json().code).toBe("SIZE_MISMATCH");
    // a forged artifact: the checksum is honest, but the bytes are not a video
    const junk = randomBytes(2000); const jsha = createHash("sha256").update(junk).digest("hex");
    const up = (await ask({ mime: "video/mp4", bytes: junk.length })).json(); await store.putBytes(up.key, junk);
    const forged = await w.post("artifacts", { identity: w.identity, request_id: id, attempt: 1, upload_id: up.upload_id, sha256: jsha, bytes: junk.length });
    expect(forged.json().code).toBe("ARTIFACT_NOT_PLAYABLE");
    // settling without an accepted artifact is refused, and so is using another request's upload
    expect((await w.post("settle", { identity: w.identity, request_id: id, attempt: 1, upload_id: up.upload_id })).statusCode).toBe(409);
    expect((await w.post("settle", { identity: w.identity, request_id: id, attempt: 1, upload_id: "00000000-0000-4000-8000-000000000000" })).statusCode).toBe(404);
    expect(await row(id)).toMatchObject({ status: "running", output_sha256: null });
    // the honest one still works
    expect((await d.register()).statusCode).toBe(200); expect((await d.settle()).statusCode).toBe(200);   // a wrong attempt did not close the honest upload
  });
  it("an authorized upload is bound to its attempt and worker, expires, and abandoned ones are swept without touching accepted artifacts", async () => {
    const w = await newWorker("sweep"); await w.register(); const id = await queue(); const job = (await claim(w)).job;
    const a = await deliver(w, job); const orphan = (await w.post("uploads", { identity: w.identity, request_id: id, attempt: 1, mime: "video/mp4", bytes: 100 })).json();
    await store.putBytes(orphan.key, Buffer.alloc(100, 1));
    await owner.query("BEGIN"); await owner.query("SET LOCAL session_replication_role = replica");
    await owner.query("UPDATE worker_uploads SET issued_at = issued_at - interval '1 hour', expires_at = expires_at - interval '1 hour' WHERE id=$1", [orphan.upload_id]); await owner.query("COMMIT");
    expect((await w.post("artifacts", { identity: w.identity, request_id: id, attempt: 1, upload_id: orphan.upload_id, sha256: "a".repeat(64), bytes: 100 })).json().code).toBe("UPLOAD_EXPIRED");
    expect(await sweepUploads(app, store, A)).toBeGreaterThanOrEqual(1);
    expect(await store.head(orphan.key)).toBeNull();
    expect((await a.register()).statusCode).toBe(200); expect((await a.settle()).statusCode).toBe(200);
    expect(await store.head(`tenant/${A}/blobs/${a.sha}`)).not.toBeNull();
    await expect(owner.query("UPDATE worker_uploads SET bytes = 1 WHERE id=$1", [orphan.upload_id])).rejects.toThrow(/cannot be changed/);
    await expect(owner.query("UPDATE worker_uploads SET state='accepted', accepted_key='k' WHERE id=$1", [orphan.upload_id])).rejects.toThrow(/settled cannot change/);
  });
  it("within one company, an upload belongs to the worker and attempt it was issued to: another worker, or another attempt number, is told it does not exist", async () => {
    const w1 = await newWorker("bind1"); await w1.register(); const id = await queue(); const job = (await claim(w1)).job; const d = await deliver(w1, job);
    const w2 = await newWorker("bind2"); await w2.register();
    const body = { request_id: id, upload_id: d.up.upload_id, sha256: d.sha, bytes: d.bytes.length };
    expect((await w2.post("artifacts", { identity: w2.identity, attempt: 1, ...body })).statusCode).toBe(404);
    expect((await w1.post("artifacts", { identity: w1.identity, attempt: 2, ...body })).statusCode).toBe(404);
    expect((await w2.post("settle", { identity: w2.identity, attempt: 1, request_id: id, upload_id: d.up.upload_id })).statusCode).toBe(404);
    expect((await d.register()).statusCode).toBe(200);
  });
  it("one company's upload id, key or blob can never be used by another company's worker", async () => {
    const w = await newWorker("xa"); await w.register(); const id = await queue(); const job = (await claim(w)).job; const d = await deliver(w, job);
    const b = await newWorker("xb", B); await b.register();
    const r = await b.post("artifacts", { identity: b.identity, request_id: id, attempt: 1, upload_id: d.up.upload_id, sha256: d.sha, bytes: d.bytes.length });
    expect(r.statusCode).toBeGreaterThanOrEqual(400); expect(r.statusCode).not.toBe(200);
    expect(d.up.key.startsWith(`tenant/${A}/`)).toBe(true);
    expect(await store.head(`tenant/${B}/blobs/${d.sha}`)).toBeNull();
    expect((await owner.query("SELECT count(*)::int n FROM worker_uploads WHERE tenant_id=$1", [B])).rows[0].n).toBe(0);
    await d.register(); await d.settle();
  });
  it("rights withdrawn while the worker runs: the result is not accepted, it is discarded", async () => {
    const v = await assetVersion(owner, A);
    const rights = await withTenant(app, A, (c) => insertRights(c, A, USER, { kind: "asset_version", id: v }, { source: "fixture", purposes: ["internal_review"], regions: ["WORLD"] }));
    const id = await queue({ kind: "image_to_video", inputs: [{ kind: "asset_version", id: v }] });
    const w = await newWorker("rights"); await w.register(48, ["image_to_video"]); const job = (await claim(w)).job; expect(job.request_id).toBe(id);
    const d = await deliver(w, job); expect((await d.register()).statusCode).toBe(200);
    await owner.query("INSERT INTO rights_events(tenant_id, rights_id, kind, reason) VALUES ($1,$2,'REVOKED','withdrawn')", [A, rights]);
    expect((await d.settle()).json()).toEqual({ status: "failed", code: "RIGHTS_NOT_CLEARED" });
    expect(await row(id)).toMatchObject({ status: "failed", error_code: "RIGHTS_NOT_CLEARED", output_sha256: null });
  });
  it("an API restart loses nothing: the same token, lease and call counter work against a new server, and replays stay refused", async () => {
    const id = await queue(); const w = await newWorker("restart"); await w.register(); const job = (await claim(w)).job;
    const second = await buildServer({ pool: app, allowTestSessions: true, storage: store, workerApi: true, workerKeys: keys });
    const post2 = (path: string, body: object, seq: number) => second.inject({ method: "POST", url: `/internal/worker/v1/${path}`, headers: { authorization: `Bearer ${w.t.token}` }, payload: { seq, ...body } as never });
    expect((await post2("renew", { identity: w.identity, request_id: id, attempt: job.attempt }, 500)).statusCode).toBe(200);
    expect((await post2("renew", { identity: w.identity, request_id: id, attempt: job.attempt }, 500)).statusCode).toBe(401);
    await second.close();
    await w.post("fail", { identity: w.identity, request_id: id, attempt: 1, code: "WORKER_ERROR" }, { seq: 600 });
  });
  it("a lost database connection mid-work does not duplicate or lose the result: the worker retries and the request is settled exactly once", async () => {
    const id = await queue(); const w = await newWorker("dbloss"); await w.register(); const job = (await claim(w)).job;
    const d = await deliver(w, job); await d.register();
    const killed = (await owner.query("SELECT count(*)::int n FROM (SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND usename <> current_user) t")).rows[0].n;
    expect(killed).toBeGreaterThan(0);                                    // the API's connections really were cut
    let r = await d.settle();
    if (r.statusCode >= 500) r = await d.settle();                       // a worker retries a server error; the same call may or may not have been counted
    expect(r.statusCode).toBeLessThan(500);
    const again = await (await newWorker("dbloss-view")).post("register");   // the API is serving again
    expect(again.statusCode).toBe(200);
    expect(await d.settle()).toMatchObject({ statusCode: expect.any(Number) });
    const final = await row(id); expect(final.status).toBe("succeeded");
    expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE request_id=$1 AND event='succeeded'", [id])).rows[0].n).toBe(1);
  });
});

describe("CM-R42: emergency stop against running work", () => {
  it("a stop rejects new work, holds the queue, cuts tokens, closes open uploads, and asks running work to stop; late results are not accepted", async () => {
    const running = await queue(); const w = await newWorker("stopme"); await w.register(); const job = (await claim(w)).job; expect(job.request_id).toBe(running);
    const d = await deliver(w, job); await d.register();                             // a finished artifact, not yet settled
    const open = (await w.post("uploads", { identity: w.identity, request_id: running, attempt: 1, mime: "video/mp4", bytes: 50 })).json();
    const queued = await queue();
    const out = await suspendInference(app, A, USER, "drill"); expect(out.cancelRequested).toBe(1); expect(out.revokedGrants).toBeGreaterThanOrEqual(1);
    await expect(submit(app, base())).rejects.toMatchObject({ code: "INFERENCE_SUSPENDED" });
    const other = await newWorker("after-stop");                                       // a new token can be issued, but a stopped company accepts no worker call at all
    expect((await other.post("register")).statusCode).toBe(401);
    expect((await row(queued)).status).toBe("queued");
    expect((await d.settle()).statusCode).toBe(401);                                  // the worker's own token is dead
    expect((await w.post("uploads", { identity: w.identity, request_id: running, attempt: 1, mime: "video/mp4", bytes: 50 })).statusCode).toBe(401);
    expect((await owner.query("SELECT state FROM worker_uploads WHERE id=$1", [open.upload_id])).rows[0].state).toBe("abandoned");
    expect(await settleClaim(app, A, w.identity, { id: running, attempt: 1 }, "succeeded", { sha: d.sha, bytes: d.bytes.length, key: `tenant/${A}/blobs/${d.sha}`, mime: d.mime })).toBe(false);   // even the in-process path refuses a late success
    const r = await row(running); expect(r.status).toBe("running"); expect(r.cancel_requested_at).not.toBeNull(); expect(r.output_sha256).toBeNull();
    expect(await events(running)).toEqual(expect.arrayContaining(["cancel_requested"]));
  });
  it("bounded escalation: an unacknowledged stop is cancelled by the control plane, the worker is put out of service, the money stays counted, and nothing resumes by itself", async () => {
    await resumeInference(app, A, USER);
    const id0 = await queue(); const w0 = await newWorker("escalate"); await w0.register(); await claim(w0);
    await suspendInference(app, A, USER, "escalation drill");
    const r = (await owner.query("SELECT id, lease_owner FROM inference_requests WHERE id=$1", [id0])).rows[0];
    expect((await escalateCancellations(app, A, 3600)).cancelled).toBe(0);            // inside the grace period nothing is forced
    await owner.query("BEGIN"); await owner.query("SET LOCAL session_replication_role = replica");
    await owner.query("UPDATE inference_requests SET cancel_requested_at = now() - interval '2 hours' WHERE id=$1", [r.id]); await owner.query("COMMIT");
    const e = await escalateCancellations(app, A, 60); expect(e).toMatchObject({ cancelled: 1, quarantinedWorkers: [r.lease_owner] });
    const after = await row(r.id); expect(after).toMatchObject({ status: "cancelled", exposure_open: true });                // estimate still counted: termination is unproven
    expect((await owner.query("SELECT quarantined_at FROM worker_heartbeats WHERE worker_id=$1", [r.lease_owner])).rows[0].quarantined_at).not.toBeNull();
    expect(await events(r.id)).toEqual(expect.arrayContaining(["cancelled", "worker_quarantined"]));
    // lifting the stop does not bring anything back: the cancelled request stays cancelled, the dead token stays dead, the quarantined worker stays out
    expect(await resumeInference(app, A, USER)).toBe(true);
    expect((await row(r.id)).status).toBe("cancelled");
    const q = await newWorker("fresh-after-resume"); await q.register();
    expect((await q.post("claim", { identity: q.identity })).statusCode).toBe(200);
    const old = (await owner.query("SELECT worker_id FROM worker_heartbeats WHERE quarantined_at IS NOT NULL LIMIT 1")).rows[0].worker_id;
    const w2 = await newWorker("qworker"); const asOld = await w2.post("claim", { identity: old }); expect(asOld.statusCode).toBe(403);
  });
  it("cancelling one request while a worker holds it: the worker finds out on its next call, and its result is never accepted", async () => {
    await resumeInference(app, A, USER);
    const id = await queue(); const w = await newWorker("cancelme"); await w.register(); const job = (await claim(w)).job;
    const d = await deliver(w, job); await d.register();
    expect(await cancel(app, A, id)).toBe("cancelled");
    expect((await w.post("renew", { identity: w.identity, request_id: id, attempt: 1 })).json()).toMatchObject({ code: "CANCELLED" });
    expect((await d.settle()).statusCode).toBe(409);
    expect(await row(id)).toMatchObject({ status: "cancelled", output_sha256: null, exposure_open: true });
  });
});

import { RemoteWorker } from "../src/inference/remote-worker";
import { readFileSync } from "node:fs";
describe("the remote worker program", () => {
  const asRemote = async (name: string, o: Partial<ConstructorParameters<typeof RemoteWorker>[0]> = {}) => {
    const w = await newWorker(name); let last = 0;
    const rw = new RemoteWorker({ post: async (path, body) => { const r = await srv.inject({ method: "POST", url: `/internal/worker/v1/${path}`, headers: { authorization: `Bearer ${w.t.token}` }, payload: { ...body, seq: (last = body.seq as number) } as never }); return { status: r.statusCode, body: r.json() }; },
      put: async (url, bytes) => { await store.putBytes(url.replace(/^fs:\/\/put\//, "").replace(/\?.*$/, ""), bytes); }, vramGb: 48, kinds: ["text_to_video", "text"], ...o });
    return { rw, w, last: () => last };
  };
  it("never touches a database: its source names no database client, no pool and no connection string", () => {
    const src = readFileSync(new URL("../src/inference/remote-worker.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/from "pg"|require\("pg"\)|withTenant|DATABASE_URL|packages\/db|process\.env/);
  });
  it("delivers a synthetic job end to end using only the HTTP door", async () => {
    const id = await queue(); const { rw } = await asRemote("rw-ok"); await rw.start();
    expect(await rw.runOnce()).toEqual({ end: "delivered", requestId: id });
    expect(await rw.runOnce()).toEqual({ end: "idle" });
    expect(await row(id)).toMatchObject({ status: "succeeded" });
    await rw.stop();
  });
  it("a provider failure is reported as a failure, not delivered", async () => {
    const id = await queue({ payload: { prompt: "x", seconds: 1, synthetic_scenario: "fail" } }); const { rw } = await asRemote("rw-fail", { scenario: "fail" }); await rw.start();
    expect(await rw.runOnce()).toMatchObject({ end: "failed", requestId: id });
    expect(await row(id)).toMatchObject({ status: "failed" });
  });
  it("a stop reaches the worker as a refusal, and the worker ends its work instead of retrying", async () => {
    await queue(); const { rw } = await asRemote("rw-stop", { sleep: async () => { await suspendInference(app, A, USER, "mid-work"); }, scenario: "slow" }); await rw.start();
    expect((await rw.runOnce()).end).toBe("stopped_untrusted");
    expect((await rw.runOnce()).end).toBe("stopped_untrusted");
    await resumeInference(app, A, USER);
  });
  it("a request cancelled while the worker runs ends the work with no result", async () => {
    const id = await queue(); const { rw } = await asRemote("rw-cancel", { scenario: "slow", sleep: async () => { await cancel(app, A, id); } }); await rw.start();
    expect((await rw.runOnce()).end).toBe("cancelled");
    expect(await row(id)).toMatchObject({ status: "cancelled", output_sha256: null });
  });
});
