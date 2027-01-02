import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import pg from "pg";

// CM-008: a database backup that leaves the database's own volume, is unreadable without a key kept elsewhere, and cannot be quietly changed.
//
// The dump is cut into 4 MiB chunks, each sealed with AES-256-GCM. A chunk's authenticated data names its position and whether it is the last,
// so chunks cannot be reordered, repeated or cut off at the end without the check failing. A manifest records the checksums and is signed with
// a key derived from the same secret, so a manifest cannot be swapped for another backup's. Nothing here ever prints or stores the key.
// The store (R2, later) only needs two operations, so it is a small interface; FsVault is the local one used by tests.
export interface Vault { put(name: string, bytes: Buffer): Promise<void>; get(name: string): Promise<Buffer>; }
export class FsVault implements Vault {
  constructor(private root: string) {}
  private p(name: string) { if (!/^[A-Za-z0-9._-]{1,120}$/.test(name)) throw new Error("bad vault name"); return join(this.root, name); }
  async put(name: string, bytes: Buffer) { await mkdir(this.root, { recursive: true }); await writeFile(this.p(name), bytes, { flag: "wx" }); }   // create-only: a backup is never overwritten
  async get(name: string) { return readFile(this.p(name)); }
}

export class BackupRefused extends Error { constructor(readonly reason: "KEY" | "MANIFEST" | "CHECKSUM" | "TRUNCATED" | "TAMPERED" | "TARGET_NOT_EMPTY" | "TARGET_IS_SOURCE" | "RESTORE_FAILED" | "TARGET_NAME", message: string) { super(message); } }
export type Manifest = { v: 1; backup_id: string; database: string; taken_at: string; key_id: string; plain_bytes: number; plain_sha256: string; sealed_bytes: number; sealed_sha256: string; chunk_bytes: number; tool: string; mac: string };

const MAGIC = Buffer.from("CMBK1"), CHUNK = 4 * 1024 * 1024, TAG = 16;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
export const newKey = () => randomBytes(32);
const sub = (key: Buffer, label: string) => Buffer.from(hkdfSync("sha256", key, Buffer.alloc(0), `cinemind-backup:${label}`, 32));
const macOf = (key: Buffer, m: Omit<Manifest, "mac">) => createHmac("sha256", sub(key, "manifest")).update(JSON.stringify(m, Object.keys(m).sort())).digest("hex");
const nonce = (prefix: Buffer, i: number) => { const n = Buffer.alloc(12); prefix.copy(n, 0, 0, 4); n.writeBigUInt64BE(BigInt(i), 4); return n; };
const aad = (header: Buffer, i: number, last: boolean) => Buffer.concat([header, Buffer.from(`${i}:${last ? 1 : 0}`)]);
const checkKey = (key: Buffer) => { if (!Buffer.isBuffer(key) || key.length !== 32) throw new BackupRefused("KEY", "The backup key must be 32 bytes."); };

// Seals a plain file. The whole sealed file is returned in memory only for the vault's put(); backups for a film company are megabytes, not terabytes.
export async function sealFile(plainPath: string, key: Buffer, meta: { database: string; keyId: string; tool: string }): Promise<{ sealed: Buffer; manifest: Manifest }> {
  checkKey(key);
  const fileId = randomBytes(16), header = Buffer.concat([MAGIC, fileId, Buffer.from([0, 0x40, 0, 0])]);   // chunk size 0x00400000 = 4 MiB, big-endian
  const enc = sub(key, "chunks"), plainHash = createHash("sha256"), parts: Buffer[] = [header];
  let plainBytes = 0, i = 0, carry = Buffer.alloc(0);
  const seal = (buf: Buffer, last: boolean) => { const c = createCipheriv("aes-256-gcm", enc, nonce(fileId, i)); c.setAAD(aad(header, i, last)); parts.push(Buffer.concat([c.update(buf), c.final(), c.getAuthTag()])); i++; };
  for await (const piece of createReadStream(plainPath, { highWaterMark: 1 << 20 })) {
    const b = piece as Buffer; plainHash.update(b); plainBytes += b.length; carry = Buffer.concat([carry, b]);
    while (carry.length > CHUNK) { seal(carry.subarray(0, CHUNK), false); carry = carry.subarray(CHUNK); }
  }
  seal(carry, true);                                                    // the last chunk may be empty; it still carries the "last" mark
  const sealed = Buffer.concat(parts);
  const body: Omit<Manifest, "mac"> = { v: 1, backup_id: randomUUID(), database: meta.database, taken_at: new Date().toISOString(), key_id: meta.keyId, plain_bytes: plainBytes, plain_sha256: plainHash.digest("hex"), sealed_bytes: sealed.length, sealed_sha256: sha(sealed), chunk_bytes: CHUNK, tool: meta.tool };
  return { sealed, manifest: { ...body, mac: macOf(key, body) } };
}

