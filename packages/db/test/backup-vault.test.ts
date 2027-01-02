import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { APP_URL, freshDb, OWNER_URL } from "./helpers";
import { BackupRefused, FsVault, backupDatabase, newKey, openSealed, restoreToScratch, sealFile, type Manifest } from "../src/backup-vault";

// CM-008: encrypted, off-volume backups and an independently checked restore. Local evidence only: the vault here is a folder, not R2,
// and the database is the local test database. It proves the sealing, checking and restore guards, not any hosted environment.
const SCRATCH = OWNER_URL.replace("/cinemind_test", "/cinemind_vault_scratch");
const APP_SCRATCH = APP_URL.replace("/cinemind_test", "/cinemind_vault_scratch");
const work = mkdtempSync(join(tmpdir(), "cm-vault-work-")), vault = new FsVault(mkdtempSync(join(tmpdir(), "cm-vault-")));
const key = newKey();
let owner: pg.Pool, A: string, B: string, manifest: Manifest;
const admin = async (sql: string) => { const c = new pg.Client({ connectionString: OWNER_URL.replace("/cinemind_test", "/postgres") }); await c.connect(); try { await c.query(sql); } finally { await c.end(); } };
const fresh = async () => { await admin("DROP DATABASE IF EXISTS cinemind_vault_scratch WITH (FORCE)"); await admin("CREATE DATABASE cinemind_vault_scratch"); };
const plainFile = (bytes: Buffer) => { const p = join(mkdtempSync(join(tmpdir(), "cm-vault-in-")), "x"); writeFileSync(p, bytes); return p; };
const meta = { database: "d", keyId: "k1", tool: "t" };
const out = () => join(mkdtempSync(join(tmpdir(), "cm-vault-out-")), "plain");
const reason = async (p: Promise<unknown>) => { try { await p; return "ACCEPTED"; } catch (e) { if (e instanceof BackupRefused) return e.reason; throw e; } };

beforeAll(async () => {
  ({ owner } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'a-secret-brief'),($2,'b-secret-brief')", [A, B]);
  await fresh();
}, 60000);
afterAll(async () => { await owner?.end(); await admin("DROP DATABASE IF EXISTS cinemind_vault_scratch WITH (FORCE)"); });

describe("sealing", () => {
  it("round-trips bytes of every awkward size, and the sealed form shows nothing of the plain text", async () => {
    for (const n of [0, 1, 4 * 1024 * 1024 - 1, 4 * 1024 * 1024, 4 * 1024 * 1024 + 1, 9 * 1024 * 1024]) {
      const plain = Buffer.concat([Buffer.from("secret-marker-"), Buffer.alloc(Math.max(0, n - 14), 7)]).subarray(0, n);
      const { sealed, manifest: m } = await sealFile(plainFile(plain), key, meta);
      if (n > 20) expect(sealed.includes(Buffer.from("secret-marker-"))).toBe(false);
      const o = out(); await openSealed(sealed, m, key, o);
      expect(readFileSync(o).equals(plain), `size ${n}`).toBe(true);
    }
  }, 60000);
  it("refuses a wrong key, and a key of the wrong length", async () => {
    const { sealed, manifest: m } = await sealFile(plainFile(Buffer.from("hello")), key, meta);
    expect(await reason(openSealed(sealed, m, newKey(), out()))).toBe("MANIFEST");
    expect(await reason(openSealed(sealed, m, Buffer.alloc(16), out()))).toBe("KEY");
    expect(await reason(sealFile(plainFile(Buffer.from("x")), Buffer.alloc(31), meta))).toBe("KEY");
  });
  it("refuses a changed byte, a cut-off end, a dropped or repeated block, and a changed manifest, and leaves no plain file behind", async () => {
    const big = Buffer.alloc(9 * 1024 * 1024, 3);
    const { sealed, manifest: m } = await sealFile(plainFile(big), key, meta);
    const recheck = (bytes: Buffer, mm: Manifest) => ({ ...mm, sealed_bytes: bytes.length, sealed_sha256: createHash("sha256").update(bytes).digest("hex") });
    // The manifest's own checksum would catch these first, so each case is also presented with a manifest "fixed" to match, which the signature must still refuse.
    const flipped = Buffer.from(sealed); flipped[100] = flipped[100]! ^ 1;
    expect(await reason(openSealed(flipped, m, key, out()))).toBe("CHECKSUM");
    const o1 = out(); expect(await reason(openSealed(flipped, { ...recheck(flipped, m) }, key, o1))).toBe("MANIFEST"); expect(existsSync(o1)).toBe(false);
    const cut = sealed.subarray(0, sealed.length - 40); expect(await reason(openSealed(cut, m, key, out()))).toBe("CHECKSUM");
    expect(await reason(openSealed(cut, recheck(cut, m), key, out()))).toBe("MANIFEST");
    expect(await reason(openSealed(sealed, { ...m, plain_sha256: "0".repeat(64) }, key, out()))).toBe("MANIFEST");
    expect(await reason(openSealed(sealed, { ...m, database: "another" }, key, out()))).toBe("MANIFEST");
  }, 60000);
  it("detects truncation and reordering even by someone who holds the key and re-signs the manifest", async () => {
    const { createHmac, hkdfSync, createHash } = await import("node:crypto");
    const resign = (bytes: Buffer, m: Manifest): Manifest => { const { mac: _m, ...b } = { ...m, sealed_bytes: bytes.length, sealed_sha256: createHash("sha256").update(bytes).digest("hex") }; return { ...b, mac: createHmac("sha256", Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), "cinemind-backup:manifest", 32))).update(JSON.stringify(b, Object.keys(b).sort())).digest("hex") }; };
    const { sealed, manifest: m } = await sealFile(plainFile(Buffer.alloc(9 * 1024 * 1024, 5)), key, meta);
    const blk = 4 * 1024 * 1024 + 16, body = sealed.subarray(25);
    const dropLast = Buffer.concat([sealed.subarray(0, 25), body.subarray(0, blk * 2)]);                                  // lose the final block
    expect(await reason(openSealed(dropLast, resign(dropLast, m), key, out()))).toMatch(/TRUNCATED|TAMPERED/);
    const swapped = Buffer.concat([sealed.subarray(0, 25), body.subarray(blk, blk * 2), body.subarray(0, blk), body.subarray(blk * 2)]);   // swap the first two blocks
    expect(await reason(openSealed(swapped, resign(swapped, m), key, out()))).toBe("TAMPERED");
  }, 60000);
});

