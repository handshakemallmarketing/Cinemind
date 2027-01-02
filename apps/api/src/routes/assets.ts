import { requireRights } from "../media-rights";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import type { Storage } from "../storage";
import { verifyMedia } from "../media";
import { unverifiedAmong } from "../media-evidence";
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

  // Completing an upload is two transactions. The first checks the bytes
  // against the declaration, publishes the immutable blob and durably records
  // QUARANTINED before anything decodes them. The second takes the intent's row
  // lock, decodes, and records the verdict. Concurrent or repeated completions
  // queue on that lock and then replay the committed verdict, so a second asset
  // is never made and a restart mid-decode is retried from QUARANTINED.
  app.post("/v1/assets/uploads/:id/complete", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    type Outcome = { state: "done"; asset_id: string; asset_version_id: string; fresh: boolean }
      | { state: "mismatch" | "rejected"; reason: string; fresh: boolean } | { state: "quarantined" };

    const stage = await withTenant(ctx.pool, s.tenantId, async (c): Promise<Outcome> => {
      await authorize(req, c, s, ["owner", "director", "editor"]);
      const u = (await c.query("SELECT * FROM upload_intents WHERE id=$1 FOR UPDATE", [id])).rows[0];
      if (!u) throw new Problem(404, "NOT_FOUND", "Upload not found");
      const replay = await replayOf(c, u);
      if (replay) return replay;
      if (u.status === "quarantined") return { state: "quarantined" };
      const finalKey = `tenant/${s.tenantId}/blobs/${u.sha256}`;
      const ok = await storage.verifyAndPromote(u.object_key, finalKey, { bytes: Number(u.bytes), sha256: u.sha256 });
      if (!ok) {
        const reason = "The uploaded file does not match its declared size and checksum";
        await c.query("UPDATE upload_intents SET status='failed', failure_reason=$2 WHERE id=$1", [id, reason]);
        await c.query("INSERT INTO media_verifications(tenant_id,upload_intent_id,object_key,status,reason,created_by) VALUES ($1,$2,$3,'rejected',$4,$5)", [s.tenantId, id, u.object_key, reason, s.principalId]);
        await c.query("INSERT INTO storage_cleanup_debts(tenant_id,object_key,reason) VALUES ($1,$2,'upload finished') ON CONFLICT DO NOTHING", [s.tenantId, u.object_key]);
        return { state: "mismatch", reason, fresh: true };
      }
      await c.query("UPDATE upload_intents SET status='quarantined' WHERE id=$1", [id]);
      await c.query("INSERT INTO media_verifications(tenant_id,upload_intent_id,object_key,status,created_by) VALUES ($1,$2,$3,'quarantined',$4)", [s.tenantId, id, finalKey, s.principalId]);
      return { state: "quarantined" };
    });

    const outcome: Outcome = stage.state !== "quarantined" ? stage : await withTenant(ctx.pool, s.tenantId, async (c): Promise<Outcome> => {
      const u = (await c.query("SELECT * FROM upload_intents WHERE id=$1 FOR UPDATE", [id])).rows[0];
      const replay = await replayOf(c, u);
      if (replay) return { ...replay, fresh: false } as Outcome;
      const finalKey = `tenant/${s.tenantId}/blobs/${u.sha256}`;
      const verdict = await storage.withLocalFile(finalKey, (path) => verifyMedia(path, u.mime));
      // The upload key is removed only after this commit; the debt row makes that survive a crash.
      await c.query("INSERT INTO storage_cleanup_debts(tenant_id,object_key,reason) VALUES ($1,$2,'upload finished') ON CONFLICT DO NOTHING", [s.tenantId, u.object_key]);
      if (!verdict.ok) {
        await c.query("UPDATE upload_intents SET status='rejected', failure_reason=$2 WHERE id=$1", [id, verdict.reason]);
        await c.query("INSERT INTO media_verifications(tenant_id,upload_intent_id,object_key,status,decoder,reason,created_by) VALUES ($1,$2,$3,'rejected',$4,$5,$6)", [s.tenantId, id, finalKey, verdict.decoder ?? null, verdict.reason, s.principalId]);
        return { state: "rejected", reason: verdict.reason, fresh: true };
      }
      const a = await c.query("INSERT INTO assets(tenant_id,kind,created_by) VALUES ($1,$2,$3) RETURNING id", [s.tenantId, u.mime.split("/")[0], s.principalId]);
      const v = await c.query("INSERT INTO asset_versions(tenant_id,asset_id,object_key,sha256,bytes,mime,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id",
        [s.tenantId, a.rows[0].id, finalKey, u.sha256, u.bytes, u.mime, s.principalId]);
      await c.query("INSERT INTO media_verifications(tenant_id,upload_intent_id,asset_version_id,object_key,status,decoder,probe,created_by) VALUES ($1,$2,$3,$4,'verified',$5,$6,$7)",
        [s.tenantId, id, v.rows[0].id, finalKey, verdict.decoder, JSON.stringify(verdict.probe), s.principalId]);
      await c.query("UPDATE upload_intents SET status='done', asset_version_id=$2 WHERE id=$1", [id, v.rows[0].id]);
      return { state: "done", asset_id: a.rows[0].id, asset_version_id: v.rows[0].id, fresh: true };
    });

    if (outcome.state !== "quarantined" && outcome.fresh) await settleCleanup(ctx, s.tenantId, req.log, storage);
    if (outcome.state === "mismatch") throw new Problem(422, "UPLOAD_MISMATCH", "The uploaded file does not match what was declared", "Upload it again.");
    if (outcome.state === "rejected") throw new Problem(422, "MEDIA_REJECTED", "The file is not valid media of the declared type", outcome.reason);
    if (outcome.state !== "done") throw new Problem(500, "INTERNAL", "Upload verification did not finish");
    return reply.code(outcome.fresh ? 201 : 200).send({ ok: true, asset_id: outcome.asset_id, asset_version_id: outcome.asset_version_id, replayed: !outcome.fresh });
  });

  // Sweeps this tenant's staged uploads that were finished but not yet removed.
  app.post("/v1/assets/cleanup/reconcile", async (req) => {
    const s = requireSession(req, ctx);
    await withTenant(ctx.pool, s.tenantId, (c) => authorize(req, c, s, ["owner", "director"]));
    return settleCleanup(ctx, s.tenantId, req.log, storage);
  });

  app.get("/v1/asset-versions/:id/verification", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director", "editor"]);
      if (!(await c.query("SELECT 1 FROM asset_versions WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Asset version not found");
      const ev = await c.query("SELECT status, decoder, probe, reason, created_at FROM media_verifications WHERE asset_version_id=$1 ORDER BY seq", [id]);
      const unverified = await unverifiedAmong(c, [id]);
      return { verified: unverified.length === 0, evidence: ev.rows };
    });
  });

  // The safe route for legacy media: decode the stored blob again and append the verdict.
  app.post("/v1/asset-versions/:id/reverify", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director"]);
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`media:${id}`]);
      const v = (await c.query("SELECT * FROM asset_versions WHERE id=$1", [id])).rows[0];
      if (!v) throw new Problem(404, "NOT_FOUND", "Asset version not found");
      const verdict = await storage.withLocalFile(v.object_key, (path) => verifyMedia(path, v.mime));
      await c.query("INSERT INTO media_verifications(tenant_id,asset_version_id,object_key,status,decoder,probe,reason,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
        [s.tenantId, id, v.object_key, verdict.ok ? "verified" : "rejected", verdict.decoder ?? null, verdict.ok ? JSON.stringify(verdict.probe) : null, verdict.ok ? null : verdict.reason, s.principalId]);
      return { verified: verdict.ok, reason: verdict.ok ? null : verdict.reason };
    });
    return reply.code(200).send(out);
  });

  app.get("/v1/assets/:id/url", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const key = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director", "editor"]);
      const r = await c.query("SELECT id, object_key FROM asset_versions WHERE asset_id=$1 ORDER BY created_at DESC LIMIT 1", [id]);
      if (!r.rows[0]) throw new Problem(404, "NOT_FOUND", "Asset not found");
      if ((await unverifiedAmong(c, [r.rows[0].id])).length) throw new Problem(409, "MEDIA_UNVERIFIED", "This file has not been checked yet", "Re-verify the file before using it.");
      await requireRights(c, [{ kind: "asset_version", id: r.rows[0].id }]);                  // CM-DEC-RIGHTS-001: no new link once recorded rights have lapsed
      return r.rows[0].object_key as string;
    });
    return { url: await storage.signGet(key), expires_in: 300 };
  });
}

