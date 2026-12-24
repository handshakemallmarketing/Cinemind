// The real server. Unlike dev.ts it seeds nothing, resets nothing, never allows test sessions and does not run migrations
// (those are a separate, deliberate step). It reads everything from the environment, see config.ts.
import pg from "pg";
import { mkdirSync } from "node:fs";
import { buildServer } from "./server";
import { FsStorage } from "./storage";
import { ConfigError, loadServerConfig } from "./config";

let cfg;
try { cfg = loadServerConfig(process.env); } catch (e) {
  if (e instanceof ConfigError) { console.error(`Cannot start: ${e.message}`); process.exit(1); }
  throw e;
}
mkdirSync(cfg.storeDir, { recursive: true });
const pool = new pg.Pool({ connectionString: cfg.databaseUrl });
const srv = await buildServer({ pool, storage: new FsStorage(cfg.storeDir), oidc: cfg.oidc, appOrigin: cfg.appOrigin });
await srv.listen({ port: cfg.port, host: cfg.host });
console.log(`Listening on ${cfg.host}:${cfg.port}. Sign-in is ${cfg.oidc ? "on" : "off"}.`);
