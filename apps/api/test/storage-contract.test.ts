import { describe, it, expect, beforeEach } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsStorage, URL_TTL_SECONDS, type Storage } from "../src/storage";
import { ObjectStorage } from "../src/object-storage";
import { MemoryObjectClient } from "./helpers-object-store";

// One set of promises, tried against both stores: the local folder used in development and the object-store adapter.
// If the adapter passes everything the local one does, the rest of the system cannot tell them apart.
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const T = randomUUID(), OTHER = randomUUID();
const DATA = Buffer.from("placeholder bytes for the storage contract");

type Harness = { name: string; store: Storage; put(key: string, data: Buffer): Promise<void>; putBlob(key: string, data: Buffer): Promise<void>; has(key: string): Promise<boolean>; read(key: string): Promise<Buffer | null> };
function fsHarness(): Harness {
  const root = mkdtempSync(join(tmpdir(), "cm-contract-fs-")); const fs = new FsStorage(root);
  return { name: "local folder", store: fs, put: (k, d) => fs.putBytes(k, d), putBlob: async (k, d) => { mkdirSync(join(root, k, ".."), { recursive: true }); writeFileSync(join(root, k), d); }, has: async (k) => existsSync(join(root, k)), read: async (k) => (existsSync(join(root, k)) ? readFileSync(join(root, k)) : null) };
}
function objectHarness(): Harness & { client: MemoryObjectClient } {
  const client = new MemoryObjectClient();
  return { name: "object store", client, store: new ObjectStorage(client), put: async (k, d) => client.seed(k, d), putBlob: async (k, d) => client.seed(k, d), has: async (k) => client.objects.has(k), read: async (k) => client.objects.get(k) ?? null };
}
const upload = () => `tenant/${T}/${randomUUID()}`;
const blobKey = (data: Buffer, tenant = T) => `tenant/${tenant}/blobs/${sha(data)}`;

for (const make of [fsHarness, objectHarness] as (() => Harness)[]) {
  let h: Harness;
  describe(`storage contract: ${make().name}`, () => {
    beforeEach(() => { h = make(); });   // a store of its own for every promise, so one cannot leave something behind for the next
    it("makes a permanent copy of an upload that is exactly what was declared", async () => {
      const up = upload(); await h.put(up, DATA);
      expect(await h.store.verifyAndPromote(up, blobKey(DATA), { bytes: DATA.length, sha256: sha(DATA) })).toBe(true);
      expect(await h.read(blobKey(DATA))).toEqual(DATA);
    });
    it("refuses an upload whose bytes are not the declared ones, and makes nothing", async () => {
      const up = upload(); await h.put(up, DATA);
      const wrong = Buffer.from(DATA); wrong[0] = wrong[0]! ^ 1;   // the same length, one bit different: only the checksum can tell
      expect(await h.store.verifyAndPromote(up, blobKey(wrong), { bytes: wrong.length, sha256: sha(wrong) })).toBe(false);
      expect(await h.has(blobKey(wrong))).toBe(false);
    });
    it("refuses an upload larger or smaller than declared, and one that is missing", async () => {
      const up = upload(); await h.put(up, DATA);
      expect(await h.store.verifyAndPromote(up, blobKey(DATA), { bytes: DATA.length - 1, sha256: sha(DATA) })).toBe(false);
      expect(await h.store.verifyAndPromote(up, blobKey(DATA), { bytes: DATA.length + 1, sha256: sha(DATA) })).toBe(false);
      expect(await h.store.verifyAndPromote(upload(), blobKey(DATA), { bytes: DATA.length, sha256: sha(DATA) })).toBe(false);
      expect(await h.has(blobKey(DATA))).toBe(false);
    });
    it("promoting the same bytes twice is fine, and never replaces the permanent copy", async () => {
      const a = upload(), b = upload(); await h.put(a, DATA); await h.put(b, DATA);
      const exp = { bytes: DATA.length, sha256: sha(DATA) };
      expect(await h.store.verifyAndPromote(a, blobKey(DATA), exp)).toBe(true);
      expect(await h.store.verifyAndPromote(b, blobKey(DATA), exp)).toBe(true);
      expect(await h.read(blobKey(DATA))).toEqual(DATA);
    });
    it("will not promote into another company's space, or under a name that is not the hash", async () => {
      const up = upload(); await h.put(up, DATA); const exp = { bytes: DATA.length, sha256: sha(DATA) };
      await expect(h.store.verifyAndPromote(up, blobKey(DATA, OTHER), exp)).rejects.toThrow();
      await expect(h.store.verifyAndPromote(up, `tenant/${T}/blobs/${"0".repeat(64)}`, exp)).rejects.toThrow();
      await expect(h.store.verifyAndPromote(`tenant/${T}/blobs/${sha(DATA)}`, blobKey(DATA), exp)).rejects.toThrow();
      await expect(h.store.verifyAndPromote(up, blobKey(DATA), { bytes: 0, sha256: sha(DATA) })).rejects.toThrow();
    });
    it("raises an alarm, not a quiet overwrite, if the permanent name already holds different bytes", async () => {
      const up = upload(); await h.put(up, DATA);
      await h.putBlob(blobKey(DATA), Buffer.from("something else entirely")); // only reachable by corruption or tampering
      await expect(h.store.verifyAndPromote(up, blobKey(DATA), { bytes: DATA.length, sha256: sha(DATA) })).rejects.toThrow(/integrity conflict/);
    });
    it("gives a decoder a file with the right bytes, only for permanent copies", async () => {
      const up = upload(); await h.put(up, DATA); await h.store.verifyAndPromote(up, blobKey(DATA), { bytes: DATA.length, sha256: sha(DATA) });
      expect(await h.store.withLocalFile(blobKey(DATA), async (p) => readFileSync(p))).toEqual(DATA);
      await expect(h.store.withLocalFile(up, async () => 1)).rejects.toThrow();
    });
    it("stores a file the system made itself under its own hash, once, and refuses an empty one", async () => {
      const dir = mkdtempSync(join(tmpdir(), "cm-contract-src-")); const f = join(dir, "film.mp4"); writeFileSync(f, DATA);
      const a = await h.store.importFile(T, f), b = await h.store.importFile(T, f);
      expect(a).toEqual({ key: blobKey(DATA), bytes: DATA.length, sha256: sha(DATA) }); expect(b).toEqual(a);
      expect(await h.read(a.key)).toEqual(DATA);
      const e = join(dir, "empty"); writeFileSync(e, "");
      await expect(h.store.importFile(T, e)).rejects.toThrow();
    });
    it("signs uploads only for upload names and downloads only for permanent copies", async () => {
      await expect(h.store.signPut(`tenant/${T}/blobs/${sha(DATA)}`, "image/png", 10)).rejects.toThrow();
      await expect(h.store.signGet(upload())).rejects.toThrow();
      expect(await h.store.signPut(upload(), "image/png", 10)).toEqual(expect.any(String));
      expect(await h.store.signGet(blobKey(DATA))).toEqual(expect.any(String));
    });
    it("removes only uploads", async () => {
      const up = upload(); await h.put(up, DATA); await h.store.remove(up);
      expect(await h.has(up)).toBe(false);
      await expect(h.store.remove(blobKey(DATA))).rejects.toThrow();
    });
  });
}

