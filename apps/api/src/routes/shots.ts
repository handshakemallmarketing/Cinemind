import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { sha256 } from "../idempotency";
import { registerVersion } from "../graph";
import { latestElements } from "../screenplay";
import { authorizeProject, requireSession, type Ctx } from "./projects";
import type { PoolClient } from "pg";

function frames(v: unknown): number {
  if (!Number.isInteger(v) || (v as number) <= 0) throw new Problem(422, "INVALID", "duration_frames must be a whole number of frames above zero");
  return v as number;
}

// The shot, its first version and its place in the version graph, in the caller's transaction.
export async function insertShot(c: PoolClient, tenantId: string, principalId: string, sceneId: string, d: number, instructions: string) {
  // One creation at a time per scene, so the position counted here is not claimed twice.
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`scene:${sceneId}`]);
  // The next position after the highest one, not after the count: a shot moved out of a scene leaves a gap, and counting would reuse a taken position.
  const n = await c.query("SELECT COALESCE(max(position),0)::int AS n FROM shots WHERE scene_id=$1", [sceneId]);
  const shot = await c.query("INSERT INTO shots(tenant_id, scene_id, position, created_by) VALUES ($1,$2,$3,$4) RETURNING id", [tenantId, sceneId, n.rows[0].n + 1, principalId]);
  await c.query("INSERT INTO shot_versions(tenant_id, shot_id, version_no, duration_frames, instructions, hash, created_by) VALUES ($1,$2,1,$3,$4,$5,$6)",
    [tenantId, shot.rows[0].id, d, instructions, sha256(`${d}:${instructions}`), principalId]);
  await registerVersion(c, { tenantId, principalId, kind: "shot", logicalId: shot.rows[0].id, versionNo: 1, hash: sha256(`${d}:${instructions}`) });
  return { shot_id: shot.rows[0].id as string, version_no: 1, fps: 24 };
}

export const STARTER_FRAMES = 120; // five seconds at 24 frames a second
const STARTER_LIMIT = 300;