describe("backing up and restoring a real database", () => {
  it("stores a sealed backup and a manifest, leaves no plain dump on disk, and never overwrites a backup", async () => {
    manifest = await backupDatabase({ databaseUrl: OWNER_URL, vault, key, keyId: "k1", workDir: work });
    expect(manifest).toMatchObject({ database: "cinemind_test", key_id: "k1" });
    expect(readdirSync(work)).toEqual([]);                                  // the plain dump is gone
    const sealed = await vault.get(`cinemind-db-${manifest.backup_id}.sealed`);
    expect(sealed.includes(Buffer.from("a-secret-brief"))).toBe(false);     // nothing readable in the stored object
    await expect(vault.put(`cinemind-db-${manifest.backup_id}.sealed`, Buffer.from("overwrite"))).rejects.toThrow();
  }, 60000);
  it("will not restore with the wrong key, into a database not named as scratch, over the source, or into one with tables in it", async () => {
    const base = { backupId: manifest.backup_id, vault, workDir: work };
    expect(await reason(restoreToScratch({ ...base, key: newKey(), scratchUrl: SCRATCH }))).toBe("MANIFEST");
    expect(await reason(restoreToScratch({ ...base, key, scratchUrl: OWNER_URL }))).toBe("TARGET_NAME");
    expect(await reason(restoreToScratch({ ...base, key, scratchUrl: SCRATCH, sourceUrl: SCRATCH }))).toBe("TARGET_IS_SOURCE");
    expect(readdirSync(work)).toEqual([]);
  });
  it("restores into an empty scratch database with the same rows, forced row security and protective triggers, and keeps companies apart", async () => {
    await restoreToScratch({ backupId: manifest.backup_id, vault, key, scratchUrl: SCRATCH, sourceUrl: OWNER_URL, workDir: work });
    const restored = new pg.Pool({ connectionString: SCRATCH });
    try {
      const tables = (await owner.query("SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY 1")).rows.map((r) => r.tablename as string);
      for (const t of tables) expect((await restored.query(`SELECT count(*)::int n FROM "${t}"`)).rows[0].n, t).toBe((await owner.query(`SELECT count(*)::int n FROM "${t}"`)).rows[0].n);
      const q = "SELECT relname FROM pg_class WHERE relkind='r' AND relnamespace='public'::regnamespace AND relforcerowsecurity ORDER BY 1";
      expect((await restored.query(q)).rows).toEqual((await owner.query(q)).rows);
      const trg = "SELECT tgname FROM pg_trigger WHERE NOT tgisinternal ORDER BY 1";
      expect((await restored.query(trg)).rows).toEqual((await owner.query(trg)).rows);
      expect((await restored.query("SELECT 1 FROM pg_trigger WHERE tgname='inference_requests_halted_start'")).rowCount).toBe(1);   // the CM-008 stop is still in the restored copy
      const app = new pg.Pool({ connectionString: APP_SCRATCH }); const c = await app.connect();
      try { await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]); expect((await c.query("SELECT brief FROM projects")).rows).toEqual([{ brief: "a-secret-brief" }]); await c.query("ROLLBACK"); } finally { c.release(); await app.end(); }
    } finally { await restored.end(); }
    expect(readdirSync(work)).toEqual([]);
  }, 120000);
  it("refuses a second restore into the same, now non-empty, database", async () => {
    expect(await reason(restoreToScratch({ backupId: manifest.backup_id, vault, key, scratchUrl: SCRATCH, workDir: work }))).toBe("TARGET_NOT_EMPTY");
  });
});
