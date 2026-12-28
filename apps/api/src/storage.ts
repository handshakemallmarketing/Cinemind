import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, existsSync, statSync, createReadStream, createWriteStream } from "node:fs";
import { access, chmod, copyFile, link, mkdir, open, rm } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

export const URL_TTL_SECONDS = 300;

export interface Storage {
  signPut(key: string, mime: string, bytes: number): Promise<string>;
  signGet(key: string): Promise<string>;
  verifyAndPromote(from: string, to: string, expected: { bytes: number; sha256: string }): Promise<boolean>;
  remove(key: string): Promise<void>;
  // Hands a verified blob to a local decoder. An object-store adapter must copy it to a private temp file first.
  withLocalFile<T>(key: string, fn: (path: string) => Promise<T>): Promise<T>;
  // Stores a file this system made itself (a render) in the immutable namespace, named by its checksum.
  importFile(tenantId: string, localPath: string): Promise<{ key: string; bytes: number; sha256: string }>;
  // Throws when the store cannot be used right now. Optional: a store that cannot tell is treated as usable.
  ready?(): Promise<void>;
}

class UploadMismatch extends Error {}
const isErrorCode = (err: unknown, code: string) => (err as NodeJS.ErrnoException)?.code === code;
const uuid = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
export const uploadPattern = new RegExp(`^tenant/(${uuid})/${uuid}$`);
export const blobPattern = new RegExp(`^tenant/(${uuid})/blobs/([0-9a-f]{64})$`);

// Local stand-in for the private bucket; used by tests and local development.
// A future deployed object-store adapter must satisfy the same snapshot and
// conditional-create contract, not a mutable HEAD/hash/copy sequence.
export class FsStorage implements Storage {
  constructor(private root: string) {}
  async ready() { await access(this.root, fsConstants.W_OK); }
  private path(key: string) {
    if (!uploadPattern.test(key) && !blobPattern.test(key)) throw new Error("bad key");
    return join(this.root, key);
  }
  private uploadPath(key: string) {
    if (!uploadPattern.test(key)) throw new Error("not an upload key");
    return this.path(key);
  }
  async putBytes(key: string, data: Buffer) { const p=this.uploadPath(key); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, data); }
  async signPut(key: string) { this.uploadPath(key); return `fs://put/${key}?ttl=${URL_TTL_SECONDS}`; }
  async signGet(key: string) { if(!blobPattern.test(key)) throw new Error("not a verified blob key"); return `fs://get/${key}?ttl=${URL_TTL_SECONDS}`; }
  async head(key: string) { const p = this.path(key); return existsSync(p) ? { bytes: statSync(p).size } : null; }
  async readHash(key: string) {
    const hash=createHash("sha256");
    for await (const chunk of createReadStream(this.path(key))) hash.update(chunk);
    return hash.digest("hex");
  }
  async withLocalFile<T>(key: string, fn: (path: string) => Promise<T>) { if(!blobPattern.test(key)) throw new Error("not a verified blob key"); return fn(this.path(key)); }
  async remove(key: string) { await rm(this.uploadPath(key), { force: true }); }

  async importFile(tenantId: string, localPath: string) {
    const hash = createHash("sha256"); let bytes = 0;
    for await (const chunk of createReadStream(localPath)) { hash.update(chunk as Buffer); bytes += (chunk as Buffer).length; }
    const sha256 = hash.digest("hex"), key = `tenant/${tenantId}/blobs/${sha256}`;
    if (bytes <= 0) throw new Error("empty file");
    const target = this.path(key), dir = dirname(target);
    await mkdir(dir, { recursive: true });
    const stage = join(dir, `.quarantine-${randomUUID()}`);
    try {
      await copyFile(localPath, stage, fsConstants.COPYFILE_EXCL);
      await chmod(stage, 0o400);
      await this.publishVerifiedSnapshot(stage, target, key, { bytes, sha256 });
    } finally { await rm(stage, { force: true }); }
    return { key, bytes, sha256 };
  }

  // Hash the private staging snapshot while copying, then atomically link that
  // exact snapshot into the immutable namespace. A concurrent upload rewrite
  // cannot alter the staged inode. A preexisting final blob is never replaced.
  async verifyAndPromote(from: string, to: string, expected: { bytes: number; sha256: string }) {
    const source=this.uploadPath(from), target=this.path(to), blob=blobPattern.exec(to);
    if(!blob || blob[1]!==uploadPattern.exec(from)?.[1] || blob[2]!==expected.sha256 ||
       !Number.isSafeInteger(expected.bytes) || expected.bytes<=0 || expected.bytes>2*1024**3)
      throw new Error("invalid promotion");
    const dir=dirname(target);
    await mkdir(dir,{recursive:true});
    const stage=join(dir,`.quarantine-${randomUUID()}`);
    let count=0;
    const hash=createHash("sha256");
    const check=new Transform({transform(chunk:Buffer,_encoding,callback){
      count+=chunk.length;
      if(count>expected.bytes) return callback(new UploadMismatch("size exceeds declaration"));
      hash.update(chunk); callback(null,chunk);
    }});
    try {
      try { await pipeline(createReadStream(source),check,createWriteStream(stage,{flags:"wx",mode:0o600})); }
      catch(err) { if(err instanceof UploadMismatch || isErrorCode(err,"ENOENT")) return false; throw err; }
      if(count!==expected.bytes || hash.digest("hex")!==expected.sha256) return false;
      const file=await open(stage,"r");
      try { await file.sync(); } finally { await file.close(); }
      await chmod(stage,0o400);
      await this.publishVerifiedSnapshot(stage,target,to,expected);
      return true;
    } finally { await rm(stage,{force:true}); }
  }
  protected async publishVerifiedSnapshot(stage:string,target:string,key:string,expected:{bytes:number;sha256:string}) {
    try { await link(stage,target); }
    catch(err) {
      if(!isErrorCode(err,"EEXIST")) throw err;
      const head=await this.head(key);
      if(head?.bytes!==expected.bytes || await this.readHash(key)!==expected.sha256)
        throw new Error("immutable blob integrity conflict");
    }
  }
}
