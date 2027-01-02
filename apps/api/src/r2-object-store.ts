import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { ObjectStore } from "../../../packages/db/src/r2-vault";

// CM-009: the S3-compatible object store for sealed backups. Construct it ONLY with a backup-specific bucket and credential (never the film bucket's).
// Not constructed anywhere at start-up; no code path creates a bucket. `If-None-Match: *` makes create-only atomic on the store itself.
export class S3ObjectStore implements ObjectStore {
  constructor(private bucket: string, private client: Pick<S3Client, "send">) {}
  async putIfAbsent(key: string, bytes: Buffer) {
    try { await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes, IfNoneMatch: "*", ContentType: "application/octet-stream" })); return "created" as const; }
    catch (e) { const s = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode; if (s === 412 || s === 409) return "exists" as const; throw e; }
  }
  async get(key: string) {
    try { const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key })); return Buffer.from(await r.Body!.transformToByteArray()); }
    catch (e) { if ((e as { name?: string }).name === "NoSuchKey" || (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) return null; throw e; }
  }
  async list(prefix: string) {
    const out: { key: string; bytes: number }[] = []; let token: string | undefined;
    do { const r = await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token })); for (const o of r.Contents ?? []) out.push({ key: o.Key!, bytes: Number(o.Size ?? 0) }); token = r.IsTruncated ? r.NextContinuationToken : undefined; } while (token);
    return out;
  }
  async remove(key: string) { await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key })); }
}
