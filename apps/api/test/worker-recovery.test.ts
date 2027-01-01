import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, readdirSync, chownSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { migrate } from "../../../packages/db/src/migrate";
import { reviewers, syntheticCheckpoint } from "../../../packages/db/test/registry-fixture";
import { submit } from "../src/inference/gateway";

// CM-R35: a real worker process outlives a real database outage. The database it uses is a disposable PostgreSQL of its own, killed the hard way and
// started again; the worker must keep running, say that it is recovering, come back on its own, finish work submitted afterwards, stop politely when
// told to, and stand down when a newer copy of itself starts. It never touches the shared test database.
const bins = (process.env.PG_BIN ? [process.env.PG_BIN] : []).concat(existsSync("/usr/lib/postgresql") ? readdirSync("/usr/lib/postgresql").sort().reverse().map((v) => `/usr/lib/postgresql/${v}/bin`) : []);
const BIN = bins.find((b) => existsSync(join(b, "initdb")));
const required = process.env.CINEMIND_REQUIRE_PG_RECOVERY === "1";
const root = process.getuid?.() === 0;
const d = (BIN || required) ? describe : describe.skip;
if (!BIN && !required) console.warn("SKIPPED: PostgreSQL programs not found, so the worker recovery test did not run. That proves nothing about recovery.");

const PORT = 54400 + Math.floor(Math.random() * 50);
let dir = "", data = "", base = "", ownerUrl = "", appUrl = "";
const run = (cmd: string, args: string[]) => root ? execFileSync("su", ["postgres", "-c", [cmd, ...args].map((a) => `'${a}'`).join(" ")], { stdio: "pipe" }) : execFileSync(cmd, args, { stdio: "pipe" });
const start = () => run(join(BIN!, "pg_ctl"), ["-D", data, "-o", `-p ${PORT} -k ${dir}`, "-l", join(dir, "log"), "-w", "-t", "60", "start"]);
const pid = () => Number(readFileSync(join(data, "postmaster.pid"), "utf8").split("\n")[0]);
const crash = async () => {
  const p = pid(); process.kill(p, "SIGKILL");
  for (let i = 0; i < 100; i++) { try { process.kill(p, 0); } catch { break; } await new Promise((r) => setTimeout(r, 100)); }
  for (let i = 0; i < 100; i++) { if (spawnSync(join(BIN!, "pg_isready"), ["-h", dir, "-p", String(PORT)]).status !== 0) break; await new Promise((r) => setTimeout(r, 100)); }
};
let lastLog: () => string = () => "";
const until = async (what: string, fn: () => Promise<boolean> | boolean, ms = 60000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return; await new Promise((r) => setTimeout(r, 250)); } throw new Error(`timed out waiting for ${what}. Worker output so far:\n${lastLog()}`); };

type W = { proc: ChildProcess; log: string; exited: () => number | null | undefined };
function startWorker(tenant: string, name: string, store: string): W {
  const proc = spawn(join(process.cwd(), "node_modules/.bin/tsx"), ["apps/api/src/inference/worker-main.ts"], { env: { PATH: process.env.PATH, DATABASE_URL: appUrl, TENANT_ID: tenant, WORKER_ID: name, STORE_DIR: store, HEARTBEAT_MS: "500", CM_WORKER_FAST: "1" }, detached: true });
  const w = { proc, log: "", exited: () => proc.exitCode } as W;
  proc.stdout!.on("data", (b) => { w.log += b; }); proc.stderr!.on("data", (b) => { w.log += b; });
  return w;
}
const kill = (w?: W) => { if (w?.proc.pid && w.proc.exitCode === null) { try { process.kill(-w.proc.pid, "SIGKILL"); } catch { /* gone */ } } };

