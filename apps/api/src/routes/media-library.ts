import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { framesAvailable } from "../timeline";
import { authorize, requireSession, type Ctx } from "./projects";

// The checked media a timeline can use, with how many frames of picture and of sound each file really holds, so an editor can
// offer only what will be accepted. Media belongs to the whole company, not to one film, so this needs access to all films
// (the same rule as every other media route). Still images are left out: a timeline cannot hold them yet.
export function registerMediaLibrary(app: FastifyInstance, ctx: Ctx) {
  app.get("/v1/media", async (req) => {
    const s = requireSession(req, ctx);
    const kind = (req.query as { kind?: string }).kind;
    if (kind !== undefined && kind !== "video" && kind !== "audio") throw new Problem(422, "INVALID", "kind must be video or audio");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director", "editor"]);
      const rows = (await c.query(
        `SELECT v.id, v.mime, v.bytes::text AS bytes, v.created_at, m.probe FROM asset_versions v
           JOIN LATERAL (SELECT * FROM media_verifications x WHERE x.tenant_id=v.tenant_id AND x.asset_version_id=v.id AND x.status<>'quarantined' ORDER BY x.seq DESC LIMIT 1) m ON true
          WHERE m.status='verified' AND v.mime NOT LIKE 'image/%' ORDER BY v.created_at DESC, v.id LIMIT 200`)).rows;
      const media = rows.map((r) => {
        const probe = { streams: (r.probe?.streams ?? []) as { type: string; durationSeconds?: number | null }[], duration_seconds: typeof r.probe?.durationSeconds === "number" ? r.probe.durationSeconds as number : null };
        return { asset_version_id: r.id as string, mime: r.mime as string, bytes: Number(r.bytes), created_at: r.created_at as string, video_frames: framesAvailable(probe, "video"), audio_frames: framesAvailable(probe, "audio") };
      }).filter((m) => (m.video_frames ?? 0) > 0 || (m.audio_frames ?? 0) > 0)
        .filter((m) => kind === undefined || (kind === "video" ? (m.video_frames ?? 0) > 0 : (m.audio_frames ?? 0) > 0));
      return { media };
    });
  });
}
