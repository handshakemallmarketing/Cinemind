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
import { sweepUploads } from "../src/inference/worker-jobs";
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

// CM-009A review round 5 (Codex on 109b0bb). Each test failed on that head for the reason the reviewer gave.
import { RemoteWorker } from "../src/inference/remote-worker";
import { readFileSync } from "node:fs";

describe("round 5 / temporary uploads stay eligible until the signed address has expired", () => {
  it("[P2] an object removed before the PUT address expired is removed again, and cleanup is final only after expiry", async () => {
    const w = await newWorker("r5-sweep"); await w.register(); const id = await queue(); const job = (await claim(w)).job;
    const up = (await w.post("uploads", { identity: w.identity, request_id: id, attempt: job.attempt, mime: "video/mp4", bytes: 100 })).json();
    await cancel(app, A, id);
    const removed: string[] = []; const store = { remove: async (k: string) => { removed.push(k); } } as unknown as Storage;
    expect(await sweepUploads(app, store, A, { all: true })).toBe(1);                              // removed early; the address still works
    expect(await sweepUploads(app, store, A, { all: true })).toBe(1);                              // before the fix: 0, the upload was never looked at again
    expect(removed.length).toBe(2);
    await new Promise((r) => setTimeout(r, 80));
    await owner.query("ALTER TABLE worker_uploads DISABLE TRIGGER worker_uploads_guard");
    await owner.query("UPDATE worker_uploads SET expires_at = clock_timestamp() - interval '10 milliseconds' WHERE id=$1", [up.upload_id]);
    await owner.query("ALTER TABLE worker_uploads ENABLE TRIGGER worker_uploads_guard");
    expect(await sweepUploads(app, store, A, { all: true })).toBe(1);                              // one last removal after the address expired
    expect(await sweepUploads(app, store, A, { all: true })).toBe(0);                              // and now it is done
  });
});

describe("round 5 / a heartbeat that loses trust stops the active job", () => {
  it("[P1] once the control plane has refused the heartbeat, the job in progress is stopped and nothing is delivered", async () => {
    const calls: string[] = [];
    const post = async (path: string) => { calls.push(path);
      if (path === "register") return { status: 200, body: { identity: "w#abcd1234" } };
      if (path === "capabilities") return { status: 200, body: {} };
      if (path === "heartbeat") return { status: 401, body: {} };
      if (path === "claim") return { status: 200, body: { job: { request_id: "00000000-0000-0000-0000-00000000f001", attempt: 1, kind: "text", request_hash: "h", payload: { prompt: "x" } } } };
      if (path === "uploads") return { status: 200, body: { url: "fs://put/x", upload_id: "u1" } };
      return { status: 200, body: {} };
    };
    const w = new RemoteWorker({ post, put: async () => undefined, vramGb: 1, kinds: ["text"], seqStart: 1 });
    await w.start(); expect(await w.pulse()).toBe("untrusted");
    const r = await w.runOnce();
    expect(r.end).toBe("stopped_untrusted");                                                      // before the fix: "delivered"
    expect(calls).not.toContain("uploads"); expect(calls).not.toContain("artifacts"); expect(calls).not.toContain("settle");
  });
});

describe("round 5 / the worker service does not run the privileged firewall check as the worker", () => {
  it("[P1] the preflight in the worker unit runs with full privilege (the plus prefix), because the restricted worker identity cannot run it", () => {
    const unit = readFileSync(new URL("../../../deploy/worker-host/cinemind-worker.service", import.meta.url), "utf8");
    const pre = unit.split("\n").filter((l) => l.startsWith("ExecStartPre="));
    expect(pre.length).toBeGreaterThan(0);
    for (const l of pre) expect(l.startsWith("ExecStartPre=+"), l).toBe(true);                    // before the fix: ran as cinemind-worker with no capabilities and failed
    expect(unit).toMatch(/^User=cinemind-worker$/m);                                              // the worker itself stays unprivileged
  });
});

describe("round 5 / the proxy resolves destinations without the worker's hosts file", () => {
  it("[P2] names are resolved by asking name servers (never the system lookup that reads the hosts file), and nothing resolving means refused", async () => {
    const { resolveWithoutHostsFile } = await import("../src/inference/egress-proxy");
    const asked: string[] = [];
    const fake = (a4: string[], a6: string[]) => () => ({ resolve4: async (h: string) => { asked.push(`4:${h}`); if (!a4.length) throw new Error("none"); return a4; }, resolve6: async (h: string) => { asked.push(`6:${h}`); if (!a6.length) throw new Error("none"); return a6; } }) as never;
    expect(await resolveWithoutHostsFile("api.example", fake(["203.0.113.5"], ["2001:db8::5"]))).toEqual(["203.0.113.5", "2001:db8::5"]);
    expect(asked).toEqual(["4:api.example", "6:api.example"]);
    await expect(resolveWithoutHostsFile("api.example", fake([], []))).rejects.toThrow();                                       // fails closed
    // The system lookup (getaddrinfo) reads the hosts file, so the proxy must not use it. Whether a real name server answers is a hosted check, not made here.
    const src = readFileSync(new URL("../src/inference/egress-proxy.ts", import.meta.url), "utf8");
    expect(src).not.toMatch(/\blookup\b\s*[(,]|import \{[^}]*\blookup\b/);
  });
});