// Checks everything before trusting anything, writes the plain file only when every check has passed, and removes it again if a later one fails.
export async function openSealed(sealed: Buffer, manifest: Manifest, key: Buffer, outPath: string): Promise<void> {
  checkKey(key);
  const { mac, ...body } = manifest;
  const want = Buffer.from(macOf(key, body), "hex"), got = Buffer.from(String(mac ?? ""), "hex");
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new BackupRefused("MANIFEST", "The backup's manifest was not made with this key, or was changed.");
  if (sealed.length !== manifest.sealed_bytes || sha(sealed) !== manifest.sealed_sha256) throw new BackupRefused("CHECKSUM", "The stored backup does not match its checksum.");
  const header = sealed.subarray(0, 25);
  if (!header.subarray(0, 5).equals(MAGIC)) throw new BackupRefused("TAMPERED", "This is not a backup file.");
  const fileId = header.subarray(5, 21), enc = sub(key, "chunks"), size = CHUNK + TAG, hash = createHash("sha256"), out = createWriteStream(outPath, { flags: "wx", mode: 0o600 });
  let pos = 25, i = 0, total = 0;
  try {
    while (pos < sealed.length) {
      const end = Math.min(pos + size, sealed.length), last = end === sealed.length;
      const piece = sealed.subarray(pos, end); if (piece.length < TAG) throw new BackupRefused("TRUNCATED", "The backup ends in the middle of a block.");
      const d = createDecipheriv("aes-256-gcm", enc, nonce(fileId, i)); d.setAAD(aad(header, i, last)); d.setAuthTag(piece.subarray(piece.length - TAG));
      let plain: Buffer; try { plain = Buffer.concat([d.update(piece.subarray(0, piece.length - TAG)), d.final()]); } catch { throw new BackupRefused(last ? "TRUNCATED" : "TAMPERED", "A block of the backup did not pass its check."); }
      hash.update(plain); total += plain.length; if (!out.write(plain)) await new Promise<void>((r) => out.once("drain", () => r())); pos = end; i++;
    }
    if (total !== manifest.plain_bytes || hash.digest("hex") !== manifest.plain_sha256) throw new BackupRefused("CHECKSUM", "The restored bytes do not match the backup's recorded checksum.");
  } catch (e) { out.destroy(); await rm(outPath, { force: true }); throw e; }
  await new Promise<void>((res, rej) => out.end((err?: Error | null) => (err ? rej(err) : res())));
}

