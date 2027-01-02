import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint, type Fixture } from "../../../packages/db/test/registry-fixture";
import { FsStorage } from "../src/storage";
import { buildServer } from "../src/server";
import { submit, cancel, suspendInference, type Submission } from "../src/inference/gateway";
import { issueWorkerToken, keysFrom } from "../src/inference/worker-auth";
import { Housekeeping, housekeepingStatus, MAX_BACKOFF_SECONDS } from "../src/inference/housekeeping";

// CM-009A (CM-R48): the two housekeeping jobs run by the application itself. These tests use the real database, two or more supervisors at once, and
// supervisors that are interrupted, slow or failing. Nothing here proves how a hosted deployment is scheduled; it proves the jobs cannot run twice at once,
// cannot be silently dead, and recover when a holder disappears.
const root = mkdtempSync(join(tmpdir(), "cm-hk-"));
const store = new FsStorage(root);
const USER = "00000000-0000-0000-0000-0000000000a1";
let owner: pg.Pool, app: pg.Pool, A: string, B: string, PA: string, video: Fixture, n = 0;
const keys = keysFrom(`h1:${randomBytes(32).toString("hex")}`)!;
const quiet = () => undefined;
const make = (o: ConstructorParameters<typeof Housekeeping>[2] = {}, storage: typeof store | null = store) => new Housekeeping(app, storage ?? undefined, { log: quiet, intervals: { sweep_uploads: 5, escalate_cancellations: 5 }, ...o });
const due = async () => { await owner.query("UPDATE housekeeping_jobs SET next_run_at = clock_timestamp() - interval '1 second', lease_holder = NULL, lease_until = NULL"); };
const runs = async (job?: string) => (await owner.query("SELECT * FROM housekeeping_runs WHERE ($1::text IS NULL OR job=$1) ORDER BY id", [job ?? null])).rows;
const jobRow = async (job: string) => (await owner.query("SELECT * FROM housekeeping_jobs WHERE job=$1", [job])).rows[0];
const sub = (): Submission => ({ tenantId: A, principalId: USER, projectId: PA, kind: "text_to_video", role: "preview", checkpointId: video.id, manifestSha256: video.manifest, mode: "simulation", territory: "GH", use: "internal_testing", idempotencyKey: `hk-${++n}-${randomBytes(4).toString("hex")}`, payload: { seconds: 1 } });
async function expiredUpload(tenant: string, requestId: string) {
  const id = (await owner.query("INSERT INTO worker_uploads(tenant_id, request_id, attempt, worker_id, mime, bytes, issued_at, expires_at) VALUES ($1,$2,1,'w#00000000','video/mp4',10, clock_timestamp() - interval '10 minutes', clock_timestamp() - interval '5 minutes') RETURNING id", [tenant, requestId])).rows[0].id as string;
  await store.putBytes(`tenant/${tenant}/${id}`, Buffer.from("temporary"));
  return id;
}
const exists = async (key: string) => (await store.head(key)) !== null;

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  app.on("error", () => undefined);
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  PA = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'p') RETURNING id", [A])).rows[0].id;
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000), ($2, 1000000000)", [A, B]);
  await owner.query("SELECT provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
  const { reviewer } = await reviewers(owner);
  video = await syntheticCheckpoint(owner, reviewer, "hk-video", { family: "wan", role: "preview", modes: ["text_to_video", "text"], vram: 12 });
}, 90000);
beforeEach(async () => {
  for (const t of [A, B]) for (const r of (await owner.query("SELECT id FROM inference_requests WHERE tenant_id=$1 AND status IN ('queued','running','quarantined')", [t])).rows) await cancel(app, t, r.id).catch(() => undefined);
  await owner.query("DELETE FROM housekeeping_runs"); await owner.query("DELETE FROM housekeeping_jobs"); });
afterAll(async () => { await owner.end(); await app.end(); });

