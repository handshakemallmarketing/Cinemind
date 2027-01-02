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
import { issueWorkerToken, keysFrom, revokeWorkerToken, type Scope } from "../src/inference/worker-auth";
import { runSynthetic } from "../src/inference/synthetic-provider";
import { assetVersion } from "./helpers-cast";
import { insertRights } from "../src/rights";
import { withTenant } from "../../../packages/db/src/withTenant";

// CM-009 (CM-R37, CM-R38, CM-R42): the worker talks to the API over HTTP and nothing else. These tests drive the real routes and the real database;
// the only simulated part is the model (the synthetic provider makes a labelled test pattern). Nothing here proves anything about a hosted network.
const root = mkdtempSync(join(tmpdir(), "cm-qr-")); const store = new FsStorage(root);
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

describe("quarantine release: who may do it", () => {
  it("only an owner of the company can release a worker; everyone else is refused, nothing changes, and each refusal is recorded with who tried", async () => {
    const q = await quarantined("qr-who"); const c = (await list()).find((x) => x.worker === q.name)!.case;
    for (const who of [DIRECTOR, EDITOR, STRANGER]) { const r = await release(q.name, c, who); expect([401, 403], `${who}: ${r.body}`).toContain(r.statusCode); }
    expect(await quarantinedCount(q.name)).toBe(1);
    expect((await srv.inject({ method: "GET", url: "/v1/inference/workers/quarantined", headers: as(A, DIRECTOR) })).statusCode).toBe(403);                      // even looking is for owners
    expect((await owner.query("SELECT detail->>'by' AS by FROM inference_receipts WHERE event='worker_quarantine_release_refused' AND detail->>'worker'=$1 ORDER BY id", [q.name])).rows.map((r) => r.by)).toEqual(expect.arrayContaining([DIRECTOR, EDITOR]));
    // The route is not the only guard: asking the database directly, as the application, with a name that is not an owner's, is refused too.
    await expect(withTenant(app, A, (c2) => c2.query("SELECT release_worker_quarantine($1,$2,$3,$4,true)", [q.name, c, DIRECTOR, REASON]))).rejects.toThrow(/NOT_AN_OWNER/);
    await expect(withTenant(app, A, (c2) => c2.query("SELECT release_worker_quarantine($1,$2,$3,$4,true)", [q.name, c, OWNER_B, REASON]))).rejects.toThrow(/NOT_AN_OWNER/);   // an owner of ANOTHER company is not an owner here
    expect(await quarantinedCount(q.name)).toBe(1);
  });
  it("an owner of another company can neither see, release nor issue a credential for this company's worker", async () => {
    const q = await quarantined("qr-other"); const c = (await list()).find((x) => x.worker === q.name)!.case;
    expect((await list(B, OWNER_B)).map((x) => x.worker)).not.toContain(q.name);
    const r = await release(q.name, c, OWNER_B, REASON, B); expect(r.statusCode).toBe(409); expect(r.json().code).toBe("NOT_QUARANTINED");
    expect(await quarantinedCount(q.name)).toBe(1);
  });
  it("a reason and the owner's statement that the old machine was replaced are both required, and the application cannot lift a quarantine or write a release by itself", async () => {
    const q = await quarantined("qr-reason"); const c = (await list()).find((x) => x.worker === q.name)!.case;
    expect((await release(q.name, c, OWNER, "ok")).statusCode).toBe(422);
    const noAttest = await release(q.name, c, OWNER, REASON, A, false); expect(noAttest.statusCode).toBe(422); expect(noAttest.json().code).toBe("ATTESTATION_REQUIRED");
    await expect(app.query("UPDATE worker_heartbeats SET quarantine_released_at = clock_timestamp() WHERE base_id=$1", [q.name])).rejects.toThrow(/permission denied/);
    await expect(app.query("INSERT INTO worker_quarantine_releases(tenant_id, worker_base_id, released_by, reason, case_token, incarnations, grants_revoked) VALUES ($1,'x',$2,'a reason that is long enough','c','{}',0)", [A, OWNER])).rejects.toThrow(/permission denied|row-level security/);
    expect(await quarantinedCount(q.name)).toBe(1);
  });
});