export function registerShots(app: FastifyInstance, ctx: Ctx) {
  app.post("/v1/projects/:id/scenes", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const position = (req.body as { position?: number } | undefined)?.position;
    if (!Number.isInteger(position)) throw new Problem(422, "INVALID", "position is required");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { project: id });
      const p = await c.query("SELECT id FROM projects WHERE id=$1", [id]);
      if (!p.rows[0]) throw new Problem(404, "NOT_FOUND", "Project not found");
      const r = await c.query("INSERT INTO scenes(tenant_id, project_id, position, created_by) VALUES ($1,$2,$3,$4) RETURNING id", [s.tenantId, id, position, s.principalId]);
      return { id: r.rows[0].id as string };
    });
    return reply.code(201).send(out);
  });

  // One starter shot for each beat of every scene that has no shots yet. A scene that already has shots is left alone, so pressing
  // it again adds nothing. The person then sets each shot's length and framing; nothing is generated and nothing is spent.
  app.post("/v1/projects/:id/shots/starter", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`starter-shots:${id}`]);
      const live = (await latestElements(c, id)).filter((e) => !e.removed);
      const scenes = live.filter((e) => e.kind === "scene" && e.scene_id).sort((a, b) => a.position - b.position);
      if (scenes.length === 0) throw new Problem(409, "NO_SCREENPLAY", "This film has no screenplay scenes yet", "Write or draft a screenplay first, then add starter shots.");
      const content = new Map((await c.query("SELECT id, content FROM sp_element_versions WHERE id = ANY($1::uuid[])", [live.map((e) => e.version_id)])).rows.map((r) => [r.id as string, (r.content ?? {}) as Record<string, unknown>]));
      const say = (e: { version_id: string }, key: string) => (typeof content.get(e.version_id)?.[key] === "string" ? (content.get(e.version_id)![key] as string).trim() : "");
      let added = 0, skipped = 0;
      const plan: { scene: string; text: string }[] = [];
      for (const sc of scenes) {
        if ((await c.query("SELECT 1 FROM shots WHERE scene_id=$1 LIMIT 1", [sc.scene_id])).rowCount) { skipped++; continue; }
        const beats = live.filter((e) => e.kind === "beat" && e.parent_element_id === sc.element_id).sort((a, b) => a.position - b.position);
        if (beats.length === 0) plan.push({ scene: sc.scene_id!, text: say(sc, "heading").slice(0, 500) });
        for (const b of beats) plan.push({ scene: sc.scene_id!, text: (say(b, "action") || say(b, "purpose")).slice(0, 500) });
      }
      if (plan.length > STARTER_LIMIT) throw new Problem(422, "TOO_MANY", `That would add ${plan.length} shots at once`, `Starter shots add at most ${STARTER_LIMIT} at a time. Add shots to the scenes you need by hand.`);
      for (const p of plan) { await insertShot(c, s.tenantId, s.principalId, p.scene, STARTER_FRAMES, p.text); added++; }
      return { added, scenes_skipped: skipped };
    });
    return reply.code(out.added > 0 ? 201 : 200).send(out);
  });

  app.post("/v1/scenes/:id/shots", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { duration_frames?: unknown; instructions?: string };
    const d = frames(b.duration_frames);
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { scene: id });
      const sc = await c.query("SELECT id FROM scenes WHERE id=$1", [id]);
      if (!sc.rows[0]) throw new Problem(404, "NOT_FOUND", "Scene not found");
      return await insertShot(c, s.tenantId, s.principalId, id, d, b.instructions ?? "");
    });
    return reply.code(201).send(out);
  });

  // An edit adds a version; the earlier ones stay as they were.
  app.post("/v1/shots/:id/versions", async (req, reply) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { duration_frames?: unknown; instructions?: string; base_version?: number };
    const d = frames(b.duration_frames);
    if (!Number.isInteger(b.base_version)) throw new Problem(422, "INVALID", "base_version is required");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { shot: id });
      // The app role cannot UPDATE shots (they are append-only), so serialise edits with an advisory lock instead of FOR UPDATE.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [id]);
      const sh = await c.query("SELECT id FROM shots WHERE id=$1", [id]);
      if (!sh.rows[0]) throw new Problem(404, "NOT_FOUND", "Shot not found");
      const cur = await c.query("SELECT max(version_no)::int AS v FROM shot_versions WHERE shot_id=$1", [id]);
      if (cur.rows[0].v !== b.base_version) throw new Problem(409, "REVISION_CONFLICT", "The shot changed since you opened it", `Latest version is ${cur.rows[0].v}`);
      const instructions = b.instructions ?? "";
      const next = cur.rows[0].v + 1;
      await c.query("INSERT INTO shot_versions(tenant_id, shot_id, version_no, duration_frames, instructions, hash, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [s.tenantId, id, next, d, instructions, sha256(`${d}:${instructions}`), s.principalId]);
      await registerVersion(c, { tenantId: s.tenantId, principalId: s.principalId, kind: "shot", logicalId: id, versionNo: next, hash: sha256(`${d}:${instructions}`) });
      return { version_no: next };
    });
    return reply.code(201).send(out);
  });

  // Moves a shot to the end of another scene of the same film. Only a shot nothing has been built on can move (see migration 0027).
  app.post("/v1/shots/:id/move", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const to = (req.body as { to_scene_id?: unknown } | undefined)?.to_scene_id;
    if (typeof to !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(to)) throw new Problem(422, "INVALID", "to_scene_id is required");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      // Both ends must be this person's to change: a shot they may edit, and a scene in a film they may edit.
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { shot: id }, { scene: to });
      // FOR UPDATE waits for anyone in the middle of saving a production context on this shot (the insert holds the row), and makes them wait for us. A specification and a take both need a context first, so a shot with no context cannot be gaining either.
      const sh = (await c.query("SELECT sh.scene_id, sh.position, sc.project_id FROM shots sh JOIN scenes sc ON sc.tenant_id=sh.tenant_id AND sc.id=sh.scene_id WHERE sh.id=$1 FOR UPDATE OF sh", [id])).rows[0];
      if (!sh) throw new Problem(404, "NOT_FOUND", "Shot not found");
      const target = (await c.query("SELECT project_id FROM scenes WHERE id=$1", [to])).rows[0];
      if (!target) throw new Problem(404, "NOT_FOUND", "Scene not found");
      if (target.project_id !== sh.project_id) throw new Problem(422, "INVALID", "A shot can only move to a scene of the same film");
      if (sh.scene_id === to) throw new Problem(409, "ALREADY_THERE", "The shot is already in that scene");
      // One move at a time per shot and per target scene, so the position counted here is not claimed twice.
      for (const k of [`shot:${id}`, `scene:${to}`].sort()) await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [k]);
      const work = (await c.query(
        `SELECT (SELECT count(*) FROM shot_specs WHERE shot_id=$1)::int AS specs, (SELECT count(*) FROM takes WHERE shot_id=$1)::int AS takes,
                (SELECT count(*) FROM production_contexts WHERE shot_id=$1)::int AS contexts`, [id])).rows[0];
      if (work.specs || work.takes || work.contexts)
        throw new Problem(409, "SHOT_HAS_WORK", "This shot cannot move because work has been built on it", "It has a specification, a take or a production context made for its current scene. Add a new shot in the other scene instead.");
      const now = (await c.query("SELECT scene_id, position FROM shots WHERE id=$1", [id])).rows[0];
      if (now.scene_id !== sh.scene_id) throw new Problem(409, "REVISION_CONFLICT", "The shot was moved by someone else", "Reload and try again");
      const pos = (await c.query("SELECT COALESCE(max(position),0)::int + 1 AS p FROM shots WHERE scene_id=$1", [to])).rows[0].p as number;
      await c.query("UPDATE shots SET scene_id=$2, position=$3 WHERE id=$1", [id, to, pos]);
      await c.query("INSERT INTO shot_moves(tenant_id, shot_id, from_scene_id, to_scene_id, from_position, to_position, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)",
        [s.tenantId, id, sh.scene_id, to, sh.position, pos, s.principalId]);
      return { shot_id: id, scene_id: to, position: pos };
    });
  });

  app.get("/v1/shots/:id/versions", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner", "director", "editor"], { shot: id });
      const r = await c.query("SELECT version_no, duration_frames, instructions FROM shot_versions WHERE shot_id=$1 ORDER BY version_no", [id]);
      if (!r.rows.length) throw new Problem(404, "NOT_FOUND", "Shot not found");
      return r.rows;
    });
  });
}
