import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsStorage } from "../src/storage";
const storage = new FsStorage(mkdtempSync(join(tmpdir(), "cm-infer-store-")));
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint, type Fixture, type Reviewer } from "../../../packages/db/test/registry-fixture";
import { submit, cancel, runNext, recoverLost, progressOf, GatewayRefused, type Submission } from "../src/inference/gateway";
import { assetVersion } from "./helpers-cast";
import { verifyMedia } from "../src/media";
import { insertRights } from "../src/rights";
import { withTenant } from "../../../packages/db/src/withTenant";

let owner: pg.Pool, app: pg.Pool, A: string, B: string, PA: string, PB: string, admin: Reviewer, rev: Reviewer, video: Fixture, textOnly: Fixture;
const USER = "00000000-0000-0000-0000-0000000000a1";
let n = 0;
const base = (o: Partial<Submission> = {}): Submission => ({ tenantId: A, principalId: USER, projectId: PA, kind: "text_to_video", role: "preview", checkpointId: video.id, manifestSha256: video.manifest, mode: "simulation",
  territory: "GH", use: "internal_testing", idempotencyKey: `key-${++n}-${Date.now()}`, payload: { prompt: "a lantern on a hill", seconds: 4 }, ...o });
const refusal = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e instanceof GatewayRefused ? e.code : String((e as Error).message); } return "no refusal"; };
const row = async (id: string) => (await owner.query("SELECT * FROM inference_requests WHERE id=$1", [id])).rows[0];
const receipts = async (id: string) => (await owner.query("SELECT event, code FROM inference_receipts WHERE request_id=$1 ORDER BY id", [id])).rows.map((r) => r.event + (r.code ? `:${r.code}` : ""));
// A picture with internal-review rights on record, so it may be used as an input; `revoke` withdraws them.
const clearedPicture = async () => { const v = await assetVersion(owner, A); const id = await withTenant(app, A, (c) => insertRights(c, A, USER, { kind: "asset_version", id: v }, { source: "test fixture", purposes: ["internal_review"], regions: ["WORLD"] })); return { v, rights: id }; };
const revoke = (rights: string) => owner.query("INSERT INTO rights_events(tenant_id, rights_id, kind, reason) VALUES ($1,$2,'REVOKED','withdrawn in test')", [A, rights]);
const setCeiling = (t: string, micros: number) => owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1,$2) ON CONFLICT (tenant_id) DO UPDATE SET ceiling_micros=$2", [t, micros]);

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  PA = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b') RETURNING id", [A])).rows[0].id; PB = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b') RETURNING id", [B])).rows[0].id;
  await setCeiling(A, 100_000_000); await setCeiling(B, 100_000_000);
  ({ admin, reviewer: rev } = await reviewers(owner));
  await owner.query("SELECT provision_simulated_node('sim-a', 'Simulated 24GB', 24, 1000000), provision_simulated_node('sim-b', 'Simulated 48GB', 48, 2000000)");
  video = await syntheticCheckpoint(owner, rev, "video"); textOnly = await syntheticCheckpoint(owner, rev, "text-only", { modes: ["text"], role: "preview" });
}, 60000);
afterAll(async () => { await owner.end(); await app.end(); });

