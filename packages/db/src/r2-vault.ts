import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKUP_PREFIX, BackupRefused, openSealed, type Manifest, type Vault } from "./backup-vault";

// CM-009 (CM-R41): the sealed-backup vault on an object store such as Cloudflare R2. The encryption happens BEFORE anything reaches here (backup-vault.ts),
// with a key that never touches the store or its credentials, so the store sees only ciphertext and a signed manifest. Three separate credentials are
// expected, none of which can do the others' job:  writer (create objects only), restorer (read only), pruner (delete only, used by retention).
// Nothing here creates a bucket or a credential, and it has not been run against a real bucket (see the CM-009 register).
export interface ObjectStore {
  putIfAbsent(key: string, bytes: Buffer): Promise<"created" | "exists">;   // must be atomic: S3-style If-None-Match: *
  get(key: string): Promise<Buffer | null>;
  list(prefix: string): Promise<{ key: string; bytes: number }[]>;
  remove(key: string): Promise<void>;
}
export class R2Vault implements Vault {
  constructor(private store: ObjectStore, private prefix = "backups/") {}
  private k(name: string) { if (!/^[A-Za-z0-9._-]{1,120}$/.test(name)) throw new Error("bad vault name"); return `${this.prefix}${name}`; }
  async put(name: string, bytes: Buffer) { if ((await this.store.putIfAbsent(this.k(name), bytes)) === "exists") throw new Error("a backup with that name already exists and is never overwritten"); }
  async get(name: string) { const b = await this.store.get(this.k(name)); if (!b) throw new Error("no such backup object"); return b; }
  async names() { return (await this.store.list(this.prefix)).map((o) => ({ name: o.key.slice(this.prefix.length), bytes: o.bytes })); }
  async remove(name: string) { await this.store.remove(this.k(name)); }
}

export type BackupSet = { id: string; sealed: boolean; manifest: boolean };
// Which backups are complete (both objects) and which are half-written orphans. Orphans are reported, never silently used.
export async function listBackups(v: R2Vault): Promise<BackupSet[]> {
  const sets = new Map<string, BackupSet>();
  for (const { name } of await v.names()) {
    const m = new RegExp(`^${BACKUP_PREFIX}([0-9a-f-]{36})\\.(sealed|manifest\\.json)$`).exec(name); if (!m) continue;
    const s = sets.get(m[1]!) ?? { id: m[1]!, sealed: false, manifest: false }; if (m[2] === "sealed") s.sealed = true; else s.manifest = true; sets.set(m[1]!, s);
  }
  return [...sets.values()];
}

// Completeness check WITHOUT restoring: both objects exist, the manifest is signed by this key, the size and checksum match, and every block decrypts.
export async function verifyBackup(v: R2Vault, id: string, key: Buffer, workDir = tmpdir()): Promise<Manifest> {
  let manifest: Manifest, sealed: Buffer;
  try { manifest = JSON.parse((await v.get(`${BACKUP_PREFIX}${id}.manifest.json`)).toString("utf8")) as Manifest; } catch { throw new BackupRefused("MANIFEST", "The backup's manifest is missing or unreadable."); }
  try { sealed = await v.get(`${BACKUP_PREFIX}${id}.sealed`); } catch { throw new BackupRefused("TRUNCATED", "The backup has a manifest but its sealed data is missing."); }
  if (manifest.v !== 1 || manifest.backup_id !== id) throw new BackupRefused("MANIFEST", "The manifest is for a different backup or an unknown version.");
  const dir = await mkdtemp(join(workDir, "cm-verify-"));
  try { await openSealed(sealed, manifest, key, join(dir, "plain")); } finally { await rm(dir, { recursive: true, force: true }); }
  return manifest;
}

// Retention: keep the newest `keepLast` verified-complete backups AND anything younger than `keepDays`; delete the rest. Never deletes below `minKeep`,
// never touches a set it could not read the date of, and removes the sealed object before its manifest so a half-deleted set shows up as an orphan, not a lie.
export async function applyRetention(v: R2Vault, o: { keepLast: number; keepDays: number; minKeep?: number; now?: Date; dryRun?: boolean }): Promise<{ deleted: string[]; kept: string[]; unreadable: string[] }> {
  const minKeep = Math.max(1, o.minKeep ?? 2), now = (o.now ?? new Date()).getTime();
  const dated: { id: string; at: number }[] = [], unreadable: string[] = [];
  for (const s of (await listBackups(v)).filter((x) => x.sealed && x.manifest)) {
    try { dated.push({ id: s.id, at: Date.parse((JSON.parse((await v.get(`${BACKUP_PREFIX}${s.id}.manifest.json`)).toString("utf8")) as Manifest).taken_at) }); } catch { unreadable.push(s.id); }
  }
  dated.sort((a, b) => b.at - a.at);
  const keep = new Set(dated.filter((d, i) => i < Math.max(o.keepLast, minKeep) || (Number.isFinite(d.at) && now - d.at < o.keepDays * 86_400_000) || !Number.isFinite(d.at)).map((d) => d.id));
  const gone = dated.filter((d) => !keep.has(d.id)).map((d) => d.id);
  if (!o.dryRun) for (const id of gone) { await v.remove(`${BACKUP_PREFIX}${id}.sealed`); await v.remove(`${BACKUP_PREFIX}${id}.manifest.json`); }
  return { deleted: gone, kept: [...keep], unreadable };
}
