import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { FsStorage } from "../src/storage";
import { registerWorker } from "../src/inference/gateway";
import { createPool } from "../../../packages/db/src/pool";
import { APP_URL } from "../../../packages/db/test/helpers";

// CM-R34: liveness, readiness and capacity are separate questions, need no sign-in, and say nothing about companies or workers.
let owner: any, app: any, A: string;
beforeAll(async () => { ({ owner, app } = await freshDb()); A = (await owner.query("INSERT INTO tenants(name) VALUES('Secret Studio Ltd') RETURNING id")).rows[0].id; }, 60000);
afterAll(async () => { await owner?.end(); await app?.end(); });
const dir = () => mkdtempSync(join(tmpdir(), "cm-health-"));

describe("health contract", () => {
  it("liveness never asks the database, so a database outage cannot restart the API", async () => {
    const dead = createPool("postgres://cinemind_app@127.0.0.1:1/none");
    const s = await buildServer({ pool: dead, storage: new FsStorage(dir()) });
    expect((await s.inject({ method: "GET", url: "/v1/health/live" })).json()).toEqual({ ok: true });
    const r = await s.inject({ method: "GET", url: "/v1/health/ready" });
    expect(r.statusCode).toBe(503); expect(r.json().checks.database).toBe("down");
    await s.close(); await dead.end().catch(() => undefined);
  });
  it("readiness needs the database and the storage, and answers without a sign-in", async () => {
    const s = await buildServer({ pool: app, storage: new FsStorage(dir()) });
    const ok = await s.inject({ method: "GET", url: "/v1/health/ready" });
    expect(ok.statusCode).toBe(200); expect(ok.json().checks).toMatchObject({ database: "up", storage: "up" });
    expect((await s.inject({ method: "GET", url: "/v1/health" })).statusCode).toBe(200);        // the old address still answers the same way
    await s.close();
    const broken = await buildServer({ pool: app, storage: { ready: async () => { throw new Error("bucket unreachable"); } } as never });
    const r = await broken.inject({ method: "GET", url: "/v1/health/ready" });
    expect(r.statusCode).toBe(503); expect(r.json().checks).toMatchObject({ database: "up", storage: "down" });
    expect(r.body).not.toMatch(/bucket unreachable/);                                           // the reason stays in the logs, not in a public answer
    await broken.close();
  });
  it("readiness is down when isolation is required and unavailable", async () => {
    const before = { r: process.env.CM_REQUIRE_EGRESS_ISOLATION, o: process.env.CM_EGRESS_ISOLATION };
    process.env.CM_REQUIRE_EGRESS_ISOLATION = "1"; process.env.CM_EGRESS_ISOLATION = "off";
    try {
      vi.resetModules();                                                                       // the isolation probe is remembered per process; start from a clean one
      const fresh = await import("../src/server");
      const s = await fresh.buildServer({ pool: app, storage: new FsStorage(dir()) });
      const r = await s.inject({ method: "GET", url: "/v1/health/ready" });
      expect(r.statusCode).toBe(503); expect(r.json().checks.media_isolation).toBe("down"); await s.close();
    } finally { for (const [k, v] of [["CM_REQUIRE_EGRESS_ISOLATION", before.r], ["CM_EGRESS_ISOLATION", before.o]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  });
  it("capacity reports stalled only when work has waited and no worker is alive, and leaks nothing", async () => {
    const s = await buildServer({ pool: app, storage: new FsStorage(dir()) });
    const raw = async () => s.inject({ method: "GET", url: "/v1/health/capacity" });
    // the answer also carries one word about the background jobs (ok, failing, overdue or not_running); it is checked here and set aside, so the rest is compared as before
    const get = async () => { const r = await raw(); const j = r.json() as { status: string; housekeeping?: string }; expect(["ok", "failing", "overdue", "not_running"]).toContain(j.housekeeping); const { housekeeping: _h, ...rest } = j; return { statusCode: r.statusCode, body: JSON.stringify(rest), json: () => rest }; };
    expect((await get()).json()).toEqual({ status: "idle_or_ok" });
    await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'p')", [A]);
    const P = (await owner.query("SELECT id FROM projects WHERE tenant_id=$1", [A])).rows[0].id;
    await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000)", [A]);
    const { reviewers, syntheticCheckpoint } = await import("../../../packages/db/test/registry-fixture");
    const { reviewer } = await reviewers(owner); const ck = await syntheticCheckpoint(owner, reviewer, "health-wan", { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
    const { submit } = await import("../src/inference/gateway");
    await submit(app, { tenantId: A, principalId: "00000000-0000-0000-0000-0000000000a1", projectId: P, kind: "text_to_video", role: "preview", checkpointId: ck.id, manifestSha256: ck.manifest, mode: "simulation", territory: "GH", use: "internal_testing", idempotencyKey: "health-0001-aaaa", payload: { seconds: 1 } });
    expect((await get()).json()).toEqual({ status: "idle_or_ok" });                              // work is new: not yet "waiting"
    await owner.query("UPDATE inference_requests SET created_at = now() - interval '2 minutes'");
    const stalled = await get(); expect(stalled.statusCode).toBe(503); expect(stalled.json()).toEqual({ status: "stalled" });
    await registerWorker(app, A, "cap");
    const ok = await get(); expect(ok.statusCode).toBe(200); expect(ok.json()).toEqual({ status: "ok" });
    for (const body of [stalled.body, ok.body, (await s.inject({ method: "GET", url: "/v1/health/ready" })).body]) { expect(body).not.toMatch(/Secret Studio|cap#|tenant|worker_id/i); }
    await s.close();
  });
});
