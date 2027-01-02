import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint } from "../../../packages/db/test/registry-fixture";
import { withTenant } from "../../../packages/db/src/withTenant";
import { FsStorage } from "../src/storage";
import { submit, runNext, recoverLost, registerWorker, heartbeat, workerStatus, confirmTermination } from "../src/inference/gateway";
import { backoffMs } from "../src/inference/backoff";

// CM-R32, CM-R33 and CM-R35 at the database: worker incarnations, quarantine of work that may still be running, and bounded backoff.
let owner: pg.Pool, app: pg.Pool, A: string, P: string, ck: { id: string; manifest: string };
const store = new FsStorage(mkdtempSync(join(tmpdir(), "cm-ident-")));
const USER = "00000000-0000-0000-0000-0000000000a1";
const req = (key: string, slow = true) => submit(app, { tenantId: A, principalId: USER, projectId: P, kind: "text_to_video", role: "preview", checkpointId: ck.id, manifestSha256: ck.manifest, mode: "simulation", territory: "GH", use: "internal_testing", idempotencyKey: key, payload: { seconds: 1, ...(slow ? { synthetic_scenario: "slow" } : {}) } });
const row = async (id: string) => (await owner.query("SELECT status, lease_owner, attempts, exposure_open, output_sha256 FROM inference_requests WHERE id=$1", [id])).rows[0];
const held = async (id: string) => (await owner.query("SELECT count(*)::int n FROM gpu_reservations WHERE request_id=$1 AND state='held'", [id])).rows[0].n;
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  P = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'p') RETURNING id", [A])).rows[0].id;
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000)", [A]);
  await owner.query("SELECT provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
  const { reviewer } = await reviewers(owner);
  ck = await syntheticCheckpoint(owner, reviewer, "ident-wan", { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
}, 60000);
afterAll(async () => { await owner?.end(); await app?.end(); });

describe("CM-R32 worker incarnations", () => {
  it("gives a restarted worker with the same name a new identity, and the old one can no longer pulse", async () => {
    const old = await registerWorker(app, A, "dup"); const fresh = await registerWorker(app, A, "dup");
    expect(old).not.toBe(fresh); expect(old).toMatch(/^dup#/);
    expect(await heartbeat(app, A, fresh)).toBe(true);
    expect(await heartbeat(app, A, old)).toBe(false);                      // superseded: told to stop
    expect(await heartbeat(app, A, "dup#never-registered")).toBe(false);   // an identity nobody registered cannot pulse into existence
    const st = await workerStatus(app, A);
    expect(st.workers.find((w) => w.worker_id === old)).toMatchObject({ superseded: true, stale: true });
    expect(st.workers.find((w) => w.worker_id === fresh)).toMatchObject({ superseded: false, stale: false });
  });
  it("a late result from a superseded incarnation is refused: the work was recovered and finished by its replacement", async () => {
    const r = await req("ident-late-0001");
    const oldId = await registerWorker(app, A, "late");
    // The old incarnation takes the work and stalls (stopAfterStart leaves it leased and running).
    const took = await runNext(app, A, { storage: store, workerId: oldId, leaseSeconds: 300, stopAfterStart: true });
    expect(took, JSON.stringify(took)).toMatchObject({ id: r.id, outcome: "abandoned" });
    expect((await row(r.id)).lease_owner).toBe(oldId);
    const newId = await registerWorker(app, A, "late");                   // replacement starts; the old one is superseded at once
    expect(await recoverLost(app, A)).toBe(1);                            // no need to wait out the 300 second lease
    expect((await row(r.id)).status).toBe("queued");
    const done = await runNext(app, A, { storage: store, workerId: newId, sleep: async () => undefined });
    expect(done).toMatchObject({ id: r.id, outcome: "succeeded" });
    // The old process wakes up and tries to deliver: it cannot, under its own name or the new one's.
    const late = await runNext(app, A, { storage: store, workerId: oldId, sleep: async () => undefined });
    expect(late).toBeNull();
    const fin = await row(r.id); expect(fin.status).toBe("succeeded");
    const starts = (await owner.query("SELECT detail->>'worker' w FROM inference_receipts WHERE request_id=$1 AND event='started' ORDER BY created_at", [r.id])).rows.map((x) => x.w);
    expect(starts).toEqual([oldId, newId]);                                 // two attempts, by two different identities, one success
    expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE request_id=$1 AND event='succeeded'", [r.id])).rows[0].n).toBe(1);
  });
});

describe("CM-R33 lost contact is not proof that computation stopped", () => {
  it("synthetic work is requeued with its evidence recorded, and the GPU is released", async () => {
    const r = await req("ident-syn-0001"); const w = await registerWorker(app, A, "syn");
    await runNext(app, A, { storage: store, workerId: w, leaseSeconds: 300, stopAfterStart: true });
    await owner.query("UPDATE worker_heartbeats SET last_seen_at = now() - interval '1 minute' WHERE worker_id=$1", [w]);
    expect(await recoverLost(app, A)).toBe(1);
    expect(await row(r.id)).toMatchObject({ status: "queued", lease_owner: null }); expect(await held(r.id)).toBe(0);
    expect((await owner.query("SELECT kind FROM termination_evidence WHERE request_id=$1", [r.id])).rows).toEqual([{ kind: "synthetic_fenced" }]);
    await runNext(app, A, { storage: store, workerId: await registerWorker(app, A, "syn2"), sleep: async () => undefined });
    expect((await row(r.id)).status).toBe("succeeded");
  });
  it("work that is not synthetic is quarantined: GPU stays held, money stays committed, and only evidence releases it", async () => {
    // The schema today forbids any provider but synthetic. To test the rule that will matter when one exists, the test database's own constraints are
    // relaxed here by its owner; nothing outside this test database changes.
    await owner.query("ALTER TABLE inference_requests DROP CONSTRAINT inference_requests_provider_check");
    const r = await req("ident-live-0001"); const w = await registerWorker(app, A, "live");
    await runNext(app, A, { storage: store, workerId: w, leaseSeconds: 300, stopAfterStart: true });
    await owner.query("ALTER TABLE inference_requests DISABLE TRIGGER USER"); await owner.query("UPDATE inference_requests SET provider='pretend_live' WHERE id=$1", [r.id]); await owner.query("ALTER TABLE inference_requests ENABLE TRIGGER USER");
    await owner.query("UPDATE worker_heartbeats SET last_seen_at = now() - interval '1 minute' WHERE worker_id=$1", [w]);
    expect(await recoverLost(app, A)).toBe(1);
    expect((await row(r.id)).status).toBe("quarantined"); expect(await held(r.id)).toBe(1);     // capacity not released
    const open = (await owner.query("SELECT coalesce(sum(estimate_micros),0)::bigint n FROM inference_requests WHERE tenant_id=$1 AND status IN ('queued','running','quarantined','succeeded')", [A])).rows[0].n;
    expect(Number(open)).toBeGreaterThan(0);                                                    // still counted against the ceiling
    // Nothing else can pull it out: not a direct update, not a second sweep, not the synthetic-only evidence kind.
    await expect(withTenant(app, A, (c) => c.query("UPDATE inference_requests SET status='queued', lease_owner=NULL WHERE id=$1", [r.id]))).rejects.toThrow(/QUARANTINED/);
    expect(await recoverLost(app, A)).toBe(0);
    await expect(withTenant(app, A, (c) => c.query("SELECT confirm_termination($1,'synthetic_fenced','x','')", [r.id]))).rejects.toThrow(/EVIDENCE_REFUSED/);
    await expect(withTenant(app, A, (c) => c.query("INSERT INTO termination_evidence(tenant_id, request_id, attempt, kind, recorded_by) VALUES ($1,$2,1,'synthetic_fenced','x')", [A, r.id]))).rejects.toThrow(/EVIDENCE_REFUSED/);
    expect((await row(r.id)).status).toBe("quarantined");
    // A person confirms the computation really stopped: now it is released, once.
    expect(await confirmTermination(app, A, r.id, "operator_attested", "ops@example.invalid", "node destroyed and checked")).toBe("queued");
    expect(await held(r.id)).toBe(0); expect((await row(r.id)).status).toBe("queued");
    await expect(confirmTermination(app, A, r.id, "operator_attested", "x", "")).rejects.toThrow(/NOT_QUARANTINED/);
    await expect(owner.query("DELETE FROM termination_evidence")).rejects.toThrow(/IMMUTABLE/);
  });
});

describe("CM-R35 bounded backoff", () => {
  it("grows, never exceeds the cap, and spreads retries", () => {
    const seq = [0, 1, 2, 3, 4, 5, 8, 20, 100].map((n) => backoffMs(n, { random: () => 1 }));
    expect(seq).toEqual([500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    expect(Math.max(...Array.from({ length: 200 }, () => backoffMs(50)))).toBeLessThanOrEqual(30000);
    expect(backoffMs(3, { random: () => 0 })).toBe(2000);                                       // jitter is at least half the ceiling
    expect(new Set(Array.from({ length: 50 }, () => backoffMs(6))).size).toBeGreaterThan(10);   // retries do not all land together
  });
});
