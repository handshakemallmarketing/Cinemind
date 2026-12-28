import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb, OWNER_URL } from "../../../packages/db/test/helpers";
import { backupDatabase, newKey, BACKUP_PREFIX, BackupRefused } from "../../../packages/db/src/backup-vault";
import { R2Vault, applyRetention, listBackups, verifyBackup, type ObjectStore } from "../../../packages/db/src/r2-vault";

// CM-009A (backup and recovery safety): the cases the first backup tests did not reach. Local fake object store, synthetic data, small local database.
// Nothing here touched a real bucket. Restoring and the survival of approvals and audit history are covered in r2-backup-recovery.test.ts.
class MemStore implements ObjectStore {
  m = new Map<string, Buffer>(); failPutMatching: RegExp | null = null; delay = 0;
  async putIfAbsent(k: string, b: Buffer) { if (this.delay) await new Promise((r) => setTimeout(r, this.delay)); if (this.failPutMatching?.test(k)) throw new Error("storage went away"); if (this.m.has(k)) return "exists" as const; this.m.set(k, Buffer.from(b)); return "created" as const; }
  async get(k: string) { return this.m.get(k) ?? null; }
  async list(p: string) { return [...this.m].filter(([k]) => k.startsWith(p)).map(([key, b]) => ({ key, bytes: b.length })); }
  async remove(k: string) { this.m.delete(k); }
}
let owner: pg.Pool; const work = mkdtempSync(join(tmpdir(), "cm-bs-work-")); const key = newKey();
const take = (v: R2Vault, k = key) => backupDatabase({ databaseUrl: OWNER_URL, vault: v, key: k, keyId: "k1", workDir: work });
beforeAll(async () => { ({ owner } = await freshDb()); await owner.query("INSERT INTO tenants(name) VALUES('A')"); }, 60000);
afterAll(async () => { await owner?.end(); });
const verifier = (v: R2Vault, k = key) => async (id: string) => { try { await verifyBackup(v, id, k, work); return true; } catch { return false; } };

