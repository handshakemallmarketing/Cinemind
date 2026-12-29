import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { decisionTime, isCleared, INTERNAL } from "../rights";
import { validDecision } from "./production";
import { evaluate, record } from "../policy";
import { unverifiedAmong } from "../media-evidence";
import { blackFramesOf, captionFiles, buildPlan, decoderVersion, dropDir, hashFile, PROFILE, renderFiles, RenderRefused, workDir, type Built } from "../render";
import type { Storage } from "../storage";
import type { Edl, SourceRecord, Warning } from "../timeline";
import { authorizeProject, requireSession, type Ctx } from "./projects";

const ALL = ["owner", "director", "editor"] as const;
const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

// At most two renders at once, so a burst of requests cannot take every processor.
class Slots { private n = 0; private q: (() => void)[] = []; constructor(private max: number) {}
  async run<T>(fn: () => Promise<T>): Promise<T> { if (this.n >= this.max) await new Promise<void>((r) => this.q.push(r)); this.n++; try { return await fn(); } finally { this.n--; this.q.shift()?.(); } } }
const slots = new Slots(2);

const COLUMNS = "id, revision_no, edl_hash, profile, status, failure, renderer, output_sha256, output_bytes::text AS output_bytes, probe, qc, qc_status, original_render_id, matches_original, created_at";
type Row = Record<string, unknown>;
const shape = (r: Row, extra: Row = {}) => ({ ...r, output_bytes: r.output_bytes === null || r.output_bytes === undefined ? null : Number(r.output_bytes), ...extra });

// Rights are judged again whenever a film is made, reused or shown, not only when it was first made. Without this, a film that already exists stays reachable after the
// rights for a clip it uses were revoked or ran out. This is deliberately narrower than the export rule: a private preview of media that never had any rights recorded is
// still allowed (the studio's long-standing rule for internal review), but media whose rights WERE recorded and are no longer in force holds the film back.
const stillCleared = async (c: PoolClient, sources: { asset_version_id: string }[]) => {
  const now = await decisionTime(c);
  for (const src of sources) {
    const recorded = (await c.query("SELECT 1 FROM rights_records WHERE asset_version_id=$1", [src.asset_version_id])).rowCount;
    if (recorded && !(await isCleared(c, { kind: "asset_version", id: src.asset_version_id }, now, null, INTERNAL)))
      throw new Problem(409, "RIGHTS_NOT_CLEARED", "Rights for a clip in this film are no longer cleared", "Add or renew the rights for the clip, then try again.");
  }
};
const sourcesOfRender = async (c: PoolClient, rid: string) => ((await c.query("SELECT t.sources FROM renders r JOIN timeline_revisions t ON t.id=r.timeline_revision_id WHERE r.id=$1", [rid])).rows[0]?.sources ?? []) as { asset_version_id: string }[];