describe("CM-R48: the two jobs are supervised", () => {
  it("before anything has run, the status says so instead of claiming health", async () => {
    expect((await housekeepingStatus(app)).verdict).toBe("not_running");
    await make().prepare();
    const s = await housekeepingStatus(app);
    expect(s.jobs.map((j) => [j.job, j.interval_seconds, j.last_success_at])).toEqual([["escalate_cancellations", 5, null], ["sweep_uploads", 5, null]]);
  });

  it("the default intervals are 60 seconds for the sweep and 15 for escalation, and an out-of-range setting is held to what is allowed", async () => {
    const h = new Housekeeping(app, store, { log: quiet }); await h.prepare();
    expect((await jobRow("sweep_uploads")).interval_seconds).toBe(60); expect((await jobRow("escalate_cancellations")).interval_seconds).toBe(15);
    await new Housekeeping(app, store, { log: quiet, intervals: { sweep_uploads: 1, escalate_cancellations: 999999 } }).prepare();
    expect((await jobRow("sweep_uploads")).interval_seconds).toBe(5); expect((await jobRow("escalate_cancellations")).interval_seconds).toBe(3600);
  });

  it("three supervisors started at the same moment run each job exactly once per period", async () => {
    const hs = [make(), make(), make()]; await hs[0]!.prepare();
    const out = (await Promise.all(hs.map((h) => h.runDue()))).flat();
    expect(out.filter((r) => r.ran && r.job === "sweep_uploads")).toHaveLength(1);
    expect(out.filter((r) => r.ran && r.job === "escalate_cancellations")).toHaveLength(1);
    expect((await runs()).filter((r) => r.outcome === "ok")).toHaveLength(2);
    const again = (await Promise.all(hs.map((h) => h.runDue()))).flat();
    expect(again.some((r) => r.ran), "a second round inside the interval must not run again").toBe(false);
  });

  it("the sweep closes abandoned uploads in every company, removes their temporary objects, and leaves accepted objects and other work alone", async () => {
    const ra = (await submit(app, sub())).id as string;
    const rb = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'p') RETURNING id", [B])).rows[0].id as string;
    const idB = (await submit(app, { ...sub(), tenantId: B, projectId: rb })).id as string;
    const ua = await expiredUpload(A, ra), ub = await expiredUpload(B, idB);
    mkdirSync(join(root, `tenant/${B}/blobs`), { recursive: true }); writeFileSync(join(root, `tenant/${B}/blobs/${"a".repeat(64)}`), "accepted object");
    const h = make(); await h.prepare(); await h.runJob("sweep_uploads");
    expect((await owner.query("SELECT id, state FROM worker_uploads WHERE id = ANY($1) ORDER BY id", [[ua, ub]])).rows.every((r) => r.state === "abandoned")).toBe(true);
    expect(await exists(`tenant/${A}/${ua}`)).toBe(false); expect(await exists(`tenant/${B}/${ub}`)).toBe(false);
    expect(await exists(`tenant/${B}/blobs/${"a".repeat(64)}`)).toBe(true);
    const run = (await runs("sweep_uploads"))[0]!; expect(run).toMatchObject({ outcome: "ok", companies_failed: 0, items_handled: 2 }); expect(run.companies_visited).toBe(2);
    expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE event='upload_abandoned'")).rows[0].n).toBe(2);
  });

  it("an unacknowledged stop is escalated by the supervisor itself: cancelled, money still counted, worker out of service", async () => {
    const hs = make({ graceSeconds: 1 }); await hs.prepare();
    const t = await issueWorkerToken(app, keys, { tenantId: A, workerBaseId: "hk-esc", scopes: ["register", "heartbeat", "claim", "settle", "attest"], ttlSeconds: 600, issuedBy: "hk" });
    const srv = await buildServer({ pool: app, allowTestSessions: true, storage: store, workerApi: true, workerKeys: keys, housekeeping: false });
    let seq = 0; const post = async (p: string, b: Record<string, unknown> = {}) => (await srv.inject({ method: "POST", url: `/internal/worker/v1/${p}`, headers: { authorization: `Bearer ${t.token}` }, payload: { seq: ++seq, ...b } })).json();
    const id = (await submit(app, sub())).id as string;
    const identity = (await post("register")).identity; await post("capabilities", { identity, vram_gb: 48, kinds: ["text_to_video", "text"] });
    expect((await post("claim", { identity })).job.request_id).toBe(id);
    await suspendInference(app, A, USER, "drill");
    expect((await hs.runJob("escalate_cancellations")).outcome).toBe("ok");
    expect((await owner.query("SELECT status, cancel_requested_at IS NOT NULL AS asked FROM inference_requests WHERE id=$1", [id])).rows[0]).toMatchObject({ status: "running", asked: true });   // inside the grace period nothing is forced
    await owner.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp() - interval '10 seconds' WHERE id=$1", [id]); await due();
    await hs.runJob("escalate_cancellations");
    const r = (await owner.query("SELECT status, exposure_open FROM inference_requests WHERE id=$1", [id])).rows[0]; expect(r).toMatchObject({ status: "cancelled", exposure_open: true });
    expect((await owner.query("SELECT quarantined_at FROM worker_heartbeats WHERE worker_id=$1", [identity])).rows[0].quarantined_at).not.toBeNull();
    await srv.close();
  });

  it("a supervisor that dies holding the lease is replaced after the lease runs out, the dead run is marked abandoned, and the takeover is written down", async () => {
    await make().prepare();
    await owner.query("UPDATE housekeeping_jobs SET lease_holder='dead:1', lease_until = clock_timestamp() + interval '1500 milliseconds' WHERE job='sweep_uploads'");
    await owner.query("INSERT INTO housekeeping_runs(job, holder) VALUES ('sweep_uploads','dead:1')");
    const live = make();
    expect((await live.runJob("sweep_uploads")).ran, "must not run while the dead holder's lease is still valid").toBe(false);
    await new Promise((r) => setTimeout(r, 1700));
    expect((await live.runJob("sweep_uploads")).outcome).toBe("ok");
    const rs = await runs("sweep_uploads");
    expect(rs[0]!).toMatchObject({ holder: "dead:1", outcome: "abandoned" }); expect(rs[1]!).toMatchObject({ outcome: "ok", takeover: true });
  });

  it("a holder that stalls between two steps loses the job; it stops instead of repeating the work, and only the new holder's result is recorded", async () => {
    const slow = make({ leaseSeconds: 1, holder: "slow:1", beforeCompany: async (_j, i) => { if (i === 0) await new Promise((r) => setTimeout(r, 2500)); } });
    const fast = make({ holder: "fast:1" }); await slow.prepare();
    const first = slow.runJob("sweep_uploads");
    await new Promise((r) => setTimeout(r, 1800));
    expect((await fast.runJob("sweep_uploads")).outcome).toBe("ok");
    expect((await first).outcome).toBe("abandoned");
    const rs = await runs("sweep_uploads");
    expect(rs.filter((r) => r.holder === "slow:1")[0]).toMatchObject({ outcome: "abandoned", companies_visited: 1 });   // it woke, found it no longer held the job, and did nothing more
    expect(rs.filter((r) => r.outcome === "ok")).toHaveLength(1);
    const j = await jobRow("sweep_uploads"); expect(j.lease_holder).toBeNull(); expect(j.consecutive_failures).toBe(0);
  });

  it("failures back off and are bounded, three in a row raise the alert, and the next success clears it", async () => {
    const broken = make({}, null); await broken.prepare();
    const delays: number[] = [];
    for (let i = 0; i < 3; i++) {
      await due(); expect((await broken.runJob("sweep_uploads")).outcome).toBe("failed");
      delays.push(Number((await owner.query("SELECT extract(epoch from (next_run_at - clock_timestamp())) AS d FROM housekeeping_jobs WHERE job='sweep_uploads'")).rows[0].d));
    }
    expect(delays[1]!).toBeGreaterThan(delays[0]!); expect(delays[2]!).toBeGreaterThan(delays[1]!); expect(Math.max(...delays)).toBeLessThanOrEqual(MAX_BACKOFF_SECONDS);
    const s = await housekeepingStatus(app); expect(s.verdict).toBe("failing"); expect(s.jobs.find((j) => j.job === "sweep_uploads")).toMatchObject({ alert: true, consecutive_failures: 3 });
    expect(s.jobs.find((j) => j.job === "sweep_uploads")!.last_error).toMatch(/no storage/); expect(JSON.stringify(s)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);   // an alert names no company
    await owner.query("UPDATE housekeeping_jobs SET consecutive_failures = 40 WHERE job='sweep_uploads'"); await due(); await broken.runJob("sweep_uploads");
    expect(Number((await owner.query("SELECT extract(epoch from (next_run_at - clock_timestamp())) AS d FROM housekeeping_jobs WHERE job='sweep_uploads'")).rows[0].d)).toBeLessThanOrEqual(MAX_BACKOFF_SECONDS);
    await due(); expect((await make().runJob("sweep_uploads")).outcome).toBe("ok");
    expect((await jobRow("sweep_uploads")).consecutive_failures).toBe(0);
  });

  it("one company's trouble does not stop the others, and the run still reports failure", async () => {
    const seen: number[] = []; const h = make({ beforeCompany: async (_j, i) => { seen.push(i); if (i === 0) throw new Error("trouble for the first company"); } }); await h.prepare();
    expect((await h.runJob("escalate_cancellations")).outcome).toBe("failed");
    expect(seen).toEqual([0, 1]);
    expect((await runs("escalate_cancellations"))[0]).toMatchObject({ outcome: "failed", companies_visited: 2, companies_failed: 1 });
  });

  it("a company that takes too long is cut off and counted as failed, not waited for forever", async () => {
    const h = make({ perCompanyMs: 100, beforeCompany: async (_j, i) => { if (i === 0) await new Promise((r) => setTimeout(r, 400)); } }); await h.prepare();
    const t0 = Date.now(); expect((await h.runJob("escalate_cancellations")).outcome).toBe("failed"); expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("start and stop: it runs by itself, stop waits for the run in hand, hands the lease back, and a later start carries on from the saved state", async () => {
    const h = make({ tickMs: 30, holder: "life:1", }); h.start();
    const until = async (f: () => Promise<boolean>) => { for (let i = 0; i < 200; i++) { if (await f()) return; await new Promise((r) => setTimeout(r, 50)); } throw new Error("timed out"); };
    await until(async () => (await runs()).filter((r) => r.outcome === "ok").length >= 2);
    await h.stop();
    const j = await jobRow("sweep_uploads"); expect(j.lease_holder).toBeNull(); expect(j.last_success_at).not.toBeNull();
    expect((await runs()).filter((r) => r.outcome === "running")).toHaveLength(0);
    const before = (await runs()).length; await new Promise((r) => setTimeout(r, 200)); expect((await runs()).length, "nothing runs after stop").toBe(before);
    const stamp = j.last_success_at.getTime();
    await due(); const h2 = make({ tickMs: 30, holder: "life:2" }); h2.start(); await until(async () => (await runs()).some((r) => r.holder === "life:2" && r.outcome === "ok")); await h2.stop();
    expect((await jobRow("sweep_uploads")).last_success_at.getTime()).toBeGreaterThan(stamp);
  }, 30000);

  it("the real server starts them, reports them on the capacity answer without naming a company, and closing the server stops them", async () => {
    const srv = await buildServer({ pool: app, allowTestSessions: true, storage: store, housekeeping: { log: quiet, tickMs: 30, intervals: { sweep_uploads: 5, escalate_cancellations: 5 } } });
    let body: any = {};
    for (let i = 0; i < 100; i++) { body = (await srv.inject({ method: "GET", url: "/v1/health/capacity" })).json(); if (body.housekeeping === "ok") break; await new Promise((r) => setTimeout(r, 50)); }
    expect(body.housekeeping).toBe("ok"); expect(Object.keys(body).sort()).toEqual(["housekeeping", "status"]);
    await srv.close();
    const j = await jobRow("sweep_uploads"); expect(j.lease_holder).toBeNull();
  });
});