// The committed answer for a finished intent, or null while it is still open.
async function replayOf(c: import("pg").PoolClient, u: { status: string; failure_reason: string | null; asset_version_id: string | null; id: string }) {
  if (u.status === "done") {
    // Completed before migration 0014 recorded the result; 0016 backfills what can be matched.
    if (!u.asset_version_id) throw new Problem(409, "STATE_CONFLICT", "This upload finished before results were recorded", "Look the file up in your assets instead of completing it again.");
    const a = await c.query("SELECT asset_id FROM asset_versions WHERE id=$1", [u.asset_version_id]);
    return { state: "done" as const, asset_id: a.rows[0].asset_id as string, asset_version_id: u.asset_version_id as string, fresh: false };
  }
  if (u.status === "failed") return { state: "mismatch" as const, reason: u.failure_reason ?? "", fresh: false };
  if (u.status === "rejected") return { state: "rejected" as const, reason: u.failure_reason ?? "", fresh: false };
  return null;
}

// Removes staged uploads whose database state is final. A failure leaves the debt open for the next run.
async function settleCleanup(ctx: Ctx, tenantId: string, log: { warn: (o: unknown, m: string) => void }, st: Storage) {
  return withTenant(ctx.pool, tenantId, async (c) => {
    const debts = (await c.query("SELECT id, object_key FROM storage_cleanup_debts WHERE resolved_at IS NULL ORDER BY created_at")).rows;
    let removed = 0, failed = 0;
    for (const d of debts) {
      try { await st.remove(d.object_key); await c.query("UPDATE storage_cleanup_debts SET resolved_at=now() WHERE id=$1", [d.id]); removed++; }
      catch (err) { failed++; log.warn({ err, key: d.object_key }, "upload cleanup pending"); }
    }
    return { removed, still_pending: failed };
  });
}
