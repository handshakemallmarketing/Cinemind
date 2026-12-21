import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import type { Storage } from "../storage";
import { authorize, requireSession, type Ctx } from "./projects";

const ALLOWED_MIME = new Set(["video/mp4", "image/png", "image/jpeg", "audio/wav", "audio/mpeg"]);
const MAX_BYTES = 2 * 1024 ** 3;

export function registerAssets(app: FastifyInstance, ctx: Ctx, storage: Storage) {
  app.post("/v1/assets/uploads", async (req, reply) => {
    const s = requireSession(req, ctx);
    const b = (req.body ?? {}) as { mime?: string; bytes?: number; sha256?: string };
    if (!b.mime || !ALLOWED_MIME.has(b.mime)) throw new Problem(422, "INVALID", "That file type is not allowed");
    if (!Number.isInteger(b.bytes) || (b.bytes as number) <= 0 || (b.bytes as number) > MAX_BYTES) throw new Problem(422, "INVALID", "File size is missing or too large");
    if (!b.sha256 || !/^[0-9a-f]{64}$/.test(b.sha256)) throw new Problem(422, "INVALID", "A SHA-256 hash is required");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director", "editor"]);
      const key = `tenant/${s.tenantId}/${randomUUID()}`;
      const r = await c.query("INSERT INTO upload_intents(tenant_id,mime,bytes,sha256,object_key,created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
        [s.tenantId, b.mime, b.bytes, b.sha256, key, s.principalId]);
      return { upload_id: r.rows[0].id as string, object_key: key, put_url: await storage.signPut(key, b.mime!, b.bytes!) };
    });
    return reply.code(201).send(out);
  });

  app.post("/v1/assets/uploads/:id/complete", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    // The check runs in its own transaction so a failed upload is recorded even though we then answer 422.
    const verdict = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director", "editor"]);
      const r = await c.query("SELECT * FROM upload_intents WHERE id=$1 FOR UPDATE", [id]);
      const u = r.rows[0];
      if (!u) throw new Problem(404, "NOT_FOUND", "Upload not found");
      if (u.status !== "pending") throw new Problem(409, "STATE_CONFLICT", "This upload was already finished");
      const head = await storage.head(u.object_key);
      const ok = head !== null && head.bytes === Number(u.bytes) && (await storage.readHash(u.object_key)) === u.sha256;
      if (!ok) {
        if (head) await storage.remove(u.object_key);
        await c.query("UPDATE upload_intents SET status='failed' WHERE id=$1", [id]);
        return { ok: false as const };
      }
      // Move the verified bytes to a content-addressed key so the upload URL can no longer change them.
      const finalKey = `tenant/${s.tenantId}/blobs/${u.sha256}`;
      await storage.copy(u.object_key, finalKey);
      await storage.remove(u.object_key);
      const a = await c.query("INSERT INTO assets(tenant_id,kind,created_by) VALUES ($1,$2,$3) RETURNING id", [s.tenantId, u.mime.split("/")[0], s.principalId]);
      const v = await c.query("INSERT INTO asset_versions(tenant_id,asset_id,object_key,sha256,bytes,mime,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
        [s.tenantId, a.rows[0].id, finalKey, u.sha256, u.bytes, u.mime, s.principalId]);
      await c.query("UPDATE upload_intents SET status='done' WHERE id=$1", [id]);
      return { ok: true as const, asset_id: a.rows[0].id as string, asset_version_id: v.rows[0].id as string };
    });
    if (!verdict.ok) throw new Problem(422, "UPLOAD_MISMATCH", "The uploaded file does not match what was declared", "Upload it again.");
    return reply.code(201).send(verdict);
  });

  app.get("/v1/assets/:id/url", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const key = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director", "editor"]);
      const r = await c.query("SELECT object_key FROM asset_versions WHERE asset_id=$1 ORDER BY created_at DESC LIMIT 1", [id]);
      if (!r.rows[0]) throw new Problem(404, "NOT_FOUND", "Asset not found");
      return r.rows[0].object_key as string;
    });
    return { url: await storage.signGet(key), expires_in: 300 };
  });
}