describe("object-store adapter, beyond what the local folder can show", () => {
  const exp = { bytes: DATA.length, sha256: sha(DATA) };
  it("publishes the bytes it checked, even if the upload is rewritten the moment after it was read", async () => {
    const o = objectHarness(); const up = upload(); await o.put(up, DATA);
    o.client.afterRead = (k) => { if (k === up) o.client.seed(up, Buffer.from("rewritten by whoever holds the upload link")); };
    expect(await o.store.verifyAndPromote(up, blobKey(DATA), exp)).toBe(true);
    expect(await o.read(blobKey(DATA))).toEqual(DATA);              // the checked bytes, not the rewrite
    expect(sha((await o.read(blobKey(DATA)))!)).toBe(sha(DATA));
  });
  it("asks the store to check the bytes itself, and never copies from the mutable upload", async () => {
    const o = objectHarness(); const up = upload(); await o.put(up, DATA);
    await o.store.verifyAndPromote(up, blobKey(DATA), exp);
    expect(o.client.puts).toEqual([blobKey(DATA)]);                 // created from the private file; the fake rejects a mismatch (see below)
  });
  it("hands out short links limited to one name, one size and one type", async () => {
    const o = objectHarness(); const up = upload();
    await o.store.signPut(up, "video/mp4", 12345); await o.store.signGet(blobKey(DATA));
    expect(o.client.presigned).toEqual([{ op: "put", key: up, mime: "video/mp4", bytes: 12345, ttlSeconds: URL_TTL_SECONDS }, { op: "get", key: blobKey(DATA), ttlSeconds: URL_TTL_SECONDS }]);
    await expect(o.store.signPut(up, "", 5)).rejects.toThrow();
    await expect(o.store.signPut(up, "video/mp4", 0)).rejects.toThrow();
    await expect(o.store.signPut(up, "video/mp4", 3 * 1024 ** 3)).rejects.toThrow();
  });
  it("refuses to give a decoder a blob whose bytes no longer match its name", async () => {
    const o = objectHarness(); o.client.seed(blobKey(DATA), Buffer.from("the store returned the wrong bytes"));
    await expect(o.store.withLocalFile(blobKey(DATA), async () => "decoded")).rejects.toThrow(/does not match its name/);
    await expect(o.store.withLocalFile(blobKey(Buffer.from("never stored")), async () => 1)).rejects.toThrow(/not found/);
  });
  it("leaves no private copy behind, whether the work succeeds or fails", async () => {
    const o = objectHarness(); const up = upload(); await o.put(up, DATA); await o.store.verifyAndPromote(up, blobKey(DATA), exp);
    const before = () => readdirSync(tmpdir()).filter((n) => n.startsWith("cm-object-")).length;
    const n0 = before(); let seen = "";
    await o.store.withLocalFile(blobKey(DATA), async (p) => { seen = p; expect(existsSync(p)).toBe(true); expect(statSync(p).mode & 0o077).toBe(0); });
    await expect(o.store.withLocalFile(blobKey(DATA), async () => { throw new Error("decoder crashed"); })).rejects.toThrow("decoder crashed");
    await o.store.verifyAndPromote(upload(), blobKey(DATA), exp);   // a missing upload
    expect(existsSync(seen)).toBe(false);
    expect(before()).toBe(n0);
  });
  it("lets the store reject bytes that do not match what it was told to expect", async () => {
    const c = new MemoryObjectClient(); const dir = mkdtempSync(join(tmpdir(), "cm-contract-src-")); const f = join(dir, "x"); writeFileSync(f, DATA);
    await expect(c.putIfAbsentFromFile(blobKey(DATA), f, { bytes: DATA.length, sha256: "0".repeat(64) })).rejects.toThrow(/checksum/);
    expect(c.objects.size).toBe(0);
  });
});
