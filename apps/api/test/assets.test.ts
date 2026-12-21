import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { FsStorage } from "../src/storage";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, store: FsStorage;
let A: string, B: string;
const PA = "00000000-0000-0000-0000-0000000000a1";
const PB = "00000000-0000-0000-0000-0000000000b1";
const auth = (t: string, p: string) => ({ authorization: `Bearer test:${t}:${p}` });
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner'),($3,$4,'owner')", [A, PA, B, PB]);
  store = new FsStorage(mkdtempSync(join(tmpdir(), "cm-assets-")));
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: store });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

async function intent(bytes: Buffer, declared: { sha256?: string; bytes?: number; mime?: string } = {}, h = auth(A, PA)) {
  return srv.inject({ method: "POST", url: "/v1/assets/uploads", headers: h,
    payload: { mime: declared.mime ?? "image/png", bytes: declared.bytes ?? bytes.length, sha256: declared.sha256 ?? sha(bytes) } });
}
const complete = (id: string, h = auth(A, PA)) => srv.inject({ method: "POST", url: `/v1/assets/uploads/${id}/complete`, headers: h });

describe("private assets", () => {
  it("creates an asset when the stored bytes match what was declared", async () => {
    const data = Buffer.from("frame data");
    const i = await intent(data);
    expect(i.statusCode).toBe(201);
    await store.putBytes(i.json().object_key, data);
    const c = await complete(i.json().upload_id);
    expect(c.statusCode).toBe(201);
    const u = await srv.inject({ method: "GET", url: `/v1/assets/${c.json().asset_id}/url`, headers: auth(A, PA) });
    expect(u.statusCode).toBe(200);
    expect(u.json().url).toContain(`tenant/${A}/`);
  });
  it("creates no asset and deletes the object when the hash is wrong", async () => {
    const data = Buffer.from("real bytes");
    const i = await intent(data, { sha256: sha(Buffer.from("other")) });
    await store.putBytes(i.json().object_key, data);
    const c = await complete(i.json().upload_id);
    expect(c.statusCode).toBe(422);
    expect(await store.head(i.json().object_key)).toBeNull();
    expect((await owner.query("SELECT count(*)::int n FROM assets WHERE tenant_id=$1", [A])).rows[0].n).toBe(1);
  });
  it("creates no asset when the size is wrong", async () => {
    const data = Buffer.from("size mismatch");
    const i = await intent(data, { bytes: data.length + 5 });
    await store.putBytes(i.json().object_key, data);
    expect((await complete(i.json().upload_id)).statusCode).toBe(422);
  });
  it("rejects a disallowed MIME type and a nonsense hash up front", async () => {
    expect((await intent(Buffer.from("x"), { mime: "application/x-msdownload" })).statusCode).toBe(422);
    expect((await intent(Buffer.from("x"), { sha256: "nothex" })).statusCode).toBe(422);
  });
  it("rejects completing an upload that was never sent", async () => {
    const i = await intent(Buffer.from("never uploaded"));
    expect((await complete(i.json().upload_id)).statusCode).toBe(422);
  });
  it("answers 404 when another tenant asks for an asset URL or completes an upload (AT-02)", async () => {
    const data = Buffer.from("tenant a only");
    const i = await intent(data);
    await store.putBytes(i.json().object_key, data);
    expect((await complete(i.json().upload_id, auth(B, PB))).statusCode).toBe(404);
    const c = await complete(i.json().upload_id);
    const u = await srv.inject({ method: "GET", url: `/v1/assets/${c.json().asset_id}/url`, headers: auth(B, PB) });
    expect(u.statusCode).toBe(404);
  });
  it("keeps the verified bytes even if the upload URL is used again afterwards", async () => {
    const data = Buffer.from("original");
    const i = await intent(data);
    await store.putBytes(i.json().object_key, data);
    const c = await complete(i.json().upload_id);
    await store.putBytes(i.json().object_key, Buffer.from("tampered after verification"));
    const row = await owner.query("SELECT object_key, sha256 FROM asset_versions WHERE asset_id=$1", [c.json().asset_id]);
    expect(await store.readHash(row.rows[0].object_key)).toBe(row.rows[0].sha256);
  });
});
