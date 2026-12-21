import { createHash } from "node:crypto";
import { mkdirSync, copyFileSync, writeFileSync, readFileSync, existsSync, statSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";

export const URL_TTL_SECONDS = 300;

export interface Storage {
  signPut(key: string, mime: string, bytes: number): Promise<string>;
  signGet(key: string): Promise<string>;
  head(key: string): Promise<{ bytes: number } | null>;
  readHash(key: string): Promise<string>;
  remove(key: string): Promise<void>;
  copy(from: string, to: string): Promise<void>;
}

// Local stand-in for the private bucket; used by tests and local development.
// A deployed S3-compatible adapter (R2) implements the same interface and is not written yet.
export class FsStorage implements Storage {
  constructor(private root: string) {}
  private path(key: string) {
    if (key.includes("..")) throw new Error("bad key");
    return join(this.root, key);
  }
  async putBytes(key: string, data: Buffer) { mkdirSync(dirname(this.path(key)), { recursive: true }); writeFileSync(this.path(key), data); }
  async signPut(key: string) { return `fs://put/${key}?ttl=${URL_TTL_SECONDS}`; }
  async signGet(key: string) { return `fs://get/${key}?ttl=${URL_TTL_SECONDS}`; }
  async head(key: string) { const p = this.path(key); return existsSync(p) ? { bytes: statSync(p).size } : null; }
  async readHash(key: string) { return createHash("sha256").update(readFileSync(this.path(key))).digest("hex"); }
  async copy(from: string, to: string) { mkdirSync(dirname(this.path(to)), { recursive: true }); copyFileSync(this.path(from), this.path(to)); }
  async remove(key: string) { rmSync(this.path(key), { force: true }); }
}
