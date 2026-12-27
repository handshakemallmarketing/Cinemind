import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { R2ObjectClient, r2ConfigFromEnv } from "../src/r2-client";
import { ObjectStorage } from "../src/object-storage";
import { URL_TTL_SECONDS } from "../src/storage";

// Shows, against a REAL Cloudflare R2 bucket, the two behaviours the whole object-store design depends on:
// a create that never replaces, and the store itself refusing bytes that do not match the checksum.
// It runs only when all four R2_* settings are present, and it should be pointed at a bucket made for testing.
// Everything it makes sits under a random company id and is deleted at the end. Without the settings it is skipped, and a
// skip proves nothing: say so when reporting results.
const have = ["R2_ACCOUNT_ID", "R2_BUCKET", "R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"].every((n) => process.env[n]?.trim());
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const tmpFile = (data: Buffer) => { const p = join(mkdtempSync(join(tmpdir(), "cm-r2-live-")), "x"); writeFileSync(p, data); return p; };

describe.skipIf(!have)("Cloudflare R2, live", () => {
  // Made when the tests start, not when the file is read, so a missing setting skips the suite instead of failing it.
  let client!: R2ObjectClient;
  beforeAll(() => { client = new R2ObjectClient(r2ConfigFromEnv(process.env)); });
  const T = randomUUID(), made: string[] = [];
  const key = (name: string) => { const k = `tenant/${T}/${name}`; made.push(k); return k; };
  const blob = (data: Buffer) => { const k = `tenant/${T}/blobs/${sha(data)}`; made.push(k); return k; };
  const read = async (k: string) => { const s = await client.getStream(k); if (!s) return null; const c: Buffer[] = []; for await (const x of s) c.push(x as Buffer); return Buffer.concat(c); };
  afterAll(async () => { for (const k of made) await client.delete(k).catch(() => {}); });

  it("creates an object once, and a second create does not replace it", async () => {
    const a = Buffer.from(`first ${randomUUID()}`), k = key("same-name");
    expect(await client.putIfAbsentFromFile(k, tmpFile(a), { bytes: a.length, sha256: sha(a) })).toBe("created");
    const b = Buffer.from(`other ${randomUUID()}`);
    expect(await client.putIfAbsentFromFile(k, tmpFile(b), { bytes: b.length, sha256: sha(b) })).toBe("exists");
    expect(await read(k)).toEqual(a);
  });

  it("when many creates of one new name race, exactly one wins and its bytes are what is stored", async () => {
    const k = key("race"), tries = Array.from({ length: 8 }, (_, i) => Buffer.from(`racer ${i} ${randomUUID()}`));
    const results = await Promise.all(tries.map((d) => client.putIfAbsentFromFile(k, tmpFile(d), { bytes: d.length, sha256: sha(d) }).catch((e) => `error:${e.name}`)));
    expect(results.filter((r) => r === "created")).toHaveLength(1);
    const stored = await read(k); const winner = tries[results.indexOf("created")]!;
    expect(stored).toEqual(winner);
  });

  it("the store itself refuses bytes that do not match the checksum, and keeps nothing", async () => {
    const real = Buffer.from(`real ${randomUUID()}`), claimed = Buffer.from(`fake ${randomUUID()}`.padEnd(real.length, "x").slice(0, real.length)), k = key("bad-checksum");
    await expect(client.putIfAbsentFromFile(k, tmpFile(real), { bytes: real.length, sha256: sha(claimed) })).rejects.toBeTruthy();
    expect(await client.head(k)).toBeNull();
  });

  it("an upload link accepts the declared type and size, and refuses another type or a bigger file", async () => {
    const data = Buffer.from(`upload ${randomUUID()}`), k = key("upload");
    const url = await client.presignPut(k, { mime: "video/mp4", bytes: data.length, ttlSeconds: URL_TTL_SECONDS });
    const wrongType = await fetch(url, { method: "PUT", body: data, headers: { "content-type": "text/html" } });
    expect(wrongType.status).toBeGreaterThanOrEqual(400); expect(await client.head(k)).toBeNull();
    const bigger = await fetch(url, { method: "PUT", body: Buffer.concat([data, Buffer.from("more")]), headers: { "content-type": "video/mp4" } });
    expect(bigger.status).toBeGreaterThanOrEqual(400); expect(await client.head(k)).toBeNull();
    const good = await fetch(url, { method: "PUT", body: data, headers: { "content-type": "video/mp4" } });
    expect(good.status).toBe(200); expect(await read(k)).toEqual(data);
  });

  it("an upload link for one name cannot write another name", async () => {
    const data = Buffer.from(`wrong place ${randomUUID()}`), k = key("allowed"), other = key("not-allowed");
    const url = new URL(await client.presignPut(k, { mime: "video/mp4", bytes: data.length, ttlSeconds: URL_TTL_SECONDS }));
    url.pathname = `/${other}`;
    const r = await fetch(url, { method: "PUT", body: data, headers: { "content-type": "video/mp4" } });
    expect(r.status).toBeGreaterThanOrEqual(400); expect(await client.head(other)).toBeNull();
  });

  it("the whole path works: upload by link, check and promote, read back checked, and a download link", async () => {
    const store = new ObjectStorage(client), data = Buffer.from(`film bytes ${randomUUID()}`), up = key("whole-path"), to = blob(data);
    const put = await fetch(await store.signPut(up, "video/mp4", data.length), { method: "PUT", body: data, headers: { "content-type": "video/mp4" } });
    expect(put.status).toBe(200);
    expect(await store.verifyAndPromote(up, to, { bytes: data.length, sha256: sha(data) })).toBe(true);
    expect(await store.verifyAndPromote(up, to, { bytes: data.length, sha256: sha(data) })).toBe(true);   // again: fine, and not replaced
    expect(await store.withLocalFile(to, async (p) => (await import("node:fs/promises")).readFile(p))).toEqual(data);
    const dl = await fetch(await store.signGet(to)); expect(dl.status).toBe(200); expect(Buffer.from(await dl.arrayBuffer())).toEqual(data);
  });
});
