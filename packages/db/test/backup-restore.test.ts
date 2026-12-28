import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_URL, freshDb, OWNER_URL } from "./helpers";

// CM-006: a backup taken from a working database restores into a separate, empty database, and the restored copy still keeps companies apart,
// still has forced row-level security and still has the triggers that protect decisions. It is run against an isolated scratch database only.
const RESTORE_URL = OWNER_URL.replace("/cinemind_test", "/cinemind_restore_check");
const APP_RESTORE_URL = APP_URL.replace("/cinemind_test", "/cinemind_restore_check");
let owner: pg.Pool, restored: pg.Pool, A: string, B: string;
const admin = async (sql: string) => { const c = new pg.Client({ connectionString: OWNER_URL.replace("/cinemind_test", "/postgres") }); await c.connect(); try { await c.query(sql); } finally { await c.end(); } };

beforeAll(async () => {
  ({ owner } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'a-secret'),($2,'b-secret')", [A, B]);
  const file = join(mkdtempSync(join(tmpdir(), "cm-backup-")), "backup.dump");
  execFileSync("pg_dump", ["-Fc", "--no-owner", "-f", file, OWNER_URL], { stdio: "pipe" });
  await admin("DROP DATABASE IF EXISTS cinemind_restore_check WITH (FORCE)"); await admin("CREATE DATABASE cinemind_restore_check");
  // A newer pg_dump than the server writes `SET transaction_timeout`, which an older server rejects and pg_restore then exits 1 for. That one
  // known, harmless line is tolerated; any other restore error fails the test.
  const rs = spawnSync("pg_restore", ["--no-owner", "-d", RESTORE_URL, file], { encoding: "utf8" });
  const errors = rs.stderr.split("\n").filter((l) => /error:/.test(l) && !/transaction_timeout/.test(l) && !/errors ignored on restore/.test(l));
  expect(rs.status === 0 || errors.length === 0, rs.stderr).toBe(true); expect(errors, rs.stderr).toEqual([]);
  restored = new pg.Pool({ connectionString: RESTORE_URL });
}, 120000);
afterAll(async () => { await restored?.end(); await owner?.end(); await admin("DROP DATABASE IF EXISTS cinemind_restore_check WITH (FORCE)"); });

describe("restoring a backup into an isolated database", () => {
  it("brings back every table with the same row counts", async () => {
    const tables = (await owner.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY 1")).rows.map((r) => r.tablename as string);
    expect(tables.length).toBeGreaterThan(80);
    for (const t of tables) {
      const a = (await owner.query(`SELECT count(*)::int n FROM "${t}"`)).rows[0].n, b = (await restored.query(`SELECT count(*)::int n FROM "${t}"`)).rows[0].n;
      expect(b, `table ${t}`).toBe(a);
    }
  });
  it("keeps row-level security forced on the same tables and the same protective triggers", async () => {
    const q = "SELECT relname FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace AND relforcerowsecurity ORDER BY 1";
    expect((await restored.query(q)).rows).toEqual((await owner.query(q)).rows);
    expect((await restored.query(q)).rows.length).toBeGreaterThan(50);
    const trg = "SELECT tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1";
    expect((await restored.query(trg)).rows).toEqual((await owner.query(trg)).rows);
    expect((await restored.query("SELECT 1 FROM pg_trigger WHERE tgname='production_decisions_check'")).rowCount).toBe(1);
  });
  it("still keeps one company's rows from another when the application role connects to the restored copy", async () => {
    const app = new pg.Pool({ connectionString: APP_RESTORE_URL });
    try {
      const c = await app.connect();
      try {
        await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
        expect((await c.query("SELECT brief FROM projects")).rows).toEqual([{ brief: "a-secret" }]);
        await c.query("ROLLBACK");
        expect((await c.query("SELECT count(*)::int n FROM projects")).rows[0].n).toBe(0);   // no company chosen: nothing is visible
      } finally { c.release(); }
    } finally { await app.end(); }
  });
  it("records its migration history, so the restored copy is recognised as current", async () => {
    const a = (await owner.query("SELECT count(*)::int n FROM schema_migrations")).rows[0].n, b = (await restored.query("SELECT count(*)::int n FROM schema_migrations")).rows[0].n;
    expect(b).toBe(a); expect(b).toBeGreaterThanOrEqual(49);
  });
});
