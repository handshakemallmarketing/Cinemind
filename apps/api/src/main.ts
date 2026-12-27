// The real server. Unlike dev.ts it seeds nothing, resets nothing, never allows test sessions and does not run migrations
// (those are a separate, deliberate step). It reads everything from the environment, see config.ts.
import { createPool, waitForDatabase, DatabaseUnavailable } from "../../../packages/db/src/pool";
import { mkdirSync } from "node:fs";
import { buildServer } from "./server";
import { FsStorage, type Storage } from "./storage";
import { ObjectStorage } from "./object-storage";
import { R2ObjectClient, R2StartupError } from "./r2-client";
import { ConfigError, loadServerConfig } from "./config";

let cfg;
try { cfg = loadServerConfig(process.env); } catch (e) {
  if (e instanceof ConfigError) { console.error(`Cannot start: ${e.message}`); process.exit(1); }
  throw e;
}
let storage: Storage;
if (cfg.storage.kind === "folder") { mkdirSync(cfg.storage.dir, { recursive: true }); storage = new FsStorage(cfg.storage.dir); }
else {
  const client = new R2ObjectClient(cfg.storage.r2);
  try { await client.checkReachable(); } catch (e) {
    if (e instanceof R2StartupError) { console.error(`Cannot start: ${e.message}`); process.exit(1); }
    throw e;
  }
  storage = new ObjectStorage(client);
}
// Health-gated start: wait a bounded time for the database, say plainly if it never answers, and keep running if it later goes away and returns.
try { await waitForDatabase(cfg.databaseUrl); } catch (e) {
  if (e instanceof DatabaseUnavailable) { console.error(`Cannot start: ${e.message}`); process.exit(1); }
  throw e;
}
const pool = createPool(cfg.databaseUrl);
const srv = await buildServer({ pool, storage, oidc: cfg.oidc, appOrigin: cfg.appOrigin, runInBackground: true, writerKey: cfg.writerKey });
await srv.listen({ port: cfg.port, host: cfg.host });
console.log(`Listening on ${cfg.host}:${cfg.port}. Sign-in is ${cfg.oidc ? "on" : "off"}. Files are kept in ${cfg.storage.kind === "r2" ? "Cloudflare R2" : "a folder on this machine"}.`);
// A redeploy sends SIGTERM. Closing the server first lets a draft or suggestion that is running finish (up to 10 seconds) instead of being cut off.
let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { if (stopping) return; stopping = true; srv.close().finally(() => process.exit(0)); });
