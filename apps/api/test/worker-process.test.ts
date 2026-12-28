import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb, APP_URL } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint } from "../../../packages/db/test/registry-fixture";
import { submit, recoverLost } from "../src/inference/gateway";

// A real OS process is started, killed with SIGKILL while it holds a request, and a second real process finishes the work.
// This is process termination, not a simulated "abandon". It does not prove recovery from a lost machine or a Railway restart.
let owner: pg.Pool, app: pg.Pool, A: string, P: string, ck: { id: string; manifest: string };
const dir = mkdtempSync(join(tmpdir(), "cm-worker-proc-"));
const USER = "00000000-0000-0000-0000-0000000000a1";
const kids: ChildProcess[] = [];
const start = (id: string, extra: Record<string, string> = {}) => {
  const p = spawn("node_modules/.bin/tsx", ["apps/api/src/inference/worker-main.ts"], { env: { PATH: process.env.PATH!, DATABASE_URL: APP_URL, TENANT_ID: A, WORKER_ID: id, STORAGE_DIR: dir, LEASE_SECONDS: "5", ...extra }, stdio: ["ignore", "pipe", "pipe"] });
  const log: string[] = []; p.stdout!.on("data", (d) => log.push(String(d))); p.stderr!.on("data", (d) => log.push(String(d)));
  kids.push(p); return Object.assign(p, { log });
};
const row = async (id: string) => (await owner.query("SELECT status, lease_owner, attempts, output_sha256, output_key FROM inference_requests WHERE id=$1", [id])).rows[0];
const until = async (f: () => Promise<boolean>, ms = 30000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return; await new Promise((r) => setTimeout(r, 150)); } throw new Error("timed out waiting"); };
const exited = (p: ChildProcess) => new Promise<{ code: number | null; signal: string | null }>((r) => p.once("exit", (code, signal) => r({ code, signal })));

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  P = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'p') RETURNING id", [A])).rows[0].id;
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000)", [A]);
  await owner.query("SELECT provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
  const { reviewer } = await reviewers(owner);
  ck = await syntheticCheckpoint(owner, reviewer, "proc-wan", { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
}, 60000);
afterAll(async () => { for (const k of kids) if (k.exitCode === null) k.kill("SIGKILL"); await owner.end(); await app.end(); });

describe("a real worker process is killed and the work is recovered", () => {
  it("SIGKILL while a request is running leaves it leased; after the lease lapses another process finishes it exactly once", async () => {
    const r = await submit(app, { tenantId: A, principalId: USER, projectId: P, kind: "text_to_video", role: "preview", checkpointId: ck.id, manifestSha256: ck.manifest, mode: "simulation",
      territory: "GH", use: "internal_testing", idempotencyKey: "proc-kill-0001", payload: { seconds: 1, synthetic_scenario: "slow" } });
    const first = start("proc-1"); const gone = exited(first);
    await until(async () => (await row(r.id)).status === "running"); // the process really has the request
    expect((await row(r.id)).lease_owner).toBe("proc-1");
    const pid = first.pid!; first.kill("SIGKILL");
    expect(await gone).toEqual({ code: null, signal: "SIGKILL" });
    expect(() => process.kill(pid, 0)).toThrow(); // the process is gone, not just quiet
    expect(await row(r.id)).toMatchObject({ status: "running", lease_owner: "proc-1", output_sha256: null }); // nothing was saved, nothing was lost
    await until(async () => (await recoverLost(app, A)) === 1, 15000); // after the 5 second lease
    expect(await row(r.id)).toMatchObject({ status: "queued", lease_owner: null, attempts: 1 });
    const second = start("proc-2", { CM_WORKER_FAST: "1" });
    await until(async () => (await row(r.id)).status === "succeeded");
    const done = await row(r.id);
    expect(done).toMatchObject({ attempts: 2 }); expect(done.output_key).toMatch(/blobs\/[0-9a-f]{64}$/);
    second.kill("SIGTERM"); await exited(second);
    expect((await owner.query("SELECT count(*)::int AS n FROM inference_receipts WHERE request_id=$1 AND event='succeeded'", [r.id])).rows[0].n).toBe(1);
    expect((await owner.query("SELECT count(*)::int AS n FROM gpu_reservations WHERE state='held'")).rows[0].n).toBe(0);
    expect((await owner.query("SELECT count(*)::int AS n FROM gpu_reservations WHERE request_id=$1", [r.id])).rows[0].n).toBe(2); // one per attempt
  }, 90000);
});
