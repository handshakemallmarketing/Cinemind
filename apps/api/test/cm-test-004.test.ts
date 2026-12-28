import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint } from "../../../packages/db/test/registry-fixture";
import { FsStorage } from "../src/storage";
import { buildServer } from "../src/server";
import { runNext, recoverLost } from "../src/inference/gateway";
import { issueWorkerToken, keysFrom } from "../src/inference/worker-auth";

// CM-TEST-004, LOCAL SIMULATION. This runs the control-plane half of the hosted scenario on one machine: a worker identified only by a short-lived
// token talks to the API, work is dispatched and delivered, a worker is lost and replaced, and the company is stopped and restarted.
// It does NOT prove anything about Railway, Cloudflare, a private worker host, a real network boundary or a real outage; see
// docs/deploy/CM-TEST-004-HOSTED-SCENARIO.md for which steps are local only and which need the hosted run.
const OWNER = "00000000-0000-0000-0000-0000000000a1";
const store = new FsStorage(mkdtempSync(join(tmpdir(), "cm-t4-")));
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, P: string, ck: { id: string; manifest: string }, n = 0;
const keys = keysFrom(`t4:${randomBytes(32).toString("hex")}`)!;
const as = { authorization: "" };
const submit = async (key: string) => (await srv.inject({ method: "POST", url: `/v1/projects/${P}/inference`, headers: { ...as, "idempotency-key": key }, payload: { kind: "text_to_video", territory: "GH", use: "internal_testing", payload: { seconds: 1 } } as never }));
const row = async (id: string) => (await owner.query("SELECT status, output_sha256, output_key, lease_owner FROM inference_requests WHERE id=$1", [id])).rows[0];
const worker = async (base: string) => {
  const t = await issueWorkerToken(app, keys, { tenantId: A, workerBaseId: base, scopes: ["register", "heartbeat", "attest"], ttlSeconds: 600, issuedBy: "t4" });
  let seq = 0; const post = (path: string, body: object = {}) => srv.inject({ method: "POST", url: `/internal/worker/v1/${path}`, headers: { authorization: `Bearer ${t.token}` }, payload: { seq: ++seq, ...body } as never });
  return { t, post };
};

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES ($1,$2,'owner','all')", [A, OWNER]); as.authorization = `Bearer test:${A}:${OWNER}`;
  P = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'p') RETURNING id", [A])).rows[0].id;
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000)", [A]);
  await owner.query("SELECT provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
  const { reviewer } = await reviewers(owner);
  ck = await syntheticCheckpoint(owner, reviewer, "t4-wan", { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: store, workerApi: true, workerKeys: keys });
}, 60000);
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

describe("CM-TEST-004 (local simulation)", () => {
  it("steps 2-3: a token-identified worker registers, is dispatched work and delivers an artifact whose checksum is the stored file's", async () => {
    const w = await worker("t4w1"); const id = (await w.post("register")).json().identity as string;
    expect((await w.post("heartbeat", { identity: id })).json()).toEqual({ alive: true });
    const sub = await submit(`t4-a-${++n}-0000000`); expect(sub.statusCode).toBe(202);
    const done = await runNext(app, A, { storage: store, workerId: id, sleep: async () => undefined });
    expect(done).toMatchObject({ outcome: "succeeded" });
    const r = await row(sub.json().id);
    const bytes = await store.withLocalFile(r.output_key, (p) => readFile(p));
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(r.output_sha256);
  });
  it("step 4: a worker lost mid-work is replaced by a new incarnation; the old one cannot pulse or deliver; exactly one success is recorded", async () => {
    const w = await worker("t4w2"); const old = (await w.post("register")).json().identity as string;
    const sub = (await submit(`t4-b-${++n}-0000000`)).json().id as string;
    expect(await runNext(app, A, { storage: store, workerId: old, leaseSeconds: 300, stopAfterStart: true })).toMatchObject({ outcome: "abandoned" });
    const fresh = (await w.post("register")).json().identity as string;                      // the replacement starts under the same name
    expect((await w.post("heartbeat", { identity: old })).json()).toEqual({ alive: false });   // the old one is told to stop
    expect(await recoverLost(app, A)).toBe(1);
    expect(await runNext(app, A, { storage: store, workerId: fresh, sleep: async () => undefined })).toMatchObject({ outcome: "succeeded" });
    expect((await row(sub)).status).toBe("succeeded");
    expect(await runNext(app, A, { storage: store, workerId: old, sleep: async () => undefined })).toBeNull();
    expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE request_id=$1 AND event='succeeded'", [sub])).rows[0].n).toBe(1);
  });
  it("step 8: an owner's emergency stop refuses new work, holds queued work, cuts the worker's token, and a restart needs a new token", async () => {
    const w = await worker("t4w3"); const id = (await w.post("register")).json().identity as string;
    const queued = (await submit(`t4-c-${++n}-0000000`)).json().id as string;
    const stop = await srv.inject({ method: "POST", url: "/v1/inference/suspension", headers: as, payload: { suspended: true, reason: "CM-TEST-004 drill" } });
    expect(stop.json()).toMatchObject({ suspended: true });
    expect((await submit(`t4-d-${++n}-0000000`)).statusCode).toBe(503);
    expect(await runNext(app, A, { storage: store, workerId: id, sleep: async () => undefined })).toBeNull();
    expect((await row(queued)).status).toBe("queued");
    expect((await w.post("heartbeat", { identity: id })).statusCode).toBe(401);
    await srv.inject({ method: "POST", url: "/v1/inference/suspension", headers: as, payload: { suspended: false } });
    expect((await w.post("heartbeat", { identity: id })).statusCode).toBe(401);              // the old token stays dead
    const w2 = await worker("t4w3"); const id2 = (await w2.post("register")).json().identity as string;
    expect(await runNext(app, A, { storage: store, workerId: id2, sleep: async () => undefined })).toMatchObject({ id: queued, outcome: "succeeded" });
  });
});
