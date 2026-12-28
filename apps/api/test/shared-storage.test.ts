import { describe, expect, it } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { openStorage, StorageConfigError, isHosted } from "../src/storage-open";
import { ObjectStorage } from "../src/object-storage";
import { blobPattern } from "../src/storage";
import { MemoryObjectClient } from "./helpers-object-store";

// CM-R31: the API and the standalone worker are two services. They must open storage the same way, share no local disk, and refuse to start
// hosted without the shared store.
const R2 = { R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_BUCKET: "cinemind-test-bucket", R2_ACCESS_KEY_ID: "k", R2_SECRET_ACCESS_KEY: "s" };
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

describe("storage configuration is shared and fails closed", () => {
  it("opens a folder for local work and refuses a folder when hosted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-open-"));
    expect((await openStorage({ STORE_DIR: dir })).kind).toBe("folder");
    expect((await openStorage({ STORAGE_DIR: dir })).kind).toBe("folder");       // the worker's older setting name still works
    await expect(openStorage({ STORE_DIR: dir, CM_HOSTED: "1" })).rejects.toThrow(/hosted environment and the R2 settings are missing/);
    await expect(openStorage({ STORE_DIR: dir, RAILWAY_ENVIRONMENT_ID: "x" })).rejects.toThrow(/hosted/);
    await expect(openStorage({ CM_HOSTED: "1" })).rejects.toThrow(StorageConfigError);
    await expect(openStorage({})).rejects.toThrow(/Nowhere to keep files/);
    expect(isHosted({ RAILWAY_ENVIRONMENT_NAME: "x" })).toBe(true); expect(isHosted({})).toBe(false);
  });
  it("refuses half-set R2 settings and a folder set alongside R2, without any network call", async () => {
    await expect(openStorage({ R2_BUCKET: "cinemind-test-bucket" }, { check: false })).rejects.toThrow(/all four/);
    await expect(openStorage({ ...R2, STORE_DIR: "/tmp/x" }, { check: false })).rejects.toThrow(/Use one/);
    expect((await openStorage(R2, { check: false })).kind).toBe("r2");
  });
  it("the standalone worker exits at start-up, hosted without R2, before touching the database", () => {
    const r = spawnSync(join(process.cwd(), "node_modules/.bin/tsx"), ["apps/api/src/inference/worker-main.ts"], { encoding: "utf8", env: { PATH: process.env.PATH, DATABASE_URL: "postgres://nobody@127.0.0.1:1/none", TENANT_ID: randomUUID(), WORKER_ID: "w", CM_HOSTED: "1", STORE_DIR: "/tmp/cm-nope" }, timeout: 30000 });
    expect(r.status).toBe(1); expect(r.stderr).toMatch(/Cannot start: This is a hosted environment/);
  });
});

describe("two services over one bucket, with no shared disk", () => {
  const bucket = new MemoryObjectClient(); const api = new ObjectStorage(bucket); const worker = new ObjectStorage(bucket);   // each has its own temp space
  const T1 = randomUUID(), T2 = randomUUID();
  it("an artifact the worker makes is addressed by company and checksum, and the API reads back the same bytes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-w-")); const f = join(dir, "render.bin"); const data = Buffer.from("rendered by the worker"); writeFileSync(f, data);
    const made = await worker.importFile(T1, f);
    expect(made.sha256).toBe(sha(data)); expect(made.key).toMatch(blobPattern); expect(made.key).toBe(`tenant/${T1}/blobs/${sha(data)}`);
    await api.withLocalFile(made.key, async (p) => { expect(sha(await readFile(p))).toBe(made.sha256); });
    expect(await api.signGet(made.key)).toContain(made.key);
  });
  it("is immutable: the same bytes are not stored twice and a different company gets its own address", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-w-")); const f = join(dir, "same.bin"); writeFileSync(f, "same bytes");
    const a = await worker.importFile(T1, f), again = await api.importFile(T1, f), other = await api.importFile(T2, f);
    expect(again.key).toBe(a.key); expect(other.key).not.toBe(a.key); expect(other.key).toContain(T2);
    expect(bucket.puts.filter((k) => k === a.key)).toHaveLength(1);
  });
  it("refuses an object whose bytes no longer match its checksum, whichever service reads it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cm-w-")); const f = join(dir, "x.bin"); writeFileSync(f, "original");
    const made = await worker.importFile(T1, f);
    bucket.seed(made.key, Buffer.from("tampered!"));
    await expect(api.withLocalFile(made.key, async () => "read")).rejects.toThrow();
  });
});