describe("quarantine release: stale cases, replays and money", () => {
  it("a release names the quarantine the owner looked at: a changed quarantine refuses the old case, and a completed release cannot be replayed", async () => {
    const q = await quarantined("qr-stale"); const c1 = (await list()).find((x) => x.worker === q.name)!.case;
    // Quarantined again after the owner looked: another incarnation of the same worker was put out of service later. (A set quarantine itself can no longer be moved.)
    await owner.query("INSERT INTO worker_heartbeats(tenant_id, worker_id, base_id, quarantined_at) VALUES ($1, $2, $3, clock_timestamp())", [A, `${q.name}#again000`, q.name]);
    const stale = await release(q.name, c1); expect(stale.statusCode).toBe(409); expect(stale.json().code).toBe("STALE_CASE"); expect(await quarantinedCount(q.name)).toBe(2);
    expect((await release(q.name, "not-a-case")).json().code).toBe("STALE_CASE");
    const c2 = (await list()).find((x) => x.worker === q.name)!.case; expect(c2).not.toBe(c1);
    const open = await release(q.name, c2); expect(open.statusCode).toBe(409); expect(open.json().code).toBe("EXPOSURE_OPEN");               // the current case, but the money is still open
    await settle(q.id);
    const ok = await release(q.name, c2); expect(ok.statusCode, ok.body).toBe(200); expect(await quarantinedCount(q.name)).toBe(0);
    const again = await release(q.name, c2); expect(again.statusCode).toBe(409); expect(again.json().code).toBe("NOT_QUARANTINED");                          // the same request, sent again
    expect((await owner.query("SELECT count(*)::int n FROM worker_quarantine_releases WHERE worker_base_id=$1", [q.name])).rows[0].n).toBe(1);
  });
  it("is refused while anything the worker held is still running or has money open, and allowed only once a person has settled it", async () => {
    const w = await newWorker("qr-busy"); await w.register(); const id = await queue(); await claim(w);
    await owner.query("UPDATE worker_heartbeats SET quarantined_at = clock_timestamp() WHERE worker_id=$1", [w.identity]);                                        // quarantined while still holding its work
    const c = (await list()).find((x) => x.worker === "qr-busy")!; expect(c.unsettled_requests).toBe(1);
    const busy = await release("qr-busy", c.case); expect(busy.statusCode).toBe(409); expect(busy.json().code).toBe("EXPOSURE_OPEN"); expect(await quarantinedCount("qr-busy")).toBe(1);
    await cancel(app, A, id); expect((await row(id)).status).toBe("cancelled");                                                                                    // no longer running, but its money is still open
    const money = await release("qr-busy", c.case); expect(money.statusCode).toBe(409); expect(money.json().code).toBe("EXPOSURE_OPEN"); expect(await quarantinedCount("qr-busy")).toBe(1);
    await settle(id);
    expect((await list()).find((x) => x.worker === "qr-busy")!.unsettled_requests).toBe(0);
    const ok = await release("qr-busy", c.case); expect(ok.statusCode, ok.body).toBe(200);
  });
});

