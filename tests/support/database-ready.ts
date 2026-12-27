// Runs once before the suites. Database suites need PostgreSQL; when it is not answering this either starts the local development
// database (the default local address only) or stops with a plain sentence, so a missing database is a clear failure and never a
// run where tests quietly skip.
import { spawnSync } from "node:child_process";
import pg from "pg";
import { OWNER_URL } from "../../packages/db/test/helpers";

const answers = async () => {
  const c = new pg.Client({ connectionString: OWNER_URL.replace("/cinemind_test", "/postgres"), connectionTimeoutMillis: 3000 });
  c.on("error", () => {});
  try { await c.connect(); await c.end(); return true; } catch { try { await c.end(); } catch { /* closed */ } return false; }
};
export default async function setup() {
  if (await answers()) return;
  const local = OWNER_URL.includes("%2Ftmp:54329");
  if (local) { spawnSync("bash", ["scripts/dev-db.sh", "start"], { stdio: "inherit", timeout: 120000 }); if (await answers()) return; }
  throw new Error(`The test database is not answering${local ? " and scripts/dev-db.sh could not start it (see its messages above)" : ""}. Start PostgreSQL 16, or set TEST_OWNER_URL and TEST_APP_URL to a running one. Database suites will not be skipped quietly.`);
}
