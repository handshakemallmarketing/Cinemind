// Local development server with a seeded workspace. Dev sessions are on only here, never in a deployed build.
import pg from "pg";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrate } from "../../../packages/db/src/migrate";
import { buildServer } from "./server";
import { FsStorage } from "./storage";
import { assertIsolatedDevReset } from "./dev-safety";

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
const srv = await buildServer({ pool: new pg.Pool({ connectionString: appUrl }), allowTestSessions: true, storage: new FsStorage(mkdtempSync(join(tmpdir(), "cm-dev-"))) });
await srv.listen({ port: 4000, host: "127.0.0.1" });
