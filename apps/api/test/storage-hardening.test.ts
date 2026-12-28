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
import { sweepUploads } from "../src/inference/worker-jobs";
import type { Storage } from "../src/storage";
import { issueWorkerToken, keysFrom, revokeWorkerToken, type Scope } from "../src/inference/worker-auth";
import { runSynthetic } from "../src/inference/synthetic-provider";
import { assetVersion } from "./helpers-cast";
import { insertRights } from "../src/rights";
import { withTenant } from "../../../packages/db/src/withTenant";

// CM-009 (CM-R37, CM-R38, CM-R42): the worker talks to the API over HTTP and nothing else. These tests drive the real routes and the real database;
// the only simulated part is the model (the synthetic provider makes a labelled test pattern). Nothing here proves anything about a hosted network.
const root = mkdtempSync(join(tmpdir(), "cm-sh-")); const store = new FsStorage(root);
const putRaw = async (key: string, b: Buffer) => { const f = join(root, key); await mkdir(dirname(f), { recursive: true }); await writeFile(f, b); };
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


// A store that can be told to fail once, to test a storage interruption in the middle of accepting an artifact.
let failPromote = 0;
const flaky: Storage = new Proxy(store, { get(t, p, r) { if (p === "verifyAndPromote") return async (...a: Parameters<Storage["verifyAndPromote"]>) => { if (failPromote > 0) { failPromote--; throw new Error("storage went away"); } return t.verifyAndPromote(...a); }; const v = Reflect.get(t, p, r); return typeof v === "function" ? v.bind(t) : v; } }) as unknown as Storage;
let flakySrv: Awaited<ReturnType<typeof buildServer>>;
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");

beforeAll(async () => {
  ({ owner, app } = await freshDb()); app.on("error", () => undefined); app.on("connect", (c) => { c.on("error", () => undefined); });
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  PA = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'p') RETURNING id", [A])).rows[0].id;
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000), ($2, 1000000000)", [A, B]);
  await owner.query("SELECT provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
  const { reviewer } = await reviewers(owner);
  video = await syntheticCheckpoint(owner, reviewer, "sh-video", { family: "wan", role: "preview", modes: ["text_to_video", "image_to_video", "text"], vram: 12 });
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: store, workerApi: true, workerKeys: keys, housekeeping: false });
  flakySrv = await buildServer({ pool: app, allowTestSessions: true, storage: flaky, workerApi: true, workerKeys: keys, housekeeping: false });
}, 90000);
beforeEach(async () => { failPromote = 0; for (const t of [A, B]) { await resumeInference(app, t, USER).catch(() => undefined); for (const r of (await owner.query("SELECT id FROM inference_requests WHERE tenant_id=$1 AND status IN ('queued','running','quarantined')", [t])).rows) await cancel(app, t, r.id).catch(() => undefined); } });
afterAll(async () => { await srv.close(); await flakySrv.close(); await owner.end(); await app.end(); });
const state = async (uploadId: string) => (await owner.query("SELECT state FROM worker_uploads WHERE id=$1", [uploadId])).rows[0].state as string;
const reg = (w: W, id: string, up: { upload_id: string }, sha: string, bytes: number) => w.post("artifacts", { identity: w.identity, request_id: id, attempt: 1, upload_id: up.upload_id, sha256: sha, bytes });
const shaOf = (b: Buffer) => createHash("sha256").update(b).digest("hex");

