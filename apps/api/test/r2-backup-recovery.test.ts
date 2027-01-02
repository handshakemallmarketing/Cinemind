import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_URL, freshDb, OWNER_URL } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint } from "../../../packages/db/test/registry-fixture";
import { backupDatabase, restoreToScratch, newKey, BackupRefused, BACKUP_PREFIX } from "../../../packages/db/src/backup-vault";
import { R2Vault, verifyBackup, listBackups, applyRetention, type ObjectStore } from "../../../packages/db/src/r2-vault";
import { S3ObjectStore } from "../src/r2-object-store";
import { FsStorage } from "../src/storage";
import { submit, runNext, suspendInference } from "../src/inference/gateway";
import { assetVersion } from "./helpers-cast";
import { insertRights } from "../src/rights";
import { withTenant } from "../../../packages/db/src/withTenant";

// CM-009 (CM-R41): sealed backups through the R2 adapter, then an independent restore, then proof that what a company must be able to rely on came back.
// The "bucket" here is an in-memory fake that behaves like an object store (atomic create-only, listing, delete). NOTHING here touched Cloudflare R2:
// the adapter has not been run against a real bucket, and the measured backup/restore times below are from a tiny local database.
class MemStore implements ObjectStore {
  m = new Map<string, Buffer>();
  async putIfAbsent(k: string, b: Buffer) { if (this.m.has(k)) return "exists" as const; this.m.set(k, Buffer.from(b)); return "created" as const; }
  async get(k: string) { return this.m.get(k) ?? null; }
  async list(p: string) { return [...this.m].filter(([k]) => k.startsWith(p)).map(([key, b]) => ({ key, bytes: b.length })); }
  async remove(k: string) { this.m.delete(k); }
}
const SCRATCH = OWNER_URL.replace("/cinemind_test", "/cinemind_r2_scratch"), APP_SCRATCH = APP_URL.replace("/cinemind_test", "/cinemind_r2_scratch");
const admin = async (sql: string) => { const c = new pg.Client({ connectionString: OWNER_URL.replace("/cinemind_test", "/postgres") }); await c.connect(); try { await c.query(sql); } finally { await c.end(); } };
const fresh = async () => { await admin("DROP DATABASE IF EXISTS cinemind_r2_scratch WITH (FORCE)"); await admin("CREATE DATABASE cinemind_r2_scratch"); };
const reason = async (p: Promise<unknown>) => { try { await p; return "ACCEPTED"; } catch (e) { if (e instanceof BackupRefused) return e.reason; return `OTHER:${(e as Error).message}`; } };
const USER = "00000000-0000-0000-0000-0000000000a1";
const work = mkdtempSync(join(tmpdir(), "cm-r2b-work-")), store = new MemStore(), vault = new R2Vault(store), key = newKey();
let owner: pg.Pool, app: pg.Pool, A: string, B: string, id = "", jobId = "", revokedRights = "";

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  const PA = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'a-secret-brief') RETURNING id", [A])).rows[0].id;
  await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b-secret-brief')", [B]);
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000)", [A]);
  await owner.query("SELECT provision_simulated_node('sim-r2', 'Simulated', 48, 1)");
  const { reviewer } = await reviewers(owner); const ck = await syntheticCheckpoint(owner, reviewer, "r2-video");
  const st = new FsStorage(mkdtempSync(join(tmpdir(), "cm-r2b-st-")));
  const v = await assetVersion(owner, A);
  revokedRights = await withTenant(app, A, (c) => insertRights(c, A, USER, { kind: "asset_version", id: v }, { source: "fixture", purposes: ["internal_review"], regions: ["WORLD"] }));
  await owner.query("INSERT INTO rights_events(tenant_id, rights_id, kind, reason) VALUES ($1,$2,'REVOKED','withdrawn before backup')", [A, revokedRights]);
  jobId = (await submit(app, { tenantId: A, principalId: USER, projectId: PA, kind: "text_to_video", role: "preview", checkpointId: ck.id, manifestSha256: ck.manifest, mode: "simulation", territory: "GH", use: "internal_testing", idempotencyKey: "r2-backup-job-1", payload: { prompt: "x", seconds: 1 } })).id;
  expect(await runNext(app, A, { storage: st, workerId: "r2w", sleep: async () => undefined })).toMatchObject({ outcome: "succeeded" });
  await suspendInference(app, A, USER, "backup test: a stop must survive a restore");
  await fresh();
}, 120000);
afterAll(async () => { await owner?.end(); await app?.end(); await admin("DROP DATABASE IF EXISTS cinemind_r2_scratch WITH (FORCE)"); });

