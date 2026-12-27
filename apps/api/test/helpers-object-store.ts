import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import type { ObjectClient } from "../src/object-storage";

// An in-memory stand-in for a private bucket. It behaves the way a real one does where it matters to the contract:
// an object can be overwritten by whoever holds the upload link, a conditional create never replaces, and the store itself
// rejects bytes that do not match the checksum it was told to expect. Nothing here touches a network or an account.
export class MemoryObjectClient implements ObjectClient {
  objects = new Map<string, Buffer>();
  presigned: { op: "put" | "get"; key: string; mime?: string; bytes?: number; ttlSeconds: number }[] = [];
  puts: string[] = [];
  // Lets a test change an object the instant after it has been read, as an attacker with the upload link could.
  afterRead?: (key: string) => void;

  seed(key: string, data: Buffer) { this.objects.set(key, Buffer.from(data)); }
  async head(key: string) { const o = this.objects.get(key); return o ? { bytes: o.length } : null; }
  async getStream(key: string) {
    const o = this.objects.get(key); if (!o) return null;
    const copy = Buffer.from(o);
    const s = Readable.from([copy.subarray(0, Math.ceil(copy.length / 2)), copy.subarray(Math.ceil(copy.length / 2))].filter((c) => c.length));
    s.on("end", () => this.afterRead?.(key));
    return s;
  }
  async putIfAbsentFromFile(key: string, localPath: string, expected: { bytes: number; sha256: string }) {
    const data = await readFile(localPath);
    if (data.length !== expected.bytes || createHash("sha256").update(data).digest("hex") !== expected.sha256) throw new Error("store rejected the bytes: checksum mismatch");
    if (this.objects.has(key)) return "exists" as const;
    this.objects.set(key, data); this.puts.push(key);
    return "created" as const;
  }
  async delete(key: string) { this.objects.delete(key); }
  async presignPut(key: string, o: { mime: string; bytes: number; ttlSeconds: number }) { this.presigned.push({ op: "put", key, ...o }); return `mem://put/${key}`; }
  async presignGet(key: string, o: { ttlSeconds: number }) { this.presigned.push({ op: "get", key, ...o }); return `mem://get/${key}`; }
}