describe("CM-009A: storage authorization and reconciliation", () => {
  it("more bytes than were authorized, or a different type than was declared, are refused and the temporary object is removed", async () => {
    const w = await newWorker("sh-size"); await w.register(); const id = await queue(); await claim(w);
    const big = Buffer.alloc(5000, 7), declared = 1000; const up = (await w.post("uploads", { identity: w.identity, request_id: id, attempt: 1, mime: "video/mp4", bytes: declared })).json(); await store.putBytes(up.key, big);
    const r = await reg(w, id, up, shaOf(big.subarray(0, declared)), declared); expect(r.statusCode).toBe(422); expect(r.json().code).toBe("ARTIFACT_CHECKSUM_MISMATCH");   // the server stops reading at the declared size
    expect(await store.head(up.key)).toBeNull(); expect(await state(up.upload_id)).toBe("rejected");
    const up2 = (await w.post("uploads", { identity: w.identity, request_id: id, attempt: 1, mime: "video/mp4", bytes: PNG.length })).json(); await store.putBytes(up2.key, PNG);   // a real picture offered as a video
    const r2 = await reg(w, id, up2, shaOf(PNG), PNG.length); expect(r2.json().code).toBe("ARTIFACT_NOT_PLAYABLE"); expect(await state(up2.upload_id)).toBe("rejected");
    expect(await store.head(`tenant/${A}/blobs/${shaOf(PNG)}`)).not.toBeNull();   // see below: the blob was promoted before decoding; it is unreferenced and is not served
    expect((await owner.query("SELECT count(*)::int n FROM worker_uploads WHERE request_id=$1 AND state='accepted'", [id])).rows[0].n).toBe(0);
  });

  it("an upload authorized BEFORE a cancellation cannot be registered AFTER it, and the sweep closes it and removes the temporary object", async () => {
    const w = await newWorker("sh-cancel"); await w.register(); const id = await queue(); const job = (await claim(w)).job; const d = await deliver(w, job);
    await cancel(app, A, id);
    const r = await d.register(); expect(r.statusCode).toBeGreaterThanOrEqual(409); expect(await state(d.up.upload_id)).toBe("issued");
    expect((await owner.query("SELECT count(*)::int n FROM worker_uploads WHERE id=$1 AND state='accepted'", [d.up.upload_id])).rows[0].n).toBe(0);
    expect(await sweepUploads(app, store, A)).toBeGreaterThanOrEqual(1); expect(await state(d.up.upload_id)).toBe("abandoned"); expect(await store.head(d.up.key)).toBeNull();
  });

  it("a stop that has been asked for but not yet finished (work still running, token still valid) also blocks registering an earlier-authorized upload", async () => {
    const w = await newWorker("sh-asked"); await w.register(); const id = await queue(); const job = (await claim(w)).job; const d = await deliver(w, job);
    await owner.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp() WHERE id=$1", [id]);
    const r = await d.register(); expect(r.statusCode).toBe(409); expect(r.json().code).toBe("CANCEL_REQUESTED");
    expect(await state(d.up.upload_id)).toBe("issued"); expect((await d.settle()).statusCode).toBeGreaterThanOrEqual(409);
  });

  it("an upload authorized BEFORE a company stop cannot be registered after it (the stop cuts the worker's tokens and closes open uploads)", async () => {
    const w = await newWorker("sh-stop"); await w.register(); const id = await queue(); const job = (await claim(w)).job; const d = await deliver(w, job);
    await suspendInference(app, A, USER, "storage drill");
    const r = await d.register(); expect([401, 403, 409]).toContain(r.statusCode); expect(await state(d.up.upload_id)).not.toBe("accepted");
    expect((await owner.query("SELECT count(*)::int n FROM worker_uploads WHERE request_id=$1 AND state='accepted'", [id])).rows[0].n).toBe(0);
  });

  it("registering the same upload twice at the same moment accepts it exactly once", async () => {
    const w = await newWorker("sh-race"); await w.register(); const id = await queue(); const job = (await claim(w)).job; const d = await deliver(w, job);
    const rs = await Promise.all([d.register(), d.register(), d.register()]);        // calls that arrive out of order are also refused by the replay counter (401): that is the design, and it too must not double-accept
    for (const r of rs) expect([200, 401, 409]).toContain(r.statusCode);
    if (!rs.some((r) => r.statusCode === 200)) expect((await d.register()).statusCode).toBe(200);
    expect((await owner.query("SELECT count(*)::int n FROM worker_uploads WHERE request_id=$1 AND state='accepted'", [id])).rows[0].n).toBe(1);
    expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE request_id=$1 AND event='artifact_accepted'", [id])).rows[0].n).toBe(1);
    expect((await d.settle()).statusCode).toBe(200);
  });

  it("two requests that produce identical bytes share one stored blob, and cleaning up one upload does not harm the other", async () => {
    const w = await newWorker("sh-same"); await w.register(); const id1 = await queue(), id2 = await queue({ payload: { prompt: "other", seconds: 2 } });
    const j1 = (await claim(w)).job; const d1 = await deliver(w, j1); const same = d1.bytes; await d1.register(); await d1.settle();
    const j2 = (await claim(w)).job; const up2 = (await w.post("uploads", { identity: w.identity, request_id: j2.request_id, attempt: 1, mime: d1.mime, bytes: same.length })).json(); await store.putBytes(up2.key, same);
    expect((await reg(w, j2.request_id, up2, d1.sha, same.length)).statusCode).toBe(200);
    expect((await owner.query("SELECT count(DISTINCT accepted_key)::int n FROM worker_uploads WHERE state='accepted' AND request_id = ANY($1)", [[id1, id2]])).rows[0].n).toBe(1);
    await sweepUploads(app, store, A, { all: true }); expect(await store.head(`tenant/${A}/blobs/${d1.sha}`)).not.toBeNull();
  });

  it("when storage fails in the middle of accepting, nothing is half-accepted: the upload stays open and a retry succeeds", async () => {
    const w = await newWorker("sh-flaky", A, { server: flakySrv }); await w.register(); const id = await queue(); const job = (await claim(w)).job; const d = await deliver(w, job);
    failPromote = 1; const first = await d.register(); expect(first.statusCode).toBeGreaterThanOrEqual(500);
    expect(await state(d.up.upload_id)).toBe("issued"); expect((await row(id)).output_sha256).toBeNull();
    const second = await d.register(); expect(second.statusCode).toBe(200); expect(await state(d.up.upload_id)).toBe("accepted"); expect((await d.settle()).statusCode).toBe(200);
  });

  it("sweeping one company's abandoned uploads never touches another company's objects, accepted blobs or open uploads", async () => {
    const wA = await newWorker("sh-sw-a"); await wA.register(); const idA = await queue(); await claim(wA);
    const orphanA = (await wA.post("uploads", { identity: wA.identity, request_id: idA, attempt: 1, mime: "video/mp4", bytes: 50 })).json(); await store.putBytes(orphanA.key, Buffer.alloc(50, 1));
    const bKey = `tenant/${B}/00000000-0000-4000-8000-0000000000bb`, bBlob = `tenant/${B}/blobs/${"b".repeat(64)}`; await putRaw(bKey, Buffer.alloc(10, 2)); await putRaw(bBlob, Buffer.alloc(10, 3));
    expect(await sweepUploads(app, store, A, { all: true })).toBeGreaterThanOrEqual(1);
    expect(await store.head(orphanA.key)).toBeNull(); expect(await store.head(bKey)).not.toBeNull(); expect(await store.head(bBlob)).not.toBeNull();
    expect(await sweepUploads(app, store, B, { all: true })).toBe(0);              // B had no open uploads of its own, so nothing was swept for B and its objects are left alone
    expect(await store.head(bKey)).not.toBeNull();
  });

  it("the documented limit holds: an already issued signed address cannot be recalled, but the upload row is what decides acceptance", async () => {
    const w = await newWorker("sh-limit"); await w.register(); const id = await queue(); await claim(w);
    const up = (await w.post("uploads", { identity: w.identity, request_id: id, attempt: 1, mime: "video/mp4", bytes: 100 })).json(); expect(up.revocable).toBe(false);
    await cancel(app, A, id); await sweepUploads(app, store, A, { all: true }); await store.putBytes(up.key, Buffer.alloc(100, 9));      // the issued address still accepts bytes...
    expect((await reg(w, id, up, shaOf(Buffer.alloc(100, 9)), 100)).statusCode).toBeGreaterThanOrEqual(409);                                // ...but they are never accepted
    expect((await owner.query("SELECT count(*)::int n FROM worker_uploads WHERE id=$1 AND state='accepted'", [up.upload_id])).rows[0].n).toBe(0);
  });
});
