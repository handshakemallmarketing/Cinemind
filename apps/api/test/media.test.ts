import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { FsStorage } from "../src/storage";
import { verifyMedia } from "../src/media";
import { assetVersion } from "./helpers-cast";
import { media, MIME, type Format } from "./media-fixtures";
import { manifestOf } from "./dna-fixture";

class FlakyStorage extends FsStorage {
  failRemove = false;
  async remove(key: string) { if (this.failRemove) throw new Error("injected storage outage"); return super.remove(key); }
}
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, store: FlakyStorage;
let A: string, B: string;
const PA = "00000000-0000-0000-0000-0000000000a1", PB = "00000000-0000-0000-0000-0000000000b1";
const auth = (t: string, p: string) => ({ authorization: `Bearer test:${t}:${p}` });
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner'),($3,$4,'owner')", [A, PA, B, PB]);
  store = new FlakyStorage(mkdtempSync(join(tmpdir(), "cm-media-store-")));
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: store });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

async function upload(bytes: Buffer, mime: string, declared: { sha256?: string; bytes?: number } = {}, h = auth(A, PA)) {
  const i = await srv.inject({ method: "POST", url: "/v1/assets/uploads", headers: h, payload: { mime, bytes: declared.bytes ?? bytes.length, sha256: declared.sha256 ?? sha(bytes) } });
  expect(i.statusCode).toBe(201);
  await store.putBytes(i.json().object_key, bytes);
  return i.json() as { upload_id: string; object_key: string };
}
const complete = (id: string, h = auth(A, PA), server = srv) => server.inject({ method: "POST", url: `/v1/assets/uploads/${id}/complete`, headers: h });
const evidence = async (intent: string) => (await owner.query("SELECT status,decoder,probe,reason FROM media_verifications WHERE upload_intent_id=$1 ORDER BY seq", [intent])).rows;

