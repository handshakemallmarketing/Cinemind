import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, readdirSync, chownSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPool, waitForDatabase, DatabaseUnavailable } from "../src/pool";
import { buildServer } from "../../../apps/api/src/server";

// A disposable PostgreSQL of its own is stopped the hard way and started again, to prove what the code does when the database goes
// away and comes back: the pool reconnects, nothing crashes, the start-up wait is bounded and says what happened, the health check
// follows, and the data is intact. It never touches the shared test database.
const bins = (process.env.PG_BIN ? [process.env.PG_BIN] : []).concat(existsSync("/usr/lib/postgresql") ? readdirSync("/usr/lib/postgresql").sort().reverse().map((v) => `/usr/lib/postgresql/${v}/bin`) : []);
const BIN = bins.find((b) => existsSync(join(b, "initdb")));
const required = process.env.CINEMIND_REQUIRE_PG_RECOVERY === "1";
const root = process.getuid?.() === 0;
const d = (BIN || required) ? describe : describe.skip;
if (!BIN && !required) console.warn("SKIPPED: PostgreSQL programs not found, so the restart and recovery test did not run. That proves nothing about recovery.");

const PORT = 54340 + Math.floor(Math.random() * 50);
let dir = "", data = "", url = "";
const run = (cmd: string, args: string[]) => root ? execFileSync("su", ["postgres", "-c", [cmd, ...args].map((a) => `'${a}'`).join(" ")], { stdio: "pipe" }) : execFileSync(cmd, args, { stdio: "pipe" });
const start = () => run(join(BIN!, "pg_ctl"), ["-D", data, "-o", `-p ${PORT} -k ${dir}`, "-l", join(dir, "log"), "-w", "-t", "60", "start"]);
const pid = () => Number(readFileSync(join(data, "postmaster.pid"), "utf8").split("\n")[0]);
const crash = async () => {
  const p = pid(); process.kill(p, "SIGKILL");
  for (let i = 0; i < 100; i++) { try { process.kill(p, 0); } catch { break; } await new Promise((r) => setTimeout(r, 100)); }
  // The children notice the postmaster is gone and exit; wait for the port to stop answering.
  for (let i = 0; i < 100; i++) { if (spawnSync(join(BIN!, "pg_isready"), ["-h", dir, "-p", String(PORT)]).status !== 0) break; await new Promise((r) => setTimeout(r, 100)); }
};

d("database restart and recovery", () => {
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "cm-rec-")); data = join(dir, "data");
    if (root) { chownSync(dir, 102, 104); }
    url = `postgres://postgres@${encodeURIComponent(dir)}:${PORT}/postgres`;
    run(join(BIN!, "initdb"), ["-D", data, "-A", "trust", "-U", "postgres"]); start();
  }, 120000);
  afterAll(() => { try { run(join(BIN!, "pg_ctl"), ["-D", data, "-m", "immediate", "stop"]); } catch { /* already stopped */ } rmSync(dir, { recursive: true, force: true }); });

  it("keeps its data, its pool and its health check through a hard kill and a restart, without crashing the process", async () => {
    const problems: string[] = []; const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e); process.on("uncaughtException", onUnhandled); process.on("unhandledRejection", onUnhandled);
    const pool = createPool(url, { onProblem: (s) => problems.push(s) });
    const app = await buildServer({ pool });
    try {
      await pool.query("CREATE TABLE kept(id int PRIMARY KEY, note text)"); await pool.query("INSERT INTO kept VALUES (1,'still here')");
      await pool.query("SELECT 1"); // leaves an idle connection that the kill will break
      expect((await app.inject({ method: "GET", url: "/v1/health" })).statusCode).toBe(200);

      await crash();
      const down = await app.inject({ method: "GET", url: "/v1/health" });
      expect(down.statusCode).toBe(503); expect(down.json()).toMatchObject({ ok: false, database: "down" });
      await expect(pool.query("SELECT 1")).rejects.toThrow();
      const sleeps: number[] = [];
      const waited = waitForDatabase(url, { attempts: 3, delayMs: 10, sleep: async (ms) => { sleeps.push(ms); } });
      await expect(waited).rejects.toBeInstanceOf(DatabaseUnavailable);
      await expect(waited).rejects.toThrow(/did not answer after 3 tries/);
      expect(sleeps.length).toBe(2);

      start(); // PostgreSQL's own crash recovery runs here
      await waitForDatabase(url, { attempts: 20, delayMs: 250 });
      expect((await app.inject({ method: "GET", url: "/v1/health" })).statusCode).toBe(200);
      expect((await pool.query("SELECT note FROM kept WHERE id=1")).rows).toEqual([{ note: "still here" }]);
      expect(unhandled).toEqual([]);
      expect(problems.every((s) => !s.includes(dir) && !s.includes("postgres://"))).toBe(true);
    } finally {
      process.off("uncaughtException", onUnhandled); process.off("unhandledRejection", onUnhandled);
      await app.close(); await pool.end().catch(() => {});
    }
  }, 120000);

  it("a start-up wait on a database that never comes ends in one sentence that does not repeat the address or password", async () => {
    const bad = `postgres://nobody:s3cretpw@127.0.0.1:1/none`;
    const err = await waitForDatabase(bad, { attempts: 2, delayMs: 5, sleep: async () => {} }).catch((e) => e);
    expect(err).toBeInstanceOf(DatabaseUnavailable);
    expect(err.message).not.toContain("s3cretpw"); expect(err.message).not.toContain("127.0.0.1");
  });
});
