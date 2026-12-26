// Local development server with a seeded workspace. Dev sessions are on only here, never in a deployed build.
import pg from "pg";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../../../packages/db/src/migrate";
import { buildServer } from "./server";
import { FsStorage } from "./storage";
import { assertIsolatedDevReset } from "./dev-safety";
import { runOnce } from "./gateway/jobs";

const owner = process.env.DEV_OWNER_URL ?? "postgres://postgres@%2Ftmp:54329/cinemind_dev";
const appUrl = process.env.DEV_APP_URL ?? "postgres://cinemind_app@%2Ftmp:54329/cinemind_dev";
assertIsolatedDevReset(process.env, owner, appUrl);
const admin = new pg.Client({ connectionString: owner.replace(/\/cinemind_dev$/, "/postgres") });
await admin.connect();
await admin.query("DROP DATABASE IF EXISTS cinemind_dev WITH (FORCE)");
await admin.query("CREATE DATABASE cinemind_dev");
await admin.end();
await migrate(owner);
const o = new pg.Pool({ connectionString: owner });
const t = (await o.query("INSERT INTO tenants(id, name) VALUES ('00000000-0000-0000-0000-0000000000d0', 'Demo studio') RETURNING id")).rows[0].id;
const principal = "00000000-0000-0000-0000-0000000000d1";
await o.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner')", [t, principal]);
await o.end();
console.log(`DEV_SESSION=test:${t}:${principal}`);
const pool = new pg.Pool({ connectionString: appUrl });
// A browser test can name the store folder so it can place placeholder media in it. It is emptied at every start,
// like the dev database, and only this isolated dev server ever does that.
const storeDir = process.env.DEV_STORE_DIR;
if (storeDir) { rmSync(storeDir, { recursive: true, force: true }); mkdirSync(storeDir, { recursive: true }); }
const srv = await buildServer({ pool, allowTestSessions: true, storage: new FsStorage(storeDir ?? mkdtempSync(join(tmpdir(), "cm-dev-"))) });
await srv.listen({ port: 4000, host: "127.0.0.1" });
// Simulated jobs only run when something works through them. In development that is this loop, so the studio shows
// finished takes. It can only reach the simulated provider, whose spend ceiling is zero, so nothing is generated or paid.
let busy = false;
setInterval(async () => {
  if (busy) return; busy = true;
  try { while (await runOnce(pool, t, { workerId: "dev-worker", now: new Date() })) { /* keep going until the queue is empty */ } }
  catch (e) { console.error("dev worker:", (e as Error).message); }
  finally { busy = false; }
}, 500).unref();