const dbName = (url: string) => decodeURIComponent(new URL(url).pathname.slice(1));
export const BACKUP_PREFIX = "cinemind-db-";
// Dumps, seals and stores a database. Needs pg_dump on the machine (set PG_BIN for a specific version).
export async function backupDatabase(o: { databaseUrl: string; vault: Vault; key: Buffer; keyId: string; workDir: string; pgDump?: string }): Promise<Manifest> {
  await mkdir(o.workDir, { recursive: true, mode: 0o700 });
  const plain = join(o.workDir, `dump-${randomUUID()}.pgdump`);
  try {
    execFileSync(o.pgDump ?? "pg_dump", ["-Fc", "--no-owner", "-f", plain, o.databaseUrl], { stdio: "pipe" });
    const { sealed, manifest } = await sealFile(plain, o.key, { database: dbName(o.databaseUrl), keyId: o.keyId, tool: "pg_dump -Fc" });
    await o.vault.put(`${BACKUP_PREFIX}${manifest.backup_id}.sealed`, sealed);
    await o.vault.put(`${BACKUP_PREFIX}${manifest.backup_id}.manifest.json`, Buffer.from(JSON.stringify(manifest, null, 2)));
    return manifest;
  } finally { await rm(plain, { force: true }); }                      // the plain dump never stays on disk
}

// Restores into a scratch database that must already exist, be empty, differ from the source, and have "scratch" or "restore" in its name.
export async function restoreToScratch(o: { backupId: string; vault: Vault; key: Buffer; scratchUrl: string; sourceUrl?: string; workDir: string; pgRestore?: string }): Promise<{ restoredBytes: number }> {
  const target = dbName(o.scratchUrl);
  if (!/(scratch|restore)/i.test(target)) throw new BackupRefused("TARGET_NAME", "A restore only goes into a database whose name says it is a scratch or restore copy.");
  if (o.sourceUrl && dbName(o.sourceUrl) === target && new URL(o.sourceUrl).host === new URL(o.scratchUrl).host) throw new BackupRefused("TARGET_IS_SOURCE", "The restore target is the database the backup came from.");
  const manifest = JSON.parse((await o.vault.get(`${BACKUP_PREFIX}${o.backupId}.manifest.json`)).toString("utf8")) as Manifest;
  const sealed = await o.vault.get(`${BACKUP_PREFIX}${o.backupId}.sealed`);
  await mkdir(o.workDir, { recursive: true, mode: 0o700 });
  const plain = join(o.workDir, `restore-${randomUUID()}.pgdump`);
  try {
    await openSealed(sealed, manifest, o.key, plain);                   // everything is checked before the database is touched
    const c = new pg.Client({ connectionString: o.scratchUrl }); await c.connect();
    try { if ((await c.query("SELECT count(*)::int n FROM pg_tables WHERE schemaname='public'")).rows[0].n > 0) throw new BackupRefused("TARGET_NOT_EMPTY", "The scratch database already has tables."); } finally { await c.end(); }
    const r = spawnSync(o.pgRestore ?? "pg_restore", ["--no-owner", "-d", o.scratchUrl, plain], { encoding: "utf8" });
    // A restore that did not run to its end is never a restore, whatever it printed: killed by a signal (an out-of-memory kill leaves no exit code and no message),
    // unable to start, or stopped without an exit status.
    if (r.error || r.signal || r.status === null) throw new BackupRefused("RESTORE_FAILED", `The restore did not finish (${r.error?.message ?? r.signal ?? "no exit status"}).`);
    if (r.status !== 0) {
      // A newer pg_dump writes a setting an older server does not know. That one harmless complaint is tolerated, and only when it explains every error
      // pg_restore says it ignored: a nonzero exit that is not fully accounted for is a failed restore.
      const lines = r.stderr.split("\n"), harmless = lines.filter((l) => /error:/.test(l) && /transaction_timeout/.test(l)).length;
      const other = lines.filter((l) => /error:/.test(l) && !/transaction_timeout/.test(l) && !/errors ignored on restore/.test(l));
      const ignored = Number(/errors ignored on restore: (\d+)/.exec(r.stderr)?.[1] ?? Number.NaN);
      if (other.length || !(harmless > 0 && ignored === harmless)) throw new BackupRefused("RESTORE_FAILED", `The restore failed (exit ${r.status}): ${other.slice(0, 3).join(" | ") || "the errors it reported were not all accounted for"}`);
    }
    return { restoredBytes: (await stat(plain)).size };
  } finally { await rm(plain, { force: true }); }
}
