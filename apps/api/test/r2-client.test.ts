import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { R2ObjectClient, R2StartupError, r2ConfigFromEnv, R2ConfigError, type Sender } from "../src/r2-client";

// These tests use no network and no account. They check what is sent to the store and how its answers are understood.
// What the real store does with it is shown by r2-live.test.ts, which only runs when someone supplies a test bucket.
const CFG = { accountId: "0123456789abcdef0123456789abcdef", bucket: "test-bucket", accessKeyId: "AKIDEXAMPLE", secretAccessKey: "not-a-real-secret-0000" };
const DATA = Buffer.from("placeholder bytes for the R2 client");
const sha = createHash("sha256").update(DATA).digest("hex");
const file = () => { const p = join(mkdtempSync(join(tmpdir(), "cm-r2-")), "x"); writeFileSync(p, DATA); return p; };
const fail = (status: number, name: string) => Object.assign(new Error(name), { name, $metadata: { httpStatusCode: status } });
function fake(handler: (c: any) => any) { const sent: any[] = []; const s: Sender = { send: async (c: any) => { sent.push(c); return handler(c); } }; return { sent, client: new R2ObjectClient(CFG, s) }; }

describe("R2 settings", () => {
  const ok = { R2_ACCOUNT_ID: CFG.accountId, R2_BUCKET: CFG.bucket, R2_ACCESS_KEY_ID: CFG.accessKeyId, R2_SECRET_ACCESS_KEY: CFG.secretAccessKey };
  it("reads a complete set of settings", () => { expect(r2ConfigFromEnv(ok)).toEqual(CFG); });
  it.each(["R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"])("says which setting is missing: %s", (name) => {
    expect(() => r2ConfigFromEnv({ ...ok, [name]: "  " })).toThrow(`${name} is not set`);
  });
  it("refuses an account id or bucket name that cannot be right, without printing the value", () => {
    expect(() => r2ConfigFromEnv({ ...ok, R2_ACCOUNT_ID: "my-secret-looking-thing" })).toThrow(R2ConfigError);
    try { r2ConfigFromEnv({ ...ok, R2_ACCOUNT_ID: "my-secret-looking-thing" }); } catch (e) { expect(String(e)).not.toContain("my-secret-looking-thing"); }
    expect(() => r2ConfigFromEnv({ ...ok, R2_BUCKET: "Bad_Bucket" })).toThrow(/bucket name/);
  });
  it("never puts the secret key in an error", () => {
    try { r2ConfigFromEnv({ ...ok, R2_BUCKET: "X" }); } catch (e) { expect(String(e)).not.toContain(CFG.secretAccessKey); }
  });
});

describe("R2 object client: what it asks the store for", () => {
  it("creates only if the name is free, sends the checksum and the exact size", async () => {
    const { sent, client } = fake(() => ({}));
    expect(await client.putIfAbsentFromFile("tenant/t/blobs/" + sha, file(), { bytes: DATA.length, sha256: sha })).toBe("created");
    const i = sent[0].input;
    expect(i.IfNoneMatch).toBe("*");
    expect(i.ChecksumSHA256).toBe(Buffer.from(sha, "hex").toString("base64"));
    expect(i.ContentLength).toBe(DATA.length);
    expect(i.Bucket).toBe("test-bucket"); expect(i.Key).toBe("tenant/t/blobs/" + sha);
  });
  it("reads 'already there' (412) as exists, and anything else as an error", async () => {
    expect(await fake(() => { throw fail(412, "PreconditionFailed"); }).client.putIfAbsentFromFile("k", file(), { bytes: DATA.length, sha256: sha })).toBe("exists");
    for (const [s, n] of [[400, "BadDigest"], [403, "AccessDenied"], [500, "InternalError"], [409, "ConditionalRequestConflict"]] as const)
      await expect(fake(() => { throw fail(s, n); }).client.putIfAbsentFromFile("k", file(), { bytes: DATA.length, sha256: sha })).rejects.toThrow(n);
  });
  it("says a missing object is missing, but does not hide other errors", async () => {
    expect(await fake(() => { throw fail(404, "NotFound"); }).client.head("k")).toBeNull();
    expect(await fake(() => { throw fail(404, "NoSuchKey"); }).client.getStream("k")).toBeNull();
    await expect(fake(() => { throw fail(403, "AccessDenied"); }).client.head("k")).rejects.toThrow("AccessDenied");
    await expect(fake(() => { throw fail(500, "InternalError"); }).client.getStream("k")).rejects.toThrow("InternalError");
  });
  it("reports the size of an existing object, and hands back its bytes as a stream", async () => {
    expect(await fake(() => ({ ContentLength: 42 })).client.head("k")).toEqual({ bytes: 42 });
    const s = await fake(() => ({ Body: Readable.from([DATA]) })).client.getStream("k");
    const chunks: Buffer[] = []; for await (const c of s!) chunks.push(c as Buffer);
    expect(Buffer.concat(chunks)).toEqual(DATA);
  });
  it("deletes only the name it was given", async () => {
    const { sent, client } = fake(() => ({}));
    await client.delete("tenant/t/up1");
    expect(sent[0].input).toEqual({ Bucket: "test-bucket", Key: "tenant/t/up1" });
  });
});