describe("real media decoding (CM-D08)", () => {
  const formats: Format[] = ["png", "jpeg", "mp4", "wav", "mp3"];
  for (const [n, f] of formats.entries()) {
    it(`accepts a real ${f} file and records the decoder and what it actually contains`, async () => {
      const u = await upload(media(f, 10 + n), MIME[f]);
      const c = await complete(u.upload_id);
      expect(c.statusCode, c.body).toBe(201);
      const ev = await evidence(u.upload_id);
      expect(ev.map(e => e.status)).toEqual(["quarantined", "verified"]);
      expect(ev[1].decoder).toMatch(/ffmpeg version .*; ffprobe version/);
      expect(ev[1].probe.streams.length).toBeGreaterThan(0);
      expect(ev[1].probe.mime).toBe(MIME[f]);
      const v = (await owner.query("SELECT mime FROM asset_versions WHERE id=$1", [c.json().asset_version_id])).rows[0];
      expect(v.mime).toBe(MIME[f]);
    });
  }

  it("rejects plaintext declared as a PNG even though the checksum matches, and records why", async () => {
    const fake = Buffer.from("this is plain text, not a picture");
    const u = await upload(fake, "image/png");
    const c = await complete(u.upload_id);
    expect(c.statusCode).toBe(422);
    expect(c.json().code).toBe("MEDIA_REJECTED");
    expect((await owner.query("SELECT status,failure_reason FROM upload_intents WHERE id=$1", [u.upload_id])).rows[0]).toMatchObject({ status: "rejected" });
    expect((await evidence(u.upload_id)).map(e => e.status)).toEqual(["quarantined", "rejected"]);
    expect((await owner.query("SELECT 1 FROM asset_versions WHERE sha256=$1", [sha(fake)])).rowCount).toBe(0);
  });
  it("replays the same rejection when the failed upload is completed again, without new evidence", async () => {
    const u = await upload(Buffer.from("not media either, second file"), "image/png");
    expect((await complete(u.upload_id)).statusCode).toBe(422);
    const again = await complete(u.upload_id);
    expect(again.statusCode).toBe(422);
    expect(again.json().code).toBe("MEDIA_REJECTED");
    expect((await evidence(u.upload_id))).toHaveLength(2);
  });
  it("rejects a truncated PNG with a matching checksum", async () => {
    const png = media("png", 20), cut = png.subarray(0, Math.floor(png.length / 2));
    const u = await upload(cut, "image/png");
    expect((await complete(u.upload_id)).statusCode).toBe(422);
  });
  it("rejects a PNG whose body was corrupted after a valid header", async () => {
    const png = Buffer.from(media("png", 21)); png.fill(0xaa, 40, png.length - 8);
    const u = await upload(png, "image/png");
    expect((await complete(u.upload_id)).statusCode).toBe(422);
  });
  it("rejects real media that is a different type than declared", async () => {
    const u = await upload(media("jpeg", 22), "image/png");
    const c = await complete(u.upload_id);
    expect(c.statusCode).toBe(422);
    expect(c.json().detail).toMatch(/does not start like image\/png/);
  });
  it("rejects a codec outside the allowed list", async () => {
    // An MP4 whose video is not one of the allowed codecs.
    const dir = mkdtempSync(join(tmpdir(), "cm-codec-")), out = join(dir, "x.mp4");
    const { execFileSync } = await import("node:child_process");
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x64:d=0.3:r=10", "-c:v", "mpeg4", out]);
    const r = await verifyMedia(out, "video/mp4");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/codec mpeg4 is not allowed/);
  });

  it("makes exactly one asset when four completions of the same upload race", async () => {
    const u = await upload(media("png", 30), "image/png");
    const rs = await Promise.all([1, 2, 3, 4].map(() => complete(u.upload_id)));
    expect(rs.map(r => r.statusCode).sort()).toEqual([200, 200, 200, 201]);
    const ids = new Set(rs.map(r => r.json().asset_version_id));
    expect(ids.size).toBe(1);
    expect((await owner.query("SELECT count(*)::int n FROM asset_versions WHERE sha256=$1 AND tenant_id=$2", [sha(media("png", 30)), A])).rows[0].n).toBe(1);
    expect((await evidence(u.upload_id)).filter(e => e.status === "verified")).toHaveLength(1);
  });
  it("replays the committed result when a finished upload is completed again", async () => {
    const u = await upload(media("png", 31), "image/png");
    const first = await complete(u.upload_id);
    const second = await complete(u.upload_id);
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ asset_id: first.json().asset_id, asset_version_id: first.json().asset_version_id, replayed: true });
  });

  it("finishes the job from the saved quarantine state after the server restarts mid-way", async () => {
    const data = media("png", 32), u = await upload(data, "image/png");
    await owner.query(`CREATE FUNCTION cm_test_fail_asset2() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected crash'; END $$;
      CREATE TRIGGER cm_test_fail_asset2 BEFORE INSERT ON assets FOR EACH ROW EXECUTE FUNCTION cm_test_fail_asset2();`);
    try { expect((await complete(u.upload_id)).statusCode).toBe(500); }
    finally { await owner.query("DROP TRIGGER cm_test_fail_asset2 ON assets; DROP FUNCTION cm_test_fail_asset2()"); }
    expect((await owner.query("SELECT status FROM upload_intents WHERE id=$1", [u.upload_id])).rows[0].status).toBe("quarantined");
    expect((await evidence(u.upload_id)).map(e => e.status)).toEqual(["quarantined"]);
    const restarted = await buildServer({ pool: app, allowTestSessions: true, storage: store });
    try {
      const c = await complete(u.upload_id, auth(A, PA), restarted);
      expect(c.statusCode, c.body).toBe(201);
      expect((await evidence(u.upload_id)).map(e => e.status)).toEqual(["quarantined", "verified"]);
    } finally { await restarted.close(); }
  });

  it("keeps a cleanup debt when the staged upload cannot be removed, then clears it on reconcile", async () => {
    const u = await upload(media("png", 33), "image/png");
    store.failRemove = true;
    try { expect((await complete(u.upload_id)).statusCode, "completion").toBe(201); } finally { store.failRemove = false; }
    expect(await store.head(u.object_key)).not.toBeNull();
    expect((await owner.query("SELECT count(*)::int n FROM storage_cleanup_debts WHERE object_key=$1 AND resolved_at IS NULL", [u.object_key])).rows[0].n).toBe(1);
    // Another company's reconcile must not touch it.
    const other = await srv.inject({ method: "POST", url: "/v1/assets/cleanup/reconcile", headers: auth(B, PB) });
    expect(other.json()).toEqual({ removed: 0, still_pending: 0 });
    expect(await store.head(u.object_key)).not.toBeNull();
    const mine = await srv.inject({ method: "POST", url: "/v1/assets/cleanup/reconcile", headers: auth(A, PA) });
    expect(mine.statusCode).toBe(200);
    expect(mine.json().removed).toBeGreaterThanOrEqual(1);
    expect(await store.head(u.object_key)).toBeNull();
    expect((await owner.query("SELECT count(*)::int n FROM storage_cleanup_debts WHERE object_key=$1 AND resolved_at IS NULL", [u.object_key])).rows[0].n).toBe(0);
  });
  it("leaves the debt open when reconcile cannot remove the file yet", async () => {
    const u = await upload(media("png", 34), "image/png");
    store.failRemove = true;
    try {
      expect((await complete(u.upload_id)).statusCode, "completion").toBe(201);
      const r = await srv.inject({ method: "POST", url: "/v1/assets/cleanup/reconcile", headers: auth(A, PA) });
      expect(r.json().still_pending).toBeGreaterThanOrEqual(1);
    } finally { store.failRemove = false; }
    await srv.inject({ method: "POST", url: "/v1/assets/cleanup/reconcile", headers: auth(A, PA) });
    expect(await store.head(u.object_key)).toBeNull();
  });
});