describe("CM-R41: sealed backup to an object store and independent recovery", () => {
  it("writes a sealed object and a signed manifest under a separate prefix, shows the store nothing readable, and measures its own time", async () => {
    const t0 = Date.now(); const m = await backupDatabase({ databaseUrl: OWNER_URL, vault, key, keyId: "k-2026-01", workDir: work }); const ms = Date.now() - t0;
    id = m.backup_id;
    expect([...store.m.keys()].sort()).toEqual([`backups/${BACKUP_PREFIX}${id}.manifest.json`, `backups/${BACKUP_PREFIX}${id}.sealed`]);
    for (const b of store.m.values()) { expect(b.includes(Buffer.from("a-secret-brief"))).toBe(false); expect(b.includes(Buffer.from(key))).toBe(false); }
    expect(readdirSync(work)).toEqual([]);
    console.log(`CM-R41 measured (local, tiny database, fake store): backup ${ms} ms, ${m.sealed_bytes} sealed bytes`);
  }, 60000);
  it("a backup is create-only: it can never be overwritten, and a completeness check passes only for a whole, correctly signed backup", async () => {
    await expect(vault.put(`${BACKUP_PREFIX}${id}.sealed`, Buffer.from("x"))).rejects.toThrow(/never overwritten/);
    expect((await verifyBackup(vault, id, key)).backup_id).toBe(id);
    expect(await reason(verifyBackup(vault, id, newKey()))).toBe("MANIFEST");                               // a different key cannot even read the manifest as genuine
    expect(await reason(verifyBackup(vault, "00000000-0000-4000-8000-000000000000", key))).toBe("MANIFEST");
  });
  it("corruption, truncation, a missing half and a swapped manifest are all refused, and the restore never starts", async () => {
    const sealedKey = `backups/${BACKUP_PREFIX}${id}.sealed`, orig = store.m.get(sealedKey)!;
    const flipped = Buffer.from(orig); flipped[200] = flipped[200]! ^ 1; store.m.set(sealedKey, flipped);
    expect(await reason(verifyBackup(vault, id, key))).toBe("CHECKSUM");
    store.m.set(sealedKey, orig.subarray(0, orig.length - 40));
    expect(await reason(verifyBackup(vault, id, key))).toBe("CHECKSUM");
    store.m.delete(sealedKey);
    expect(await reason(verifyBackup(vault, id, key))).toBe("TRUNCATED");
    expect((await listBackups(vault)).find((s) => s.id === id)).toEqual({ id, sealed: false, manifest: true });   // reported as an orphan
    expect(await reason(restoreToScratch({ backupId: id, vault, key, scratchUrl: SCRATCH, sourceUrl: OWNER_URL, workDir: work }))).toMatch(/OTHER|CHECKSUM|TRUNC/);
    store.m.set(sealedKey, orig);
    expect((await verifyBackup(vault, id, key)).backup_id).toBe(id);
  });
  it("restores only into an empty scratch database that is not the source", async () => {
    expect(await reason(restoreToScratch({ backupId: id, vault, key, scratchUrl: OWNER_URL, workDir: work }))).toBe("TARGET_NAME");
    expect(await reason(restoreToScratch({ backupId: id, vault, key, scratchUrl: SCRATCH, sourceUrl: SCRATCH, workDir: work }))).toBe("TARGET_IS_SOURCE");
    expect(await reason(restoreToScratch({ backupId: id, vault, key: newKey(), scratchUrl: SCRATCH, sourceUrl: OWNER_URL, workDir: work }))).toBe("MANIFEST");
  });
  // CM-009A review round 2 (Codex, reviewing 4e7aa29): a restore that did not finish must never be reported as a restore, whatever it printed.
  it("a restore process that was killed, or that failed without saying why, is refused; only the one known harmless complaint is tolerated, and only if it accounts for every error", async () => {
    const bin = mkdtempSync(join(tmpdir(), "cm-r2b-bin-")); const script = (name: string, body: string) => { const f = join(bin, name); writeFileSync(f, `#!/bin/sh\n${body}\n`, { mode: 0o700 }); return f; };
    const run = (pgRestore: string) => reason(restoreToScratch({ backupId: id, vault, key, scratchUrl: SCRATCH, sourceUrl: OWNER_URL, workDir: work, pgRestore }));
    const harmless = 'echo "pg_restore: error: could not execute query: ERROR:  unrecognized configuration parameter \\"transaction_timeout\\"" >&2';
    expect(await run(script("killed.sh", "kill -9 $$"))).toBe("RESTORE_FAILED");                                                        // out of memory: no exit code, nothing on stderr
    expect(await run(script("silent.sh", "exit 1"))).toBe("RESTORE_FAILED");                                                           // failed and said nothing
    expect(await run(script("never-started.sh", "exit 127"))).toBe("RESTORE_FAILED");
    expect(await run(join(bin, "no-such-binary"))).toBe("RESTORE_FAILED");                                                            // could not even start
    expect(await run(script("unexplained.sh", `${harmless}\necho "pg_restore: warning: errors ignored on restore: 3" >&2\nexit 1`))).toBe("RESTORE_FAILED");   // three errors, only one explained
    expect(await run(script("harmless-only.sh", `${harmless}\necho "pg_restore: warning: errors ignored on restore: 1" >&2\nexit 1`))).toBe("ACCEPTED");
    expect(await run(script("clean.sh", "exit 0"))).toBe("ACCEPTED");
    expect(readdirSync(work).filter((f) => f.endsWith(".pgdump"))).toEqual([]);                                                        // the plain dump never stays on disk
  });
  it("after recovery the tenants, approvals and withdrawals, the decided job and its artifact reference, the audit history and the emergency stop are all back, and companies are still apart", async () => {
    const t0 = Date.now();
    await restoreToScratch({ backupId: id, vault, key, scratchUrl: SCRATCH, sourceUrl: OWNER_URL, workDir: work });
    console.log(`CM-R41 measured (local, tiny database): restore ${Date.now() - t0} ms`);
    const r = new pg.Pool({ connectionString: SCRATCH });
    try {
      const same = async (sql: string, args: unknown[] = []) => expect((await r.query(sql, args)).rows).toEqual((await owner.query(sql, args)).rows);
      await same("SELECT id, name FROM tenants ORDER BY id");
      await same("SELECT id, kind, reason FROM rights_events ORDER BY id");                                   // the withdrawal survived
      await same("SELECT id, status, output_sha256, output_key, output_mime, attempts FROM inference_requests ORDER BY id");   // the job and its artifact reference
      await same("SELECT id, event, code FROM inference_receipts ORDER BY id");                                // the whole audit trail, in order
      await same("SELECT tenant_id, reason FROM inference_halts");                                             // a stopped company is still stopped after recovery
      const job = (await r.query("SELECT status, output_key FROM inference_requests WHERE id=$1", [jobId])).rows[0]; expect(job.status).toBe("succeeded"); expect(job.output_key).toMatch(/^tenant\/[0-9a-f-]+\/blobs\/[0-9a-f]{64}$/);
      for (const t of ["inference_requests", "inference_receipts", "worker_uploads", "worker_token_grants", "inference_halts", "projects", "rights_records"]) expect((await r.query("SELECT relforcerowsecurity f FROM pg_class WHERE relname=$1", [t])).rows[0].f, t).toBe(true);
      expect((await r.query("SELECT count(*)::int n FROM pg_trigger WHERE tgname IN ('inference_requests_halted_start','worker_uploads_guard')")).rows[0].n).toBe(2);
      await expect(r.query("INSERT INTO inference_halts(tenant_id, halted_by, reason) VALUES ($1,$2,'x')", [B, USER])).resolves.toBeDefined();
      // a restored database still refuses new work for the stopped company, and still hides one company from another
      const a = new pg.Pool({ connectionString: APP_SCRATCH }); const c = await a.connect();
      try {
        await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [B]);
        expect((await c.query("SELECT brief FROM projects")).rows).toEqual([{ brief: "b-secret-brief" }]);
        expect((await c.query("SELECT count(*)::int n FROM inference_requests")).rows[0].n).toBe(0); await c.query("ROLLBACK");
        await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
        await expect(c.query("INSERT INTO inference_requests(tenant_id, project_id, kind, role, checkpoint_id, manifest_sha256, mode, territory, intended_use, idempotency_key, request_hash, payload, estimate_micros, deadline_at, created_by) SELECT tenant_id, project_id, kind, role, checkpoint_id, manifest_sha256, mode, territory, intended_use, 'after-restore-1', request_hash, payload, estimate_micros, now()+interval '1 hour', created_by FROM inference_requests LIMIT 1")).rejects.toThrow(/INFERENCE_SUSPENDED/);
        await c.query("ROLLBACK");
      } finally { c.release(); await a.end(); }
    } finally { await r.end(); }
    expect(readdirSync(work)).toEqual([]);
  }, 120000);
  it("retention keeps the newest and the recent, never goes below the minimum, never touches what it cannot read, and a dry run deletes nothing", async () => {
    const s = new MemStore(), v = new R2Vault(s); const day = 86_400_000, now = new Date("2026-06-30T00:00:00Z");
    const put = async (n: number, ageDays: number, o: { manifest?: boolean; bad?: boolean } = {}) => {
      const bid = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      await v.put(`${BACKUP_PREFIX}${bid}.sealed`, Buffer.from("s"));
      if (o.manifest !== false) await v.put(`${BACKUP_PREFIX}${bid}.manifest.json`, Buffer.from(o.bad ? "{not json" : JSON.stringify({ taken_at: new Date(now.getTime() - ageDays * day).toISOString() })));
      return bid;
    };
    const ids = [await put(1, 100), await put(2, 50), await put(3, 20), await put(4, 5), await put(5, 1)]; const unreadable = await put(6, 0, { bad: true });
    const verify = async (bid: string) => bid !== unreadable;   // stand-in verifier: every readable set is whole (real verification is tested below)
    const dry = await applyRetention(v, { keepLast: 2, keepDays: 10, now, dryRun: true, verify });
    expect(dry.deleted.sort()).toEqual([ids[0], ids[1], ids[2]].sort()); expect(dry.unreadable).toEqual([unreadable]); expect((await listBackups(v)).length).toBe(6);
    const real = await applyRetention(v, { keepLast: 2, keepDays: 10, now, verify });
    expect(real.deleted.length).toBe(3); expect((await listBackups(v)).map((x) => x.id).sort()).toEqual([ids[3], ids[4], unreadable].sort());
    const tiny = await applyRetention(v, { keepLast: 0, keepDays: 0, minKeep: 2, now, verify });                    // an aggressive policy still leaves two
    expect((await listBackups(v)).length).toBeGreaterThanOrEqual(2); expect(tiny.deleted.length).toBe(0);
  });
  it("the S3 store adapter makes create-only atomic and reads a missing object as missing, using a fake sender (no network)", async () => {
    const objs = new Map<string, Buffer>(); const sent: string[] = [];
    const sender = { send: async (cmd: any) => {
      const n = cmd.constructor.name; sent.push(n);
      if (n === "PutObjectCommand") { if (cmd.input.IfNoneMatch === "*" && objs.has(cmd.input.Key)) throw Object.assign(new Error("x"), { $metadata: { httpStatusCode: 412 } }); objs.set(cmd.input.Key, Buffer.from(cmd.input.Body)); return {}; }
      if (n === "GetObjectCommand") { const b = objs.get(cmd.input.Key); if (!b) throw Object.assign(new Error("n"), { name: "NoSuchKey" }); return { Body: { transformToByteArray: async () => new Uint8Array(b) } }; }
      if (n === "ListObjectsV2Command") return { Contents: [...objs].filter(([k]) => k.startsWith(cmd.input.Prefix)).map(([Key, b]) => ({ Key, Size: b.length })), IsTruncated: false };
      if (n === "DeleteObjectCommand") { objs.delete(cmd.input.Key); return {}; }
      throw new Error("unexpected " + n); } };
    const s = new S3ObjectStore("backup-bucket", sender as never);
    expect(await s.putIfAbsent("k", Buffer.from("a"))).toBe("created"); expect(await s.putIfAbsent("k", Buffer.from("b"))).toBe("exists");
    expect((await s.get("k"))!.toString()).toBe("a"); expect(await s.get("nope")).toBeNull();
    expect(await s.list("")).toEqual([{ key: "k", bytes: 1 }]); await s.remove("k"); expect(await s.get("k")).toBeNull();
    expect(sent).not.toContain("CreateBucketCommand");
  });
});