describe("R2 object client: links", () => {
  const client = new R2ObjectClient(CFG);   // the real signer, with made-up keys: signing a link touches no network
  const parts = (u: string) => { const url = new URL(u); const p = Object.fromEntries(url.searchParams); return { url, p, headers: (p["X-Amz-SignedHeaders"] ?? "").split(";") }; };
  it("an upload link names one object, lasts the time asked, and signs the size and type", async () => {
    const { url, p, headers } = parts(await client.presignPut("tenant/t/up1", { mime: "video/mp4", bytes: 1234, ttlSeconds: 300 }));
    expect(url.host).toBe(`test-bucket.${CFG.accountId}.r2.cloudflarestorage.com`);
    expect(decodeURIComponent(url.pathname)).toBe("/tenant/t/up1");
    expect(p["X-Amz-Expires"]).toBe("300");
    expect(headers).toContain("content-type"); expect(headers).toContain("content-length");
    expect(url.href).not.toContain(CFG.secretAccessKey);
  });
  it("a download link names one object and lasts the time asked", async () => {
    const { url, p } = parts(await client.presignGet("tenant/t/blobs/abc", { ttlSeconds: 300 }));
    expect(decodeURIComponent(url.pathname)).toBe("/tenant/t/blobs/abc"); expect(p["X-Amz-Expires"]).toBe("300");
  });
  it("two different sizes give two different signatures, so a link cannot be reused for a bigger file", async () => {
    const a = parts(await client.presignPut("k", { mime: "video/mp4", bytes: 10, ttlSeconds: 300 })).p["X-Amz-Signature"];
    const b = parts(await client.presignPut("k", { mime: "video/mp4", bytes: 11, ttlSeconds: 300 })).p["X-Amz-Signature"];
    const c = parts(await client.presignPut("k", { mime: "image/png", bytes: 10, ttlSeconds: 300 })).p["X-Amz-Signature"];
    expect(new Set([a, b, c]).size).toBe(3);
  });
});

describe("R2 start-up check", () => {
  it("passes when the bucket answers, and asks for that bucket only, with a time limit", async () => {
    let opts: any; const { sent, client } = fake((_c) => ({}));
    const c2 = new R2ObjectClient(CFG, { send: async (c: any, o: any) => { sent.push(c); opts = o; return {}; } });
    await c2.checkReachable(); expect(sent.at(-1).input).toEqual({ Bucket: "test-bucket" }); expect(opts.abortSignal).toBeInstanceOf(AbortSignal);
    await client.checkReachable();
  });
  it.each([
    [404, "NotFound", /bucket was not found/], [404, "NoSuchBucket", /bucket was not found/],
    [403, "Forbidden", /refused the access key/], [401, "Unauthorized", /refused the access key/], [400, "SignatureDoesNotMatch", /refused the access key/],
    [500, "InternalError", /could not be reached/], [0, "TimeoutError", /could not be reached/],
  ])("says in words what is wrong: %i %s", async (st, name, re) => {
    const e = Object.assign(new Error(`secret detail ${CFG.secretAccessKey} https://${CFG.accountId}.r2.cloudflarestorage.com`), { name, $metadata: { httpStatusCode: st || undefined } });
    const err = await fake(() => { throw e; }).client.checkReachable().then(() => null, (x) => x);
    expect(err).toBeInstanceOf(R2StartupError); expect(err.message).toMatch(re);
    expect(err.message).not.toContain(CFG.secretAccessKey); expect(err.message).not.toContain(CFG.accountId);
  });
});