describe("quarantine release: credentials", () => {
  it("releasing revokes every old credential, the worker comes back only with ONE fresh credential, and an old or duplicate credential never works", async () => {
    const q = await quarantined("qr-creds"); const c = (await list()).find((x) => x.worker === q.name)!.case; await settle(q.id);
    const spare = await newWorker(q.name);                                                                                                                         // a second credential for the same worker name that was never used
    const rel = await release(q.name, c); expect(rel.statusCode, rel.body).toBe(200); const relId = rel.json().release_id as string;
    expect((await owner.query("SELECT count(*)::int n FROM worker_token_grants WHERE worker_base_id=$1 AND revoked_at IS NULL", [q.name])).rows[0].n).toBe(0);
    expect((await q.w.post("register")).statusCode).toBe(401);                                                                                                      // the credential it had
    expect((await spare.post("register")).statusCode).toBe(401);                                                                                                    // and the one it never used
    // Even a credential that somehow survived (revocation undone by hand) is refused because it was issued before the release.
    await owner.query("UPDATE worker_token_grants SET revoked_at = NULL WHERE id=$1", [spare.t.id]);
    expect((await spare.post("register")).statusCode).toBe(403);
    await owner.query("UPDATE worker_token_grants SET revoked_at = clock_timestamp() WHERE id=$1", [spare.t.id]);
    // Nobody but an owner can ask for the new credential.
    for (const who of [DIRECTOR, EDITOR, STRANGER]) expect([401, 403]).toContain((await post(`/v1/inference/workers/quarantine-release/${relId}/credential`, A, who, { scopes: ["register", "heartbeat", "claim", "settle", "attest"] })).statusCode);
    expect((await post(`/v1/inference/workers/quarantine-release/${relId}/credential`, B, OWNER_B, { scopes: ["register"] })).statusCode).toBe(404);                 // another company's owner cannot even see the release
    expect((await post(`/v1/inference/workers/quarantine-release/${relId}/credential`, A, OWNER, { scopes: ["nonsense"] })).statusCode).toBe(422);
    expect((await post(`/v1/inference/workers/quarantine-release/00000000-0000-4000-8000-000000000000/credential`, A, OWNER, { scopes: ["register"] })).statusCode).toBe(404);
    const fresh = await post(`/v1/inference/workers/quarantine-release/${relId}/credential`, A, OWNER, { scopes: ["register", "heartbeat", "claim", "settle", "attest"] });
    expect(fresh.statusCode, fresh.body).toBe(200); expect(fresh.json().worker).toBe(q.name); expect(fresh.json().shown_once).toBe(true);
    const reg = await srv.inject({ method: "POST", url: "/internal/worker/v1/register", headers: { authorization: `Bearer ${fresh.json().credential}` }, payload: { seq: 1 } });
    expect(reg.statusCode, reg.body).toBe(200); expect(reg.json().identity).toMatch(new RegExp(`^${q.name}#`));
    const dup = await post(`/v1/inference/workers/quarantine-release/${relId}/credential`, A, OWNER, { scopes: ["register"] });                                      // one per release, ever
    expect(dup.statusCode).toBe(409); expect(dup.json().code).toBe("ALREADY_ISSUED");
    expect((await owner.query("SELECT count(*)::int n FROM worker_token_grants WHERE worker_base_id=$1 AND revoked_at IS NULL", [q.name])).rows[0].n).toBe(1);
    // Quarantined again later: the new credential is out too, and the old release cannot be used to get another.
    await owner.query("UPDATE worker_heartbeats SET quarantined_at = clock_timestamp(), quarantine_released_at = NULL WHERE worker_id=$1", [reg.json().identity]);
    expect((await srv.inject({ method: "POST", url: "/internal/worker/v1/register", headers: { authorization: `Bearer ${fresh.json().credential}` }, payload: { seq: 2 } })).statusCode).toBe(403);
    const last = await post(`/v1/inference/workers/quarantine-release/${relId}/credential`, A, OWNER, { scopes: ["register"] }); expect(last.json().code, last.body).toMatch(/ALREADY_ISSUED|NOT_RELEASED/);
  });
});

describe("quarantine release: the record", () => {
  it("is kept: who, why, which quarantine, how many credentials were revoked, and the record cannot be changed or removed afterwards", async () => {
    const q = await quarantined("qr-audit"); const c = (await list()).find((x) => x.worker === q.name)!.case; await settle(q.id);
    const rel = await release(q.name, c); expect(rel.statusCode).toBe(200);
    const r = (await owner.query("SELECT * FROM worker_quarantine_releases WHERE id=$1", [rel.json().release_id])).rows[0];
    expect(r).toMatchObject({ worker_base_id: q.name, released_by: OWNER, reason: REASON, case_token: c, grants_revoked: 1, evidence_recorded: 1 }); expect(r.incarnations).toHaveLength(1);
    expect((await owner.query("SELECT kind, recorded_by FROM termination_evidence WHERE request_id=$1 AND kind='operator_attested'", [q.id])).rows).toEqual([{ kind: "operator_attested", recorded_by: OWNER }]);     // the owner's statement is the evidence, under the owner's name
    expect((await owner.query("SELECT detail->>'by' AS by FROM inference_receipts WHERE event='worker_quarantine_released' AND detail->>'worker'=$1", [q.name])).rows).toEqual([{ by: OWNER }]);
    await expect(owner.query("UPDATE worker_quarantine_releases SET reason='changed afterwards, still long enough' WHERE id=$1", [r.id])).rejects.toThrow(/cannot be changed/);
    await expect(owner.query("DELETE FROM worker_quarantine_releases WHERE id=$1", [r.id])).rejects.toThrow(/cannot be changed/);
    await expect(owner.query("TRUNCATE worker_quarantine_releases")).rejects.toThrow(/cannot be changed/);
    expect((await owner.query("SELECT status FROM inference_requests WHERE id=$1", [q.id])).rows[0].status).toBe("cancelled");                                         // the worker's old work was not touched
    expect(await quarantinedCount(q.name)).toBe(0); expect((await list()).map((x) => x.worker)).not.toContain(q.name);
  });
});
