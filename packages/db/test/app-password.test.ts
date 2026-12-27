import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import type pg from "pg";
import { freshDb, OWNER_URL } from "./helpers";
import { setAppRolePassword } from "../src/migrate";

// The password of the app's own account is set from outside and must never be stored or shown as typed.
let owner: pg.Pool;
beforeAll(async () => { ({ owner } = await freshDb()); });
afterAll(async () => { await owner.end(); });
const stored = async () => (await owner.query("SELECT rolpassword FROM pg_authid WHERE rolname='cinemind_app'")).rows[0].rolpassword as string | null;

describe("the app account's password", () => {
  it("is stored only as a one-way hash", async () => {
    const pw = "a-long-test-password-0001";
    await setAppRolePassword(OWNER_URL, pw);
    const s = await stored(); expect(s).toMatch(/^SCRAM-SHA-256\$/); expect(s).not.toContain(pw);
  });
  it("can hold quotes, backslashes and semicolons without changing the command", async () => {
    const pw = "x'; DROP TABLE tenants; --\\\"y-0123456789";
    await setAppRolePassword(OWNER_URL, pw);
    expect(await stored()).toMatch(/^SCRAM-SHA-256\$/);
    expect((await owner.query("SELECT count(*)::int AS n FROM tenants")).rows[0].n).toBeGreaterThanOrEqual(0);   // the table is still there
    expect((await owner.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname='cinemind_app'")).rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });
  it("refuses a short password in words, without printing it", async () => {
    let e: unknown; try { await setAppRolePassword(OWNER_URL, "short-pw"); } catch (x) { e = x; }
    expect(String(e)).toMatch(/too short/); expect(String(e)).not.toContain("short-pw");
  });
  it("is done by the migrate command only when APP_DB_PASSWORD is set, and the command never prints it", async () => {
    const run = (extra: Record<string, string>) => spawnSync("node_modules/.bin/tsx", ["packages/db/src/migrate-cli.ts"], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, OWNER_DATABASE_URL: OWNER_URL, ...extra }, encoding: "utf8" });
    await owner.query("ALTER ROLE cinemind_app PASSWORD NULL");
    const none = run({}); expect(none.status).toBe(0); expect(none.stdout).not.toMatch(/password is set/); expect(await stored()).toBeNull();
    const set = run({ APP_DB_PASSWORD: "a-long-test-password-0002" }); expect(set.status).toBe(0);
    expect(set.stdout).toMatch(/The app account's password is set\./); expect(set.stdout + set.stderr).not.toContain("a-long-test-password-0002");
    expect(await stored()).toMatch(/^SCRAM-SHA-256\$/);
    const short = run({ APP_DB_PASSWORD: "tiny" }); expect(short.status).toBe(1); expect(short.stderr).toMatch(/too short/); expect(short.stdout + short.stderr).not.toContain("tiny");
  });
});
