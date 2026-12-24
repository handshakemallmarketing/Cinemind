import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { ObjectClient } from "./object-storage";

// The thin wrapper that maps the adapter's six calls onto Cloudflare R2 (which speaks the S3 protocol). The rules live in
// object-storage.ts; this file only translates, so that it stays small enough to read in one sitting.
//
// What the adapter depends on, and how this file asks for it:
//  - a create that never replaces: `If-None-Match: *` on the upload. R2 answers 412 when the name is taken, which becomes "exists".
//  - the store checking the bytes: the SHA-256 is sent with the upload, and the store refuses the upload if the bytes differ.
// Both are documented for R2 and neither has been shown against a real bucket yet; r2-live.test.ts is what shows them.

export type R2Config = { accountId: string; bucket: string; accessKeyId: string; secretAccessKey: string };

export class R2ConfigError extends Error {}

// Settings come from the environment and are never printed: an error names the setting that is wrong, not its value.
export function r2ConfigFromEnv(env: Record<string, string | undefined>): R2Config {
  const need = (name: string) => { const v = env[name]?.trim(); if (!v) throw new R2ConfigError(`${name} is not set`); return v; };
  const accountId = need("R2_ACCOUNT_ID"), bucket = need("R2_BUCKET");
  if (!/^[0-9a-f]{32}$/i.test(accountId)) throw new R2ConfigError("R2_ACCOUNT_ID must be the 32-character account id from the Cloudflare dashboard");
  if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket)) throw new R2ConfigError("R2_BUCKET must be a bucket name: 3 to 63 lowercase letters, digits or hyphens");
  return { accountId, bucket, accessKeyId: need("R2_ACCESS_KEY_ID"), secretAccessKey: need("R2_SECRET_ACCESS_KEY") };
}

// The part of the S3 client this file uses, so tests can stand in for the network.
export type Sender = { send(command: unknown): Promise<any> };

const status = (e: unknown) => (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
const named = (e: unknown, ...names: string[]) => names.includes((e as { name?: string })?.name ?? "");

export class R2ObjectClient implements ObjectClient {
  private readonly bucket: string;
  // `sender` is for tests; a real one is made from the settings.
  constructor(cfg: R2Config, private readonly sender?: Sender, private readonly signer: S3Client = makeClient(cfg)) {
    this.bucket = cfg.bucket;
  }
  private send(command: unknown) { return (this.sender ?? this.signer).send(command as never) as Promise<any>; }

  async head(key: string) {
    try { const r = await this.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key })); return { bytes: Number(r.ContentLength) }; }
    catch (e) { if (status(e) === 404 || named(e, "NotFound", "NoSuchKey")) return null; throw e; }
  }

  async getStream(key: string) {
    try {
      const r = await this.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      return r.Body instanceof Readable ? r.Body : null;
    } catch (e) { if (status(e) === 404 || named(e, "NoSuchKey", "NotFound")) return null; throw e; }
  }

  async putIfAbsentFromFile(key: string, localPath: string, expected: { bytes: number; sha256: string }) {
    try {
      await this.send(new PutObjectCommand({
        Bucket: this.bucket, Key: key,
        Body: createReadStream(localPath), ContentLength: expected.bytes,
        IfNoneMatch: "*",                                                    // create only if nothing is there
        ChecksumSHA256: Buffer.from(expected.sha256, "hex").toString("base64"), // the store checks the bytes as they arrive
      }));
      return "created" as const;
    } catch (e) {
      if (status(e) === 412 || named(e, "PreconditionFailed")) return "exists" as const;
      throw e;
    }
  }

  async delete(key: string) { await this.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key })); }

  // A link that works for this one name, this one size and this one type, and stops working after ttlSeconds.
  presignPut(key: string, o: { mime: string; bytes: number; ttlSeconds: number }) {
    return getSignedUrl(this.signer, new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: o.mime, ContentLength: o.bytes }),
      { expiresIn: o.ttlSeconds, signableHeaders: new Set(["content-type", "content-length"]) });
  }
  presignGet(key: string, o: { ttlSeconds: number }) {
    return getSignedUrl(this.signer, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: o.ttlSeconds });
  }
}

function makeClient(cfg: R2Config) {
  return new S3Client({
    region: "auto",
    endpoint: `https://${cfg.accountId}.r2.cloudflarestorage.com`,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey },
    // Only add the SDK's own extra checksums when a request needs one; we send the SHA-256 ourselves.
    requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED",
  });
}
