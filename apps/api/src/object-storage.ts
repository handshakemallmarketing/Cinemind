import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, copyFile, mkdtemp, rm } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { blobPattern, uploadPattern, URL_TTL_SECONDS, type Storage } from "./storage";

// The storage contract for a private bucket (S3 or anything that speaks it), written against a small client so the rules
// live here and can be tested with no network, no account and no credentials. A real client is a thin wrapper that maps these
// six calls onto the store; nothing in this file knows which store it is.
export interface ObjectClient {
  head(key: string): Promise<{ bytes: number } | null>;
  // null when there is no such object.
  getStream(key: string): Promise<Readable | null>;
  // Creates the object only if nothing is there (S3: `If-None-Match: *`), and asks the store to check the bytes against
  // the SHA-256 as it receives them. Never replaces. "exists" means the key was already taken.
  putIfAbsentFromFile(key: string, localPath: string, expected: { bytes: number; sha256: string }): Promise<"created" | "exists">;
  delete(key: string): Promise<void>;
  // A time-limited link that accepts only this size and type, and only for this one key.
  presignPut(key: string, opts: { mime: string; bytes: number; ttlSeconds: number }): Promise<string>;
  presignGet(key: string, opts: { ttlSeconds: number }): Promise<string>;
}

class UploadMismatch extends Error {}
const MAX_BYTES = 2 * 1024 ** 3;

// The same promises as FsStorage, on a store where nothing can be linked or renamed:
//  - an upload is read ONCE into a private file, and that file, not the upload, is what is checked and what is published, so
//    a rewrite of the upload after the check cannot change what becomes the permanent copy;
//  - a permanent blob is created only if the key is free, and is named by its own SHA-256, so it can never be replaced;
//  - every read of a blob back into the machine is checked against the hash in its name.
export class ObjectStorage implements Storage {
  constructor(private client: ObjectClient) {}
  // A read of a key that never exists: a store that answers "not found" is up; one that errors is not.
  async ready() { await this.client.head("health/probe"); }

  private upload(key: string) { if (!uploadPattern.test(key)) throw new Error("not an upload key"); return key; }
  private blob(key: string) { const m = blobPattern.exec(key); if (!m) throw new Error("not a verified blob key"); return { key, tenant: m[1]!, sha256: m[2]! }; }
  private async scratch<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), "cm-object-"));   // mkdtemp makes it private to this process (mode 0700)
    try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
  }

  async signPut(key: string, mime: string, bytes: number) {
    this.upload(key);
    if (typeof mime !== "string" || !mime || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > MAX_BYTES) throw new Error("invalid upload declaration");
    return this.client.presignPut(key, { mime, bytes, ttlSeconds: URL_TTL_SECONDS });
  }
  async signGet(key: string) { this.blob(key); return this.client.presignGet(key, { ttlSeconds: URL_TTL_SECONDS }); }
  async remove(key: string) { await this.client.delete(this.upload(key)); }

  // Reads the upload once into `dest`, refusing anything larger than declared, and returns what it actually read.
  private async snapshot(key: string, dest: string, limit: number) {
    const src = await this.client.getStream(key);
    if (!src) return null;
    let count = 0; const hash = createHash("sha256");
    const check = new Transform({ transform(chunk: Buffer, _e, cb) { count += chunk.length; if (count > limit) return cb(new UploadMismatch("size exceeds declaration")); hash.update(chunk); cb(null, chunk); } });
    try { await pipeline(src, check, createWriteStream(dest, { flags: "wx", mode: 0o600 })); }
    catch (err) { if (err instanceof UploadMismatch) return null; throw err; }
    return { bytes: count, sha256: hash.digest("hex") };
  }

  async verifyAndPromote(from: string, to: string, expected: { bytes: number; sha256: string }) {
    this.upload(from);
    const b = this.blob(to), fromTenant = uploadPattern.exec(from)?.[0].split("/")[1];
    if (b.tenant !== fromTenant || b.sha256 !== expected.sha256 || !Number.isSafeInteger(expected.bytes) || expected.bytes <= 0 || expected.bytes > MAX_BYTES) throw new Error("invalid promotion");
    return this.scratch(async (dir) => {
      const stage = join(dir, "snapshot");
      const got = await this.snapshot(from, stage, expected.bytes);
      if (!got || got.bytes !== expected.bytes || got.sha256 !== expected.sha256) return false;
      await chmod(stage, 0o400);
      await this.publish(to, stage, expected);
      return true;
    });
  }

  // Create the permanent copy only if the key is free. If it is taken, it must already be exactly these bytes; anything else
  // means the store holds something it should not, and that is an error, never a silent overwrite.
  private async publish(key: string, stage: string, expected: { bytes: number; sha256: string }) {
    if ((await this.client.putIfAbsentFromFile(key, stage, expected)) === "created") return;
    const head = await this.client.head(key);
    if (head?.bytes !== expected.bytes || (await this.hashOf(key)) !== expected.sha256) throw new Error("immutable blob integrity conflict");
  }
  private async hashOf(key: string) {
    const s = await this.client.getStream(key); if (!s) return null;
    const h = createHash("sha256"); for await (const chunk of s) h.update(chunk as Buffer); return h.digest("hex");
  }

  async importFile(tenantId: string, localPath: string) {
    return this.scratch(async (dir) => {
      // Copy first, then hash the copy: what is named, checked and uploaded is one file that nobody else can change.
      const stage = join(dir, "snapshot");
      await copyFile(localPath, stage, fsConstants.COPYFILE_EXCL); await chmod(stage, 0o400);
      const hash = createHash("sha256"); let bytes = 0;
      for await (const chunk of createReadStream(stage)) { hash.update(chunk as Buffer); bytes += (chunk as Buffer).length; }
      if (bytes <= 0) throw new Error("empty file");
      const sha256 = hash.digest("hex"), key = `tenant/${tenantId}/blobs/${sha256}`;
      this.blob(key);
      await this.publish(key, stage, { bytes, sha256 });
      return { key, bytes, sha256 };
    });
  }

  // A decoder needs a real file. It gets a private copy that is checked against the hash in the blob's name before the decoder sees it.
  async withLocalFile<T>(key: string, fn: (path: string) => Promise<T>) {
    const b = this.blob(key);
    return this.scratch(async (dir) => {
      const path = join(dir, "blob");
      const src = await this.client.getStream(b.key);
      if (!src) throw new Error("blob not found");
      const hash = createHash("sha256");
      await pipeline(src, new Transform({ transform(chunk: Buffer, _e, cb) { hash.update(chunk); cb(null, chunk); } }), createWriteStream(path, { flags: "wx", mode: 0o600 }));
      if (hash.digest("hex") !== b.sha256) throw new Error("blob does not match its name");
      await chmod(path, 0o400);
      return fn(path);
    });
  }
}