describe("backup safety", () => {
  it("an upload that dies half way leaves an orphan that no restore, check or retention run treats as a backup, and a plain dump is never left on disk", async () => {
    const s = new MemStore(), v = new R2Vault(s); const good = await take(v);
    s.failPutMatching = /manifest\.json$/;                                      // the sealed object lands, then the store fails before the manifest
    await expect(take(v)).rejects.toThrow(/went away/); s.failPutMatching = null;
    const sets = await listBackups(v); expect(sets.length).toBe(2); expect(sets.filter((x) => x.sealed && x.manifest).map((x) => x.id)).toEqual([good.backup_id]);
    const orphan = sets.find((x) => x.id !== good.backup_id)!; await expect(verifyBackup(v, orphan.id, key, work)).rejects.toMatchObject({ reason: "MANIFEST" });
    const r = await applyRetention(v, { keepLast: 1, keepDays: 0, minKeep: 1, verify: verifier(v) }); expect(r.deleted).toEqual([]);
    expect(readdirSync(work).filter((f) => f.endsWith(".pgdump"))).toEqual([]);
  }, 90000);

  it("a manifest without its sealed data (the other half) fails the check as truncated, and is not counted either", async () => {
    const s = new MemStore(), v = new R2Vault(s); const a = await take(v); const b = await take(v); s.m.delete(`backups/${BACKUP_PREFIX}${b.backup_id}.sealed`);
    await expect(verifyBackup(v, b.backup_id, key, work)).rejects.toMatchObject({ reason: "TRUNCATED" });
    const r = await applyRetention(v, { keepLast: 1, keepDays: 0, minKeep: 1, verify: verifier(v) }); expect(r.deleted).toEqual([]); expect((await listBackups(v)).some((x) => x.id === a.backup_id && x.sealed && x.manifest)).toBe(true);
  }, 90000);

  it("retention NEVER removes the last verified backup: when the newest backups are corrupted, the older good ones are kept even under an aggressive policy", async () => {
    const s = new MemStore(), v = new R2Vault(s); const old1 = await take(v), old2 = await take(v), newest = await take(v);
    // newest is corrupted in place (a flipped byte in the encrypted content)
    const sk = `backups/${BACKUP_PREFIX}${newest.backup_id}.sealed`; const bytes = Buffer.from(s.m.get(sk)!); bytes[Math.floor(bytes.length / 2)]! ^= 0xff; s.m.set(sk, bytes);
    const verify = verifier(v); expect(await verify(newest.backup_id)).toBe(false);
    const r = await applyRetention(v, { keepLast: 1, keepDays: 0, minKeep: 1, now: new Date(Date.now() + 365 * 86_400_000), verify });
    expect(r.unverified).toEqual([newest.backup_id]); expect(r.deleted).not.toContain(old2.backup_id); void old1;
    const left = (await listBackups(v)).filter((x) => x.sealed && x.manifest).map((x) => x.id);
    expect(left).toContain(old2.backup_id);                                    // the newest GOOD backup stays
    expect(left).toContain(newest.backup_id);                                  // the corrupted one is kept for a person to look at, never silently deleted
    expect(await verify(old2.backup_id)).toBe(true);
  }, 120000);

  it("when NOTHING verifies (wrong key, or all corrupted) retention deletes nothing at all; without a verifier it refuses to delete", async () => {
    const s = new MemStore(), v = new R2Vault(s); await take(v); await take(v); await take(v);
    const wrongKey = await applyRetention(v, { keepLast: 1, keepDays: 0, minKeep: 1, now: new Date(Date.now() + 365 * 86_400_000), verify: verifier(v, newKey()) });
    expect(wrongKey.deleted).toEqual([]); expect(wrongKey.note).toMatch(/no backup could be verified/); expect((await listBackups(v)).length).toBe(3);
    const none = await applyRetention(v, { keepLast: 1, keepDays: 0, minKeep: 1, now: new Date(Date.now() + 365 * 86_400_000) }); expect(none.deleted).toEqual([]); expect(none.note).toMatch(/no verifier/);
  }, 120000);

  it("a backup that goes bad between the first look and the delete stops the run", async () => {
    const s = new MemStore(), v = new R2Vault(s); const a = await take(v), b = await take(v), c = await take(v); let calls = 0; const real = verifier(v);
    const flaky = async (id: string) => { calls++; return id === c.backup_id && calls > 3 ? false : real(id); };   // newest verifies the first time, fails on the re-check
    const r = await applyRetention(v, { keepLast: 1, keepDays: 0, minKeep: 1, now: new Date(Date.now() + 365 * 86_400_000), verify: flaky });
    void a; void b; expect(r.deleted).toEqual([]); expect(r.note).toMatch(/no longer verifies/); expect((await listBackups(v)).length).toBe(3);
  }, 120000);

  it("retention that does run deletes the oldest verified backups only, and leaves at least the minimum", async () => {
    const s = new MemStore(), v = new R2Vault(s); const ids: string[] = []; for (let i = 0; i < 4; i++) ids.push((await take(v)).backup_id);
    const r = await applyRetention(v, { keepLast: 1, keepDays: 0, minKeep: 2, now: new Date(Date.now() + 365 * 86_400_000), verify: verifier(v) });
    expect(r.deleted.length).toBe(2); expect((await listBackups(v)).filter((x) => x.sealed && x.manifest).length).toBe(2); for (const id of r.deleted) expect(await verifier(v)(id)).toBe(false);
  }, 120000);

  it("two backups taken at the same moment both complete under different names, neither overwrites the other, and both verify", async () => {
    const s = new MemStore(); s.delay = 30; const v = new R2Vault(s); const [a, b] = await Promise.all([take(v), take(v)]);
    expect(a.backup_id).not.toBe(b.backup_id); expect((await listBackups(v)).filter((x) => x.sealed && x.manifest).length).toBe(2); expect(await verifier(v)(a.backup_id)).toBe(true); expect(await verifier(v)(b.backup_id)).toBe(true);
    await expect(v.put(`${BACKUP_PREFIX}${a.backup_id}.sealed`, Buffer.from("overwrite"))).rejects.toThrow(/never overwritten/);
  }, 120000);

  it("the wrong key is refused with a clear reason and nothing is restored", async () => {
    const s = new MemStore(), v = new R2Vault(s); const a = await take(v);
    await expect(verifyBackup(v, a.backup_id, newKey(), work)).rejects.toBeInstanceOf(BackupRefused);
  }, 60000);
});