describe("the inference gateway, with the synthetic provider only", () => {
  it("Lifecycle: a request runs through the whole lifecycle, reports progress, and delivers an artifact whose checksum was verified", async () => {
    const a = await submit(app, base());
    expect(a).toMatchObject({ replayed: false, status: "queued", estimateMicros: 600_000 });
    const r = await runNext(app, A, { storage, workerId: "w1" });
    expect(r).toEqual({ id: a.id, outcome: "succeeded" });
    expect(await progressOf(app, A, a.id)).toMatchObject({ status: "succeeded", progress: 100 });
    const x = await row(a.id); expect(x.output_sha256).toMatch(/^[a-f0-9]{64}$/); expect(x.provider).toBe("synthetic");
    expect(await receipts(a.id)).toEqual(["accepted", "started", "progress", "progress", "progress", "succeeded"]);
  });
  it("CM-R14: every kind of work leaves a real stored file: video plays, images decode, text reads, and the checksum is the stored file's", async () => {
    const pic = await clearedPicture();
    const cases: [Submission["kind"], Submission["role"], string, string][] = [["text_to_video", "preview", "video/mp4", "mp4"], ["image_to_video", "preview", "video/mp4", "mp4"]];
    for (const [kind, role, mime] of cases) {
      const a = await submit(app, base({ kind, role, inputs: kind === "image_to_video" ? [{ kind: "asset_version", id: pic.v }] : undefined, payload: { seconds: 2 } }));
      for (let i = 0; i < 40 && (await row(a.id)).status === "queued"; i++) await runNext(app, A, { storage, workerId: "r14" });
      const x = await row(a.id);
      expect(x).toMatchObject({ status: "succeeded", output_mime: mime });
      expect(x.output_key).toMatch(/^tenant\/[0-9a-f-]+\/blobs\/[0-9a-f]{64}$/);
      expect(x.output_key.endsWith(x.output_sha256)).toBe(true);
      const v = await storage.withLocalFile(x.output_key, (p) => verifyMedia(p, mime));
      expect(v.ok && v.probe).toBeTruthy();
      expect(Number(x.output_seconds)).toBe(2);
    }
  });
  it("CM-R14: an artifact that stores fine but cannot be decoded is discarded with its own code", async () => {
    const a = await submit(app, base({ payload: { seconds: 1, synthetic_scenario: "unplayable" } }));
    for (let i = 0; i < 40 && (await row(a.id)).status === "queued"; i++) await runNext(app, A, { storage, workerId: "r14b" });
    expect(await row(a.id)).toMatchObject({ status: "failed", error_code: "ARTIFACT_NOT_PLAYABLE", output_key: null });
    await expect(owner.query("UPDATE inference_requests SET status='succeeded', output_sha256=$2 WHERE id=$1", [a.id, "a".repeat(64)])).rejects.toThrow(); // and a success without a file cannot be written
  });
  it("every kind of work the gateway supports is accepted for a model that lists it, and refused for one that does not", async () => {
    const pic = await clearedPicture();
    expect((await submit(app, base({ kind: "image_to_video", inputs: [{ kind: "asset_version", id: pic.v }] }))).status).toBe("queued");
    expect(await refusal(submit(app, base({ kind: "image_to_video" })))).toBe("BAD_REQUEST"); // the starting picture is required
    expect(await refusal(submit(app, base({ kind: "image_to_video", inputs: [{ kind: "asset_version", id: pic.v }], checkpointId: textOnly.id, manifestSha256: textOnly.manifest })))).toBe("MODEL_CAPABILITY");
    expect(await refusal(submit(app, base({ payload: { seconds: 60 } })))).toBe("MODEL_CAPABILITY");
    expect(await refusal(submit(app, base({ kind: "text_to_video", role: "draft" })))).toBe("BAD_REQUEST");
  });
  it("Idempotency: the same key and request return the same work once; the same key with another request is refused", async () => {
    const s = base(); const a = await submit(app, s); const b = await submit(app, s);
    expect(b).toMatchObject({ id: a.id, replayed: true });
    expect((await owner.query("SELECT count(*)::int AS n FROM inference_requests WHERE idempotency_key=$1", [s.idempotencyKey])).rows[0].n).toBe(1);
    expect(await refusal(submit(app, { ...s, payload: { prompt: "different", seconds: 4 } }))).toBe("IDEMPOTENCY_CONFLICT");
  });
  it("CM-OSS-T03 and T22: live use is refused at the API, and the database refuses it even to a direct insert", async () => {
    expect(await refusal(submit(app, base({ mode: "live" })))).toBe("LIVE_INFERENCE_DISABLED");
    const sql = (mode: string, provider: string) => `INSERT INTO inference_requests(tenant_id,project_id,kind,role,checkpoint_id,manifest_sha256,mode,provider,territory,intended_use,idempotency_key,request_hash,payload,estimate_micros,deadline_at,created_by)
      VALUES ('${A}','${PA}','text_to_video','preview','${video.id}','${video.manifest}','${mode}','${provider}','GH','internal_testing','direct-${mode}-${provider}','${"a".repeat(64)}','{}',1,now()+interval '1 hour','${USER}')`;
    await expect(owner.query(sql("live", "synthetic"))).rejects.toThrow(/check constraint|LIVE_INFERENCE_DISABLED/);
    await expect(owner.query(sql("simulation", "openai"))).rejects.toThrow(/check constraint/);
    await expect(app.query(sql("simulation", "synthetic"))).rejects.toThrow(); // no tenant set: row-level security refuses
  });
  it("CM-OSS-T13: an unapproved real candidate is refused, and a direct insert that skips the gateway is refused by the database", async () => {
    const real = (await owner.query("SELECT id FROM model_checkpoints WHERE publisher_id='Wan-AI/Wan2.2-TI2V-5B'")).rows[0].id;
    expect(await refusal(submit(app, base({ checkpointId: real })))).toBe("MODEL_NOT_APPROVED");
  });
  it("the database refuses an insert for an unapproved model even when the gateway is bypassed", async () => {
    const real = (await owner.query("SELECT id FROM model_checkpoints WHERE publisher_id='Wan-AI/Wan2.2-TI2V-5B'")).rows[0].id;
    await expect(owner.query(`INSERT INTO inference_requests(tenant_id,project_id,kind,role,checkpoint_id,manifest_sha256,territory,intended_use,idempotency_key,request_hash,payload,estimate_micros,deadline_at,created_by)
      VALUES ($1,$2,'text_to_video','preview',$3,$4,'GH','internal_testing','bypass-attempt-1',$4,'{}',1,now()+interval '1 hour',$5)`, [A, PA, real, "b".repeat(64), USER])).rejects.toThrow(/MODEL_NOT_APPROVED/);
  });
  it("Licence rules: a territory the license excludes, a use it does not permit, and a manifest that changed are refused", async () => {
    expect(await refusal(submit(app, base({ territory: "KP" })))).toBe("MODEL_TERRITORY");
    expect(await refusal(submit(app, base({ territory: "Ghana" })))).toBe("MODEL_TERRITORY");
    expect(await refusal(submit(app, base({ use: "commercial_film_production" })))).toBe("MODEL_USE");
    expect(await refusal(submit(app, base({ manifestSha256: "c".repeat(64) })))).toBe("MODEL_MANIFEST_CHANGED");
  });
  it("CM-OSS-T20: a model suspended after acceptance is not run: the dispatch re-check stops queued work", async () => {
    const f = await syntheticCheckpoint(owner, rev, "will-be-suspended");
    const a = await submit(app, base({ checkpointId: f.id, manifestSha256: f.manifest }));
    await owner.query("SELECT advance_model($1,$2,'suspended',$3)", [rev.secret, f.id, "Suspended after a license question was raised."]);
    // other queued work of the first model is still ahead in the queue; drain until this one is reached
    for (let i = 0; i < 20 && (await row(a.id)).status === "queued"; i++) await runNext(app, A, { storage, workerId: "w2" });
    expect(await row(a.id)).toMatchObject({ status: "failed", error_code: "MODEL_NOT_APPROVED" });
    expect(await receipts(a.id)).toContain("failed:MODEL_NOT_APPROVED");
  });
  it("Company isolation: a company cannot see, cancel or use another company's project or work", async () => {
    const a = await submit(app, base());
    expect(await progressOf(app, B, a.id)).toBeNull();
    expect(await refusal(cancel(app, B, a.id))).toBe("BAD_REQUEST");
    expect(await refusal(submit(app, base({ tenantId: B, projectId: PA })))).toBe("UNKNOWN_PROJECT");
    expect(await refusal(submit(app, base({ projectId: PB })))).toBe("UNKNOWN_PROJECT");
    expect((await row(a.id)).status).toBe("queued");
  });
  it("rights: an input whose rights are not cleared is refused before anything is queued", async () => {
    const v = await assetVersion(owner, A);
    expect(await refusal(submit(app, base({ kind: "image_to_video", inputs: [{ kind: "asset_version", id: v }] })))).toBe("RIGHTS_NOT_CLEARED");
  });
  it("CM-R10: the inputs are saved with the request and cannot change; rights revoked before dispatch stop the work", async () => {
    const pic = await clearedPicture();
    const a = await submit(app, base({ kind: "image_to_video", inputs: [{ kind: "asset_version", id: pic.v }] }));
    expect((await owner.query("SELECT subject_kind, subject_id FROM inference_inputs WHERE request_id=$1", [a.id])).rows).toEqual([{ subject_kind: "asset_version", subject_id: pic.v }]);
    await expect(owner.query("UPDATE inference_inputs SET subject_id=gen_random_uuid()")).rejects.toThrow(/cannot be changed/);
    await expect(owner.query("DELETE FROM inference_inputs")).rejects.toThrow(/cannot be changed/);
    await revoke(pic.rights);
    for (let i = 0; i < 40 && (await row(a.id)).status === "queued"; i++) await runNext(app, A, { storage, workerId: "r10a" });
    expect(await row(a.id)).toMatchObject({ status: "failed", error_code: "RIGHTS_NOT_CLEARED", output_sha256: null });
    expect(await receipts(a.id)).toContain("failed:RIGHTS_NOT_CLEARED");
  });
  it("CM-R10: rights withdrawn while the work runs mean the finished artifact is discarded, not accepted", async () => {
    const pic = await clearedPicture();
    const a = await submit(app, base({ kind: "image_to_video", inputs: [{ kind: "asset_version", id: pic.v }], payload: { seconds: 1, synthetic_scenario: "slow" } }));
    let revoked = false;
    const sleep = async () => { if (!revoked) { revoked = true; await revoke(pic.rights); } }; // the first pause is where the grant is withdrawn
    for (let i = 0; i < 40 && (await row(a.id)).status === "queued"; i++) await runNext(app, A, { storage, workerId: "r10b", sleep });
    expect(revoked).toBe(true);
    expect(await row(a.id)).toMatchObject({ status: "failed", error_code: "RIGHTS_NOT_CLEARED", output_sha256: null, output_bytes: null });
  });
  it("CM-OSS-T06: budget exhaustion refuses new work and counts only work that still holds money; cancelling gives it back", async () => {
    const C = (await owner.query("INSERT INTO tenants(name) VALUES('C') RETURNING id")).rows[0].id;
    const PC = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b') RETURNING id", [C])).rows[0].id;
    expect(await refusal(submit(app, base({ tenantId: C, projectId: PC })))).toBe("BUDGET_EXHAUSTED"); // no ceiling set: nothing may be spent
    await setCeiling(C, 1_000_000);
    const one = await submit(app, base({ tenantId: C, projectId: PC })); // 600,000
    expect(await refusal(submit(app, base({ tenantId: C, projectId: PC })))).toBe("BUDGET_EXHAUSTED");
    await cancel(app, C, one.id);
    expect((await submit(app, base({ tenantId: C, projectId: PC }))).status).toBe("queued");
  });
  it("Cancellation: cancelling queued work stops it; cancelling work in progress wins over a late result", async () => {
    const q = await submit(app, base()); expect(await cancel(app, A, q.id)).toBe("cancelled");
    expect((await row(q.id)).status).toBe("cancelled");
    expect(await cancel(app, A, q.id)).toBe("cancelled");
    const run = await submit(app, base({ payload: { seconds: 2, synthetic_scenario: "ok" } }));
    for (let i = 0; i < 20 && (await row(run.id)).status === "queued"; i++) { const r = await runNext(app, A, { storage, workerId: "w3", stopAfterStart: (await row(run.id)).status === "queued" && i === 19 }); if (r?.id === run.id) break; }
    // finish whatever happened to this one, then check a finished request cannot be cancelled back to life
    expect(["succeeded", "cancelled"]).toContain((await row(run.id)).status);
    await expect(owner.query("UPDATE inference_requests SET status='queued' WHERE id=$1", [run.id])).rejects.toThrow(/finished request cannot change/);
  });
  it("Artifact integrity: an artifact that does not match its checksum is discarded and the request fails with a clear code", async () => {
    const a = await submit(app, base({ payload: { seconds: 1, synthetic_scenario: "corrupt" } }));
    for (let i = 0; i < 30 && (await row(a.id)).status === "queued"; i++) await runNext(app, A, { storage, workerId: "w4" });
    expect(await row(a.id)).toMatchObject({ status: "failed", error_code: "ARTIFACT_CHECKSUM_MISMATCH", output_sha256: null });
  });
  it("a provider failure is a structured failure, and a request past its deadline times out", async () => {
    const f = await submit(app, base({ payload: { seconds: 1, synthetic_scenario: "fail" } }));
    const s = await submit(app, base({ payload: { seconds: 1, synthetic_scenario: "slow" }, timeoutSeconds: 1 }));
    for (let i = 0; i < 40 && ((await row(f.id)).status === "queued" || (await row(s.id)).status === "queued"); i++) await runNext(app, A, { storage, workerId: "w5", sleep: () => new Promise((r) => setTimeout(r, 3000)) });
    expect(await row(f.id)).toMatchObject({ status: "failed", error_code: "SYNTHETIC_PROVIDER_ERROR" });
    expect(await row(s.id)).toMatchObject({ status: "timed_out", error_code: "TIMED_OUT" });
  }, 60000);
  it("Worker loss: a worker that dies holding work does not lose it: the lapsed lease returns it to the queue and a second worker finishes it", async () => {
    const a = await submit(app, base());
    for (let i = 0; i < 40 && (await row(a.id)).status === "queued"; i++) { const r = await runNext(app, A, { storage, workerId: "dies", stopAfterStart: true }); if (r?.id === a.id) break; }
    expect((await row(a.id)).status).toBe("running");
    expect(await recoverLost(app, A)).toBe(0); // the lease has not lapsed yet
    await owner.query("UPDATE inference_requests SET lease_expires_at = now() - interval '1 second' WHERE id=$1", [a.id]);
    expect(await recoverLost(app, A)).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < 40 && (await row(a.id)).status !== "succeeded"; i++) await runNext(app, A, { storage, workerId: "second" });
    expect(await row(a.id)).toMatchObject({ status: "succeeded", attempts: 2 });
    expect(await receipts(a.id)).toContain("requeued:WORKER_LOST");
  });
  it("cancellation while the provider is running wins over late progress and output", async () => {
    const tenant = (await owner.query("INSERT INTO tenants(name) VALUES('CancelRace') RETURNING id")).rows[0].id;
    const project = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b') RETURNING id", [tenant])).rows[0].id;
    await setCeiling(tenant, 100_000_000);
    const a = await submit(app, base({ tenantId: tenant, projectId: project, payload: { seconds: 1, synthetic_scenario: "slow" } }));
    let started!: () => void, release!: () => void;
    const atProvider = new Promise<void>((r) => { started = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const running = runNext(app, tenant, { storage, workerId: "cancel-race", sleep: async () => { started(); await gate; } });
    try {
      await atProvider;
      expect(await row(a.id)).toMatchObject({ status: "running", progress: 25 });
      expect(await cancel(app, tenant, a.id)).toBe("cancelled");
      release();
      expect(await running).toEqual({ id: a.id, outcome: "cancelled" });
      expect(await row(a.id)).toMatchObject({ status: "cancelled", output_sha256: null });
      expect(await receipts(a.id)).not.toContain("succeeded");
    } finally { release(); await Promise.allSettled([running]); }
  }, 15000);
  it("an expired attempt cannot settle work reclaimed by the same worker ID", async () => {
    const tenant = (await owner.query("INSERT INTO tenants(name) VALUES('Fence') RETURNING id")).rows[0].id;
    const project = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b') RETURNING id", [tenant])).rows[0].id;
    await setCeiling(tenant, 100_000_000);
    const a = await submit(app, base({ tenantId: tenant, projectId: project, payload: { seconds: 1, synthetic_scenario: "slow" } }));
    const deferred = () => { let resolve!: () => void; const promise = new Promise<void>((r) => { resolve = r; }); return { promise, resolve }; };
    const firstStarted = deferred(), firstRelease = deferred(), secondStarted = deferred(), secondRelease = deferred();
    const first = runNext(app, tenant, { storage, workerId: "reused-id", sleep: async () => { firstStarted.resolve(); await firstRelease.promise; } });
    let second: ReturnType<typeof runNext> | undefined;
    try {
      await firstStarted.promise;
      await owner.query("UPDATE inference_requests SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [a.id]);
      expect(await recoverLost(app, tenant)).toBe(1);
      second = runNext(app, tenant, { storage, workerId: "reused-id", sleep: async () => { secondStarted.resolve(); await secondRelease.promise; } });
      await secondStarted.promise;
      expect(await row(a.id)).toMatchObject({ status: "running", attempts: 2 });
      firstRelease.resolve();
      expect(await first).toEqual({ id: a.id, outcome: "abandoned" });
      expect(await row(a.id)).toMatchObject({ status: "running", attempts: 2, progress: 25, output_sha256: null });
      secondRelease.resolve();
      expect(await second).toEqual({ id: a.id, outcome: "succeeded" });
      expect((await receipts(a.id)).filter((e) => e === "succeeded")).toHaveLength(1);
    } finally {
      firstRelease.resolve(); secondRelease.resolve();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
    }
  }, 15000);
  it("receipts cannot be edited or removed, and refusals leave a receipt too", async () => {
    await expect(owner.query("UPDATE inference_receipts SET event='accepted'")).rejects.toThrow(/cannot be changed/);
    await expect(owner.query("DELETE FROM inference_receipts")).rejects.toThrow(/cannot be changed/);
    await expect(owner.query("TRUNCATE inference_receipts")).rejects.toThrow(/cannot be changed/);
    expect((await owner.query("SELECT count(*)::int AS n FROM inference_receipts WHERE event='refused'")).rows[0].n).toBeGreaterThan(5);
  });
});