describe("legacy and unverified media", () => {
  async function legacy(bytes: Buffer, mime: string) {
    const key = `tenant/${A}/blobs/${sha(bytes)}`;
    await mkdir(dirname(join((store as unknown as { root: string }).root, key)), { recursive: true });
    writeFileSync(join((store as unknown as { root: string }).root, key), bytes);
    const a = (await owner.query("INSERT INTO assets(tenant_id,kind) VALUES ($1,'image') RETURNING id", [A])).rows[0].id;
    const v = (await owner.query("INSERT INTO asset_versions(tenant_id,asset_id,object_key,sha256,bytes,mime) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [A, a, key, sha(bytes), bytes.length, mime])).rows[0].id;
    return { assetId: a as string, versionId: v as string };
  }
  it("refuses to serve or use media that was never decoded, and says how to fix it", async () => {
    const l = await legacy(media("png", 40), "image/png");
    const url = await srv.inject({ method: "GET", url: `/v1/assets/${l.assetId}/url`, headers: auth(A, PA) });
    expect(url.statusCode).toBe(409);
    expect(url.json().code).toBe("MEDIA_UNVERIFIED");
  });
  it("re-verifies a legacy file by appending evidence, after which it can be served", async () => {
    const l = await legacy(media("png", 41), "image/png");
    const r = await srv.inject({ method: "POST", url: `/v1/asset-versions/${l.versionId}/reverify`, headers: auth(A, PA) });
    expect(r.json()).toMatchObject({ verified: true });
    const url = await srv.inject({ method: "GET", url: `/v1/assets/${l.assetId}/url`, headers: auth(A, PA) });
    expect(url.statusCode).toBe(200);
    const v = await srv.inject({ method: "GET", url: `/v1/asset-versions/${l.versionId}/verification`, headers: auth(A, PA) });
    expect(v.json().verified).toBe(true);
    expect(v.json().evidence.map((e: { status: string }) => e.status)).toEqual(["verified"]);
  });
  it("keeps a bad legacy file unverified when re-verification rejects it", async () => {
    const l = await legacy(Buffer.from("legacy plaintext pretending to be a PNG"), "image/png");
    const r = await srv.inject({ method: "POST", url: `/v1/asset-versions/${l.versionId}/reverify`, headers: auth(A, PA) });
    expect(r.json().verified).toBe(false);
    expect((await srv.inject({ method: "GET", url: `/v1/assets/${l.assetId}/url`, headers: auth(A, PA) })).statusCode).toBe(409);
  });
  it("lets a later failed re-check override an earlier pass", async () => {
    const l = await legacy(media("png", 42), "image/png");
    await srv.inject({ method: "POST", url: `/v1/asset-versions/${l.versionId}/reverify`, headers: auth(A, PA) });
    await owner.query("INSERT INTO media_verifications(tenant_id,asset_version_id,object_key,status,reason) SELECT tenant_id,id,object_key,'rejected','later check failed' FROM asset_versions WHERE id=$1", [l.versionId]);
    const v = await srv.inject({ method: "GET", url: `/v1/asset-versions/${l.versionId}/verification`, headers: auth(A, PA) });
    expect(v.json().verified).toBe(false);
  });
  it("blocks an unverified image from becoming character DNA", async () => {
    const l = await legacy(media("png", 43), "image/png");
    const proj = (await srv.inject({ method: "POST", url: "/v1/projects", headers: { ...auth(A, PA), "idempotency-key": "p-media" }, payload: { brief: "media test" } })).json();
    const actor = (await srv.inject({ method: "POST", url: "/v1/actors", headers: auth(A, PA), payload: { identity_type: "synthetic", name: "S" } })).json().id;
    const ch = await srv.inject({ method: "POST", url: `/v1/projects/${proj.id}/characters`, headers: auth(A, PA), payload: { actor_id: actor, role_name: "Keeper" } });
    const dna = await srv.inject({ method: "POST", url: `/v1/characters/${ch.json().id}/dna-versions`, headers: auth(A, PA), payload: { base_version: 0, manifest: manifestOf([l.versionId]), reference_asset_version_ids: [l.versionId] } });
    expect(dna.statusCode).toBe(422);
    expect(dna.json().code).toBe("MEDIA_UNVERIFIED");
    expect(dna.json().unverified).toEqual([l.versionId]);
    const ok = await assetVersion(owner, A);
    const good = await srv.inject({ method: "POST", url: `/v1/characters/${ch.json().id}/dna-versions`, headers: auth(A, PA), payload: { base_version: 0, manifest: manifestOf([ok]), reference_asset_version_ids: [ok] } });
    expect(good.statusCode).toBe(201);
  });
  it("keeps verification evidence invisible to another company", async () => {
    const l = await legacy(media("png", 44), "image/png");
    expect((await srv.inject({ method: "POST", url: `/v1/asset-versions/${l.versionId}/reverify`, headers: auth(B, PB) })).statusCode).toBe(404);
    expect((await srv.inject({ method: "GET", url: `/v1/asset-versions/${l.versionId}/verification`, headers: auth(B, PB) })).statusCode).toBe(404);
  });

  it("stops counting a character approval when a reference later fails its media check, and refuses a new one", async () => {
    const proj = (await srv.inject({ method: "POST", url: "/v1/projects", headers: { ...auth(A, PA), "idempotency-key": "p-media2" }, payload: { brief: "media drift" } })).json();
    const actor = (await srv.inject({ method: "POST", url: "/v1/actors", headers: auth(A, PA), payload: { identity_type: "synthetic", name: "S" } })).json().id;
    const ch = (await srv.inject({ method: "POST", url: `/v1/projects/${proj.id}/characters`, headers: auth(A, PA), payload: { actor_id: actor, role_name: "Keeper" } })).json().id;
    const ref = await assetVersion(owner, A);
    expect((await srv.inject({ method: "POST", url: "/v1/rights", headers: auth(A, PA), payload: { subject: { kind: "asset_version", id: ref }, source: "licence", purposes: ["internal_review", "live_generation"] } })).statusCode).toBe(201);
    const dna = (await srv.inject({ method: "POST", url: `/v1/characters/${ch}/dna-versions`, headers: auth(A, PA), payload: { base_version: 0, manifest: manifestOf([ref]), reference_asset_version_ids: [ref] } })).json();
    const hash = (await owner.query("SELECT hash FROM artifact_versions WHERE id=$1", [dna.version_id])).rows[0].hash;
    const approve = () => srv.inject({ method: "POST", url: "/v1/approvals", headers: auth(A, PA), payload: { subject_version_id: dna.version_id, hash, decision: "APPROVED" } });
    const first = await approve(); expect(first.statusCode).toBe(201);
    const list = () => srv.inject({ method: "GET", url: `/v1/artifact-versions/${dna.version_id}/approvals`, headers: auth(A, PA) });
    expect((await list()).json()[0].current).toBe(true);
    await owner.query("INSERT INTO media_verifications(tenant_id,asset_version_id,object_key,status,reason) SELECT tenant_id,id,object_key,'rejected','re-check failed' FROM asset_versions WHERE id=$1", [ref]);
    expect((await list()).json()[0].current).toBe(false);
    const again = await approve();
    expect(again.statusCode).toBe(409);
    expect(again.json().uncleared).toEqual([{ subject: { kind: "asset_version", id: ref }, reason: "media_unverified" }]);
  });
  it("answers a repeated completion of a pre-migration upload with a clear conflict, not a 500", async () => {
    const data = media("png", 45), key = `tenant/${A}/${"00000000-0000-4000-8000-000000000045"}`;
    const id = (await owner.query("INSERT INTO upload_intents(tenant_id,mime,bytes,sha256,object_key,status) VALUES ($1,'image/png',$2,$3,$4,'done') RETURNING id", [A, data.length, sha(data), key])).rows[0].id;
    const r = await complete(id);
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe("STATE_CONFLICT");
  });
});

