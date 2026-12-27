import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcess } from "node:child_process";
import { createServer } from "node:net";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { networkInterfaces } from "node:os";
import type pg from "pg";
import { freshDb, APP_URL } from "../../../packages/db/test/helpers";

// The real entry point (main.ts) started as its own process, the way it would be run for real, against the test database.
// The settings checks are tested in server-config.test.ts; this is about what the process does with them.
let owner: pg.Pool, tenant: string;
const running: ChildProcess[] = [];
const freePort = () => new Promise<number>((res) => { const s = createServer().listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => res(p)); }); });
const clean = (extra: Record<string, string>) => ({ PATH: process.env.PATH!, HOME: process.env.HOME!, STORE_DIR: mkdtempSync(join(tmpdir(), "cm-main-")), ...extra });

// Starts main.ts and resolves with what it printed once it either listens or exits.
function start(env: Record<string, string>) {
  const child = spawn("node_modules/.bin/tsx", ["apps/api/src/main.ts"], { env: clean(env), stdio: ["ignore", "pipe", "pipe"] });
  running.push(child);
  let out = "";
  child.stdout!.on("data", (d) => (out += d)); child.stderr!.on("data", (d) => (out += d));
  return new Promise<{ child: ChildProcess; out: () => string; code: number | null; listening: boolean }>((res, rej) => {
    const t = setTimeout(() => rej(new Error(`main.ts neither listened nor exited in time. Output so far: ${out}`)), 40000);
    const check = setInterval(() => { if (/Listening on/.test(out)) { clearTimeout(t); clearInterval(check); res({ child, out: () => out, code: null, listening: true }); } }, 100);
    child.on("exit", (code) => { clearTimeout(t); clearInterval(check); res({ child, out: () => out, code, listening: false }); });
  });
}
beforeAll(async () => {
  ({ owner } = await freshDb());
  tenant = (await owner.query("INSERT INTO tenants(name) VALUES('Company that must survive a start') RETURNING id")).rows[0].id;
}, 60000);
afterAll(async () => { for (const c of running) if (c.exitCode === null) c.kill("SIGTERM"); await owner.end(); });

