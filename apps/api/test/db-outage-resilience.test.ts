import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { spawnSync } from "node:child_process";
import { freshDb, APP_URL } from "../../../packages/db/test/helpers";

// CM-010-A. Root cause of the intermittent failure of "a real worker and a real database outage": the pool only listens for errors on IDLE connections. A
// connection that is checked out (inside a transaction, between two statements) and then cut has nobody listening, and node ends the whole worker process.
// The tests here cut a checked-out connection deterministically (the server terminates that one backend) and look at what happens to a separate process.
let owner: pg.Pool, app: pg.Pool;
beforeAll(async () => { ({ owner, app } = await freshDb()); }, 60000);
afterAll(async () => { await owner.end(); await app.end(); });

const script = (appUrl: string, ownerUrl: string) => `
import { createPool } from "./packages/db/src/pool";
import pg from "pg";
const pool = createPool(${JSON.stringify(appUrl)}, { max: 2, onProblem: () => undefined });
const killer = new pg.Client({ connectionString: ${JSON.stringify(ownerUrl)} }); await killer.connect();
const c = await pool.connect();                                   // checked out
await c.query("BEGIN");                                           // and idle between two statements, as inside withTenant()
const pid = (await c.query("SELECT pg_backend_pid() p")).rows[0].p;
await killer.query("SELECT pg_terminate_backend($1)", [pid]);     // the server drops exactly this connection
await new Promise((r) => setTimeout(r, 700));                     // the process must still be alive here
let next = "n/a"; try { await c.query("SELECT 1"); next = "worked"; } catch (e) { next = "refused: " + String(e.message).slice(0, 40); }
try { c.release(true); } catch {}
const again = await pool.query("SELECT 1 AS ok");                 // and the pool gives out a fresh connection afterwards
console.log("ALIVE", next, again.rows[0].ok);
await killer.end(); await pool.end();
`;

describe("CM-010-A: a connection cut while it is checked out", () => {
  it("does not end the process; the pool recovers and the next statement on the dead connection is refused, not hung", () => {
    const owner_url = process.env.TEST_OWNER_URL ?? "postgres://postgres@%2Ftmp:54329/cinemind_test";
    const r = spawnSync("node", ["--import", "tsx", "--input-type=module", "-e", script(APP_URL, owner_url)], { cwd: process.cwd(), encoding: "utf8", timeout: 30000 });
    expect(r.stdout + r.stderr).toMatch(/ALIVE refused: .* 1/);                      // before the fix: the process died with the connection error and printed nothing
    expect(r.status).toBe(0);
  });
});