export function registerRender(app: FastifyInstance, ctx: Ctx, storage: Storage) {
  const project = async (req: import("fastify").FastifyRequest, c: PoolClient, s: ReturnType<typeof requireSession>, id: string) => {
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    const role = await authorizeProject(req, c, s, [...ALL], { project: id });
    if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
    return role;
  };

  app.post("/v1/projects/:id/timeline/revisions/:n/renders", async (req, reply) => {
    const s = requireSession(req, ctx); const { id, n } = req.params as { id: string; n: string };
    const rebuild = (req.body as { rebuild?: unknown } | null)?.rebuild === true;
    const rn = Number(n); if (!Number.isInteger(rn) || rn < 1) throw new Problem(404, "NOT_FOUND", "Timeline revision not found");

    // 1. Check the request and the sources, and write down the policy decision.
    const pre = await withTenant(ctx.pool, s.tenantId, async (c) => {
      const role = await project(req, c, s, id);
      const rev = (await c.query("SELECT id, edl, edl_hash, duration_frames, sources, warnings FROM timeline_revisions WHERE project_id=$1 AND revision_no=$2", [id, rn])).rows[0] as { id: string; edl: Edl; edl_hash: string; duration_frames: number; sources: SourceRecord[]; warnings: Warning[] } | undefined;
      if (!rev) throw new Problem(404, "NOT_FOUND", "Timeline revision not found");
      const prior = (await c.query(`SELECT ${COLUMNS}, captions FROM renders WHERE timeline_revision_id=$1 AND profile=$2 ORDER BY created_at, id`, [rev.id, PROFILE])).rows as Row[];
      const first = prior.find((r) => r.status === "succeeded");
      await stillCleared(c, rev.sources);                       // before anything is reused or built: revoked or expired rights stop both
      if (first && !rebuild) return { reuse: shape(first) };
      const e = await evaluate(c, { action: "private_render", subjectId: id, role, now: await decisionTime(c) });
      if (!e.eligible) throw new Problem(409, "NOT_READY", "This timeline cannot be rendered", "Fix the items listed, then try again.", { blockers: e.failed, policy_version: e.policy_version });
      const authorized = await validDecision(c, id, "render_authorization", rev.id, rev.edl_hash, await decisionTime(c));
      if (!authorized) throw new Problem(409, "NOT_AUTHORIZED", "Rendering has not been authorized for this edit", "A director or owner must authorize rendering of this exact timeline revision first.");
      let plan; try { plan = buildPlan(rev.edl, rev.duration_frames, rev.sources.map((x) => ({ asset_version_id: x.asset_version_id, mime: x.mime }))); }
      catch (err) { if (err instanceof RenderRefused) throw new Problem(422, err.code, err.message); throw err; }
      // The saved record and the stored media must still agree, and the media must still pass its checks.
      const ids = rev.sources.map((x) => x.asset_version_id);
      const bad = await unverifiedAmong(c, ids);
      const now = (await c.query("SELECT id, object_key, sha256, bytes::text AS bytes FROM asset_versions WHERE id = ANY($1::uuid[])", [ids])).rows as { id: string; object_key: string; sha256: string; bytes: string }[];
      const keyOf = new Map(now.map((r) => [r.id.toLowerCase(), r]));
      const changed = rev.sources.filter((x) => { const r = keyOf.get(x.asset_version_id.toLowerCase()); return !r || r.sha256 !== x.sha256 || Number(r.bytes) !== x.bytes; }).map((x) => x.asset_version_id);
      if (bad.length || changed.length) throw new Problem(409, "SOURCE_NOT_READY", "Some media in this timeline can no longer be used", "Check the media again or replace the clips, then save a new revision.", { unverified: bad, changed });
      const evalId = await record(c, s.tenantId, s.principalId, e);
      return { rev, plan, keys: new Map(now.map((r) => [r.id.toLowerCase(), r.object_key])), evalId, original: first ? { id: first.id as string, sha: first.output_sha256 as string } : null };
    });
    if ("reuse" in pre) return reply.code(200).send({ ...pre.reuse, reused: true });

    // 2. Build the film with no database transaction open.
    const { rev, plan, keys, evalId, original } = pre;
    const dir = await workDir();
    let built: Built | { ok: false; failure: string }; let stored: { key: string; bytes: number; sha256: string } | null = null;
    try {
      built = await slots.run(async () => {
        const paths: string[] = [];
        const open = async (k: number): Promise<Built> => {
          if (k === plan.inputs.length) {
            const hasAudio = rev.edl.tracks.some((t) => t.kind === "audio" && t.items.length > 0);
            return renderFiles(plan, paths, dir, blackFramesOf(rev.edl, rev.duration_frames), hasAudio);
          }
          const input = plan.inputs[k]!, key = keys.get(input.versionId)!;
          // Reading a source can fail (missing or unreadable file); that is a recorded failure, never a lost attempt.
          let inner: Built | undefined;
          try {
            await storage.withLocalFile(key, async (path) => {
              const want = rev.sources.find((x) => x.asset_version_id.toLowerCase() === input.versionId)!.sha256;
              if ((await hashFile(path)) !== want) { inner = { ok: false, failure: "A source file does not match the checksum saved with this revision" }; return; }
              paths.push(path); inner = await open(k + 1);
            });
          } catch { return { ok: false, failure: "A source file could not be read from storage" } as Built; }
          return inner ?? ({ ok: false, failure: "A source file could not be read from storage" } as Built);
        };
        return open(0);
      }).catch((): Built => ({ ok: false, failure: "The render could not be completed" }));
      if (built.ok) {
        try { stored = await storage.importFile(s.tenantId, built.path); }
        catch { built = { ok: false, failure: "The finished film could not be saved to storage" }; }
      }
    } finally { await dropDir(dir); }

    // 3. Keep the outcome, success or not.
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      const ffmpeg = await decoderVersion().catch(() => "unknown");
      const renderer = { profile: PROFILE, ffmpeg, plan_hash: plan.planHash, threads: 1, bitexact: true, provider: null };
      const captions = captionFiles(rev.edl);
      const ok = built.ok && stored;
      const matches = ok && original ? stored!.sha256 === original.sha : null;
      const row = (await c.query(
        `INSERT INTO renders(tenant_id, project_id, timeline_revision_id, revision_no, edl_hash, profile, status, failure, renderer, output_key, output_sha256, output_bytes, probe, qc, qc_status, captions, original_render_id, matches_original, policy_evaluation_id, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING ${COLUMNS}`,
        [s.tenantId, id, rev.id, rn, rev.edl_hash, PROFILE, ok ? "succeeded" : "failed", ok ? null : (built as { failure: string }).failure, JSON.stringify(renderer),
          ok ? stored!.key : null, ok ? stored!.sha256 : null, ok ? stored!.bytes : null, ok ? JSON.stringify((built as { probe: unknown }).probe) : null,
          JSON.stringify(ok ? (built as { checks: unknown }).checks : []), ok ? (built as { qc_status: string }).qc_status : null, JSON.stringify(captions),
          ok && original ? original.id : null, matches, evalId, s.principalId])).rows[0] as Row;
      return shape(row, { captions });
    });
    return reply.code(201).send({ ...out, reused: false });
  });

  app.get("/v1/projects/:id/renders", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string }; const q = req.query as { revision?: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await project(req, c, s, id);
      const rows = (await c.query(`SELECT ${COLUMNS} FROM renders WHERE project_id=$1 ${q.revision ? "AND revision_no=$2" : ""} ORDER BY created_at, id`, q.revision ? [id, Number(q.revision) || 0] : [id])).rows as Row[];
      return rows.map((r) => shape(r));
    });
  });

  const one = async (c: PoolClient, id: string, rid: string) => {
    if (!isUuid(rid)) throw new Problem(404, "NOT_FOUND", "Render not found");
    const r = (await c.query(`SELECT ${COLUMNS}, captions, output_key FROM renders WHERE id=$1 AND project_id=$2`, [rid, id])).rows[0] as Row | undefined;
    if (!r) throw new Problem(404, "NOT_FOUND", "Render not found");
    return r;
  };
  app.get("/v1/projects/:id/renders/:rid", async (req) => {
    const s = requireSession(req, ctx); const { id, rid } = req.params as { id: string; rid: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => { await project(req, c, s, id); const { output_key: _k, ...r } = await one(c, id, rid); return shape(r); });
  });

  // A short-lived private link. A film that failed its technical checks is not handed out.
  app.get("/v1/projects/:id/renders/:rid/url", async (req) => {
    const s = requireSession(req, ctx); const { id, rid } = req.params as { id: string; rid: string };
    const r = await withTenant(ctx.pool, s.tenantId, async (c) => { await project(req, c, s, id); const row = await one(c, id, rid); await stillCleared(c, await sourcesOfRender(c, rid)); return row; });
    if (r.status !== "succeeded") throw new Problem(409, "RENDER_FAILED", "This render did not produce a film", String(r.failure ?? ""));
    if (r.qc_status === "fail") throw new Problem(409, "QC_FAILED", "This film failed its technical checks", "Open the render to see which checks failed, then fix the timeline and render again.");
    return { url: await storage.signGet(r.output_key as string), expires_in: 300 };
  });

  // The film itself, for the studio's preview. It is read through the same project check as everything else,
  // refused when the film failed its checks, and compared with its recorded checksum before a byte is sent.
  // Large films are not previewed this way; a storage adapter with browser links is the way to watch those.
  const PREVIEW_MAX_BYTES = 64 * 1024 * 1024;
  app.get("/v1/projects/:id/renders/:rid/film", async (req, reply) => {
    const s = requireSession(req, ctx); const { id, rid } = req.params as { id: string; rid: string };
    const r = await withTenant(ctx.pool, s.tenantId, async (c) => { await project(req, c, s, id); const row = await one(c, id, rid); await stillCleared(c, await sourcesOfRender(c, rid)); return row; });
    if (r.status !== "succeeded") throw new Problem(409, "RENDER_FAILED", "This render did not produce a film", String(r.failure ?? ""));
    if (r.qc_status === "fail") throw new Problem(409, "QC_FAILED", "This film failed its technical checks", "Open the render to see which checks failed, then fix the timeline and render again.");
    if (Number(r.output_bytes) > PREVIEW_MAX_BYTES) throw new Problem(413, "PREVIEW_TOO_LARGE", "This film is too large to preview here", "Download it through a private link instead.");
    const bytes = await storage.withLocalFile(r.output_key as string, (p) => readFile(p));
    if (createHash("sha256").update(bytes).digest("hex") !== r.output_sha256) throw new Problem(409, "FILM_CHANGED", "The stored film does not match its record", "It has not been shown. Render the timeline again.");
    return reply.header("content-type", "video/mp4").header("cache-control", "private, no-store").header("x-content-type-options", "nosniff").send(bytes);
  });
}
