import { readdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "migrations");

// Runs as the owner role; the app role never runs migrations.
export async function migrate(url: string): Promise<void> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    // Serialize the entire migration/verification sequence across concurrent runners.
    await c.query("SELECT pg_advisory_lock(hashtext('cinemind:schema_migrations'))");
    await c.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    await c.query("ALTER TABLE schema_migrations ADD COLUMN IF NOT EXISTS sha256 text CHECK (sha256 ~ '^[0-9a-f]{64}$')");
    const migrations = new Map(readdirSync(dir).filter((x) => x.endsWith(".sql")).sort().map((f) => {
      const bytes = readFileSync(join(dir, f));
      return [f, { sql: bytes.toString("utf8"), hash: createHash("sha256").update(bytes).digest("hex") }];
    }));
    const done = new Map<string, string | null>((await c.query("SELECT name, sha256 FROM schema_migrations")).rows.map((r) => [r.name, r.sha256]));
    // Validate the entire applied ledger before running any additional schema changes.
    for (const [f, hash] of done) {
      const migration = migrations.get(f);
      if (!migration) throw new Error(`Applied migration missing from source: ${f}`);
      if (hash !== null && hash !== migration.hash) throw new Error(`Applied migration checksum mismatch: ${f}`);
    }
    // Earlier releases did not record checksums. Adopt the current source hashes
    // once, rather than pretending the historical source was already verified.
    for (const [f, hash] of done) {
      if (hash === null) await c.query("UPDATE schema_migrations SET sha256=$2 WHERE name=$1 AND sha256 IS NULL", [f, migrations.get(f)!.hash]);
    }
    for (const [f, migration] of migrations) {
      if (done.has(f)) continue;
      await c.query("BEGIN");
      try {
        await c.query(migration.sql);
        await c.query("INSERT INTO schema_migrations(name, sha256) VALUES ($1,$2)", [f, migration.hash]);
        await c.query("COMMIT");
      } catch (e) { await c.query("ROLLBACK"); throw e; }
    }
  } finally { await c.end(); }
}

// Sets the password of the app's own database account. The server connects as that account, which can never change the schema.
// The password is passed to the database as a value and quoted by the database itself, so no character in it can change the command,
// and it is never printed. The database stores only a one-way hash of it.
export async function setAppRolePassword(ownerUrl: string, password: string): Promise<void> {
  if (password.length < 16) throw new Error("APP_DB_PASSWORD is too short. Use at least 16 characters; a long random one is best.");
  const c = new pg.Client({ connectionString: ownerUrl });
  await c.connect();
  try {
    const { rows } = await c.query("SELECT format('ALTER ROLE cinemind_app PASSWORD %L', $1::text) AS sql", [password]);
    await c.query(rows[0].sql);
  } finally { await c.end(); }
}
