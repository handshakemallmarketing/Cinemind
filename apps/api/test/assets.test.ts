import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { FsStorage } from "../src/storage";
import { media } from "./media-fixtures";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, store: RacyStorage;
let A: string, B: string;
class RacyStorage extends FsStorage {
  beforePublish?: () => Promise<void>;
  protected async publishVerifiedSnapshot(stage:string,target:string,key:string,expected:{bytes:number;sha256:string}) {
    if(this.beforePublish) await this.beforePublish();
    return super.publishVerifiedSnapshot(stage,target,key,expected);
  }
}
const PA = "00000000-0000-0000-0000-0000000000a1";
const PB = "00000000-0000-0000-0000-0000000000b1";
const auth = (t: string, p: string) => ({ authorization: `Bearer test:${t}:${p}` });
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner'),($3,$4,'owner')", [A, PA, B, PB]);
  store = new RacyStorage(mkdtempSync(join(tmpdir(), "cm-assets-")));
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
    const data = media("png", 1);
    const i = await intent(data);
    expect(i.statusCode).toBe(201);
    await store.putBytes(i.json().object_key, data);
    const c = await complete(i.json().upload_id);
    expect(c.statusCode, c.body).toBe(201);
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
    const data = media("png", 5);
    const i = await intent(data);
    await store.putBytes(i.json().object_key, data);
    expect((await complete(i.json().upload_id, auth(B, PB))).statusCode).toBe(404);
    const c = await complete(i.json().upload_id);
    const u = await srv.inject({ method: "GET", url: `/v1/assets/${c.json().asset_id}/url`, headers: auth(B, PB) });
    expect(u.statusCode).toBe(404);
  });
  it("keeps the verified bytes even if the upload URL is used again afterwards", async () => {
    const data = media("png", 2);
    const i = await intent(data);
    await store.putBytes(i.json().object_key, data);
    const c = await complete(i.json().upload_id);
    await store.putBytes(i.json().object_key, Buffer.from("tampered after verification"));
    const row = await owner.query("SELECT object_key, sha256 FROM asset_versions WHERE asset_id=$1", [c.json().asset_id]);
    expect(await store.readHash(row.rows[0].object_key)).toBe(row.rows[0].sha256);
  });
  it("promotes the exact verified snapshot even if the upload changes before publication",async()=>{
    const data=media("png", 3), altered=Buffer.from("snapshot changed bytes");
    const i=await intent(data);
    const key=i.json().object_key;
    await store.putBytes(key,data);
    let rewritten=false;
    store.beforePublish=async()=>{ await store.putBytes(key,altered); rewritten=true; };
    try {
      const c=await complete(i.json().upload_id);
      expect(c.statusCode, c.body).toBe(201); expect(rewritten).toBe(true);
      const row=(await owner.query("SELECT object_key,sha256 FROM asset_versions WHERE id=$1",[c.json().asset_version_id])).rows[0];
      expect(await store.readHash(row.object_key)).toBe(sha(data));
      expect(row.sha256).toBe(sha(data));
      await expect(store.putBytes(row.object_key,altered)).rejects.toThrow("not an upload key");
      await expect(store.signPut(row.object_key)).rejects.toThrow("not an upload key");
      expect(await store.readHash(row.object_key)).toBe(sha(data));
    } finally { store.beforePublish=undefined; }
  });
  it("retains source after failed DB promotion and safely retries without overwriting the verified blob",async()=>{
    const data=media("png", 4), i=await intent(data);
    const upload=i.json().upload_id, key=i.json().object_key;
    const finalKey=`tenant/${A}/blobs/${sha(data)}`;
    await store.putBytes(key,data);
    await owner.query(`CREATE FUNCTION cm_test_fail_asset() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected asset commit failure'; END $$;
      CREATE TRIGGER cm_test_fail_asset BEFORE INSERT ON assets FOR EACH ROW EXECUTE FUNCTION cm_test_fail_asset();`);
    try {
      expect((await complete(upload)).statusCode).toBe(500);
      // The quarantine state is committed before decoding, so a failure while recording the asset leaves it there.
      expect((await owner.query("SELECT status FROM upload_intents WHERE id=$1",[upload])).rows[0].status).toBe("quarantined");
      expect((await owner.query("SELECT 1 FROM asset_versions WHERE object_key=$1",[finalKey])).rowCount).toBe(0);
      expect(await store.readHash(key)).toBe(sha(data));
      expect(await store.readHash(finalKey)).toBe(sha(data));
    } finally {
      await owner.query("DROP TRIGGER cm_test_fail_asset ON assets; DROP FUNCTION cm_test_fail_asset()");
    }
    const retry=await complete(upload); expect(retry.statusCode).toBe(201);
    expect((await owner.query("SELECT 1 FROM asset_versions WHERE object_key=$1",[finalKey])).rowCount).toBe(1);
    expect(await store.readHash(finalKey)).toBe(sha(data));
    expect(await store.head(key)).toBeNull();
  });

});