describe("the real server process", () => {
  it("starts on the settings it is given, leaves the database as it found it, and refuses test sessions", async () => {
    const port = await freePort();
    const r = await start({ DATABASE_URL: APP_URL, PORT: String(port) });
    expect(r.listening).toBe(true); expect(r.out()).toContain(`Listening on 127.0.0.1:${port}. Sign-in is off.`);
    expect(await (await fetch(`http://127.0.0.1:${port}/v1/auth/status`)).json()).toEqual({ configured: false });
    // A development sign-in is a convenience of dev.ts only; here it must be an ordinary refusal.
    const t = await fetch(`http://127.0.0.1:${port}/v1/projects`, { headers: { authorization: `Bearer test:${tenant}:00000000-0000-0000-0000-0000000000d1` } });
    expect(t.status).toBe(401);
    // dev.ts drops and rebuilds its database every start; this one must never touch the data.
    expect((await owner.query("SELECT 1 FROM tenants WHERE id=$1", [tenant])).rowCount).toBe(1);
    r.child.kill("SIGTERM");
  }, 60000);

  it("starts with sign-in on for a studio on this machine", async () => {
    const port = await freePort();
    const r = await start({ DATABASE_URL: APP_URL, PORT: String(port), OIDC_ISSUER: "https://films.example.invalid/", OIDC_CLIENT_ID: "id", OIDC_REDIRECT_URI: "http://localhost:3000/api/v1/auth/callback", APP_ORIGIN: "http://localhost:3000" });
    expect(r.listening).toBe(true); expect(r.out()).toContain("Sign-in is on.");
    expect(await (await fetch(`http://127.0.0.1:${port}/v1/auth/status`)).json()).toEqual({ configured: true });
    // A browser's cookie sent from another website must be refused before anything else is looked at; from the studio's own
    // address it gets as far as being an unknown session. That difference only exists if the studio's address reached the server.
    const post = (origin: string) => fetch(`http://127.0.0.1:${port}/v1/auth/sign-out`, { method: "POST", headers: { cookie: "cm_session=a.b", "x-cinemind-request": "1", origin, "content-type": "application/json" }, body: "{}" });
    const other = await post("https://evil.example.invalid"), own = await post("http://localhost:3000");
    expect([other.status, own.status]).toEqual([403, 401]);
    r.child.kill("SIGTERM");
  }, 60000);

  it("listens only on this machine unless told otherwise", async () => {
    const other = Object.values(networkInterfaces()).flat().find((i) => i && i.family === "IPv4" && !i.internal)?.address;
    const port = await freePort();
    const r = await start({ DATABASE_URL: APP_URL, PORT: String(port) });
    expect(r.listening).toBe(true);
    expect((await fetch(`http://127.0.0.1:${port}/v1/auth/status`)).status).toBe(200);
    // If this machine has no other address there is nothing to reach it by, and the test says so rather than passing quietly.
    if (other) await expect(fetch(`http://${other}:${port}/v1/auth/status`, { signal: AbortSignal.timeout(3000) })).rejects.toThrow();
    else console.warn("No second network address on this machine: the listening-address check could not run.");
    r.child.kill("SIGTERM");
  }, 60000);

  it("closes down on a stop signal and exits with success, instead of being cut off by it", async () => {
    // A redeploy sends SIGTERM. With the handler the process closes the server and exits 0; without it the signal ends it abruptly.
    // (That a running job is waited for is proven in background-runs.test.ts; this proves the handler is wired in the real entry point.)
    for (const sig of ["SIGTERM", "SIGINT"] as const) {
      const port = await freePort();
      const r = await start({ DATABASE_URL: APP_URL, PORT: String(port) });
      expect(r.listening).toBe(true);
      const ended = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => r.child.on("exit", (code, signal) => res({ code, signal })));
      r.child.kill(sig);
      expect(await ended).toEqual({ code: 0, signal: null });
      await expect(fetch(`http://127.0.0.1:${port}/v1/auth/status`, { signal: AbortSignal.timeout(2000) })).rejects.toThrow();
    }
  }, 90000);

  it("stops with one plain sentence and a failure code on a bad setting, without printing the password", async () => {
    const r = await start({ DATABASE_URL: "postgres://postgres:hunter2@%2Ftmp:54329/cinemind_test" });
    expect(r.listening).toBe(false); expect(r.code).toBe(1);
    expect(r.out()).toMatch(/^Cannot start: DATABASE_URL uses an administrator account/);
    expect(r.out()).not.toContain("hunter2"); expect(r.out()).not.toMatch(/\n\s+at /);
  }, 60000);

  it("stops when sign-in is half set up rather than quietly running without it", async () => {
    const r = await start({ DATABASE_URL: APP_URL, OIDC_CLIENT_SECRET: "hunter2" });
    expect(r.code).toBe(1); expect(r.out()).toMatch(/^Cannot start: Sign-in is half set up/); expect(r.out()).not.toContain("hunter2");
  }, 60000);
  it("refuses to start with both a folder and R2 settings, or half of R2, and says which", async () => {
    const r2 = { R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_BUCKET: "films-test", R2_ACCESS_KEY_ID: "AKIDEXAMPLE", R2_SECRET_ACCESS_KEY: "hunter2-not-real" };
    const both = await start({ DATABASE_URL: APP_URL, ...r2 });
    expect(both.listening).toBe(false); expect(both.code).toBe(1); expect(both.out()).toMatch(/Cannot start: Both STORE_DIR and the R2 settings are set/);
    const half = await start({ DATABASE_URL: APP_URL, STORE_DIR: "", R2_BUCKET: "films-test" });
    expect(half.code).toBe(1); expect(half.out()).toMatch(/Cannot start: R2_ACCOUNT_ID is not set/);
    for (const r of [both, half]) { expect(r.out()).not.toContain("hunter2"); expect(r.out()).not.toContain("AKIDEXAMPLE"); }
  });
});