d("a real worker and a real database outage", () => {
  let owner: pg.Pool, app: pg.Pool, T = "", P = "", ck: { id: string; manifest: string }; const store = mkdtempSync(join(tmpdir(), "cm-wr-store-")); const workers: W[] = [];
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "cm-wr-")); data = join(dir, "data"); if (root) chownSync(dir, 102, 104);
    base = `postgres://postgres@${encodeURIComponent(dir)}:${PORT}`;
    run(join(BIN!, "initdb"), ["-D", data, "-A", "trust", "-U", "postgres"]); start();
    const admin = new pg.Client({ connectionString: `${base}/postgres` }); await admin.connect(); await admin.query("CREATE DATABASE cm_worker_rec"); await admin.end();
    ownerUrl = `${base}/cm_worker_rec`; appUrl = `postgres://cinemind_app@${encodeURIComponent(dir)}:${PORT}/cm_worker_rec`;
    await migrate(ownerUrl); owner = new pg.Pool({ connectionString: ownerUrl }); app = new pg.Pool({ connectionString: appUrl });
    // The test's own connections are cut by the kill too; their errors are expected and must not fail the run.
    for (const p of [owner, app]) { p.on("error", () => undefined); p.on("connect", (c) => c.on("error", () => undefined)); }
    T = (await owner.query("INSERT INTO tenants(name) VALUES('Recovery Co') RETURNING id")).rows[0].id;
    P = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'p') RETURNING id", [T])).rows[0].id;
    await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000)", [T]);
    await owner.query("SELECT provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
    const { reviewer } = await reviewers(owner); ck = await syntheticCheckpoint(owner, reviewer, "rec-wan", { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
  }, 180000);
  afterAll(async () => { workers.forEach(kill); await owner?.end().catch(() => undefined); await app?.end().catch(() => undefined); try { run(join(BIN!, "pg_ctl"), ["-D", data, "-m", "immediate", "stop"]); } catch { /* already stopped */ } rmSync(dir, { recursive: true, force: true }); });

  const send = (key: string) => submit(app, { tenantId: T, principalId: "00000000-0000-0000-0000-0000000000a1", projectId: P, kind: "text_to_video", role: "preview", checkpointId: ck.id, manifestSha256: ck.manifest, mode: "simulation", territory: "GH", use: "internal_testing", idempotencyKey: key, payload: { seconds: 1 } });
  const status = async (id: string) => (await owner.query("SELECT status FROM inference_requests WHERE id=$1", [id])).rows[0].status;

  it("keeps running through a hard database kill, says it is recovering, and finishes work submitted after the database returns", async () => {
    const w = startWorker(T, "rec", store); workers.push(w); lastLog = () => w.log;
    const first = await send("rec-first-0001"); await until("the first request to finish", async () => (await status(first.id)) === "succeeded");
    await crash();
    await until("the worker to notice", () => /worker state: recovering/.test(w.log), 30000);
    const outageStart = Date.now();
    await new Promise((r) => setTimeout(r, 9000));                                  // several seconds of outage with the worker still trying
    expect(w.exited(), w.log).toBeNull();                                           // it did not crash or exit
    // No uncontrolled retry loop (R6): during the outage the worker retried, each wait grew with the attempt number and stayed between half and the whole of the backoff ceiling,
    // and the count is far below what a tight loop would make. (Jitter makes the exact number vary; the bounds do not.)
    const outageSeconds = (Date.now() - outageStart) / 1000;
    const retries = [...w.log.matchAll(/worker retry (\d+) in (\d+) ms/g)].map((m) => ({ n: Number(m[1]), ms: Number(m[2]) }));
    expect(retries.length, w.log).toBeGreaterThanOrEqual(2);
    for (const r of retries) { const ceiling = Math.min(30000, 500 * 2 ** Math.min(r.n, 20)); expect(r.ms, `retry ${r.n}`).toBeGreaterThanOrEqual(Math.floor(ceiling / 2)); expect(r.ms).toBeLessThanOrEqual(ceiling); }
    expect(retries.length, `at most a handful of attempts in ${outageSeconds.toFixed(0)}s of outage`).toBeLessThanOrEqual(8);
    start();
    const second = await send("rec-second-0001"); await until("the second request to finish after the outage", async () => (await status(second.id)) === "succeeded", 90000);
    expect(w.log).toMatch(/worker state: running/);
    // Its heartbeat resumed, under the same identity, and nothing was done twice.
    const hb = (await owner.query("SELECT extract(epoch from (clock_timestamp() - last_seen_at))::int quiet FROM worker_heartbeats WHERE worker_id LIKE 'rec#%' AND superseded_at IS NULL")).rows;
    expect(hb).toHaveLength(1); expect(hb[0].quiet).toBeLessThan(10);
    expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE event='succeeded' AND request_id IN ($1,$2)", [first.id, second.id])).rows[0].n).toBe(2);
  }, 240000);

  it("stops politely on SIGTERM", async () => {
    const w = workers[0]!; process.kill(-w.proc.pid!, "SIGTERM");
    await until("the worker to exit", () => w.exited() !== null, 20000);
    expect(w.exited()).toBe(0); expect(w.log).toMatch(/worker state: stopping/);
  }, 60000);

  it("a newer copy with the same name supersedes the old one, which stands down instead of fighting for the work", async () => {
    const a = startWorker(T, "dup", store), b = (() => { workers.push(a); return a; })();
    await until("the first copy to register", async () => (await owner.query("SELECT 1 FROM worker_heartbeats WHERE base_id='dup'")).rowCount === 1, 30000);
    const c = startWorker(T, "dup", store); workers.push(c);
    await until("the first copy to stand down", () => b.exited() !== null, 30000);
    expect(b.exited(), b.log).toBe(3); expect(b.log).toMatch(/worker state: superseded/);
    expect(c.exited()).toBeNull();
    const live = (await owner.query("SELECT worker_id FROM worker_heartbeats WHERE base_id='dup' AND superseded_at IS NULL")).rows;
    expect(live).toHaveLength(1);
    const r = await send("rec-after-dup-0001"); await until("the new copy to take work", async () => (await status(r.id)) === "succeeded", 60000);
  }, 120000);
});
