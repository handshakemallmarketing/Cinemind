import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { productionStatus } from "../orchestrator";
import { ATTRIBUTES, SUBJECTS, openConflicts, resolveAt, sceneTiming, snapshotHash, snapshotStatus } from "../film-memory";
import { authorizeProject, requireSession, type Ctx } from "./projects";

const ALL = ["owner", "director", "editor"] as const;
const DECIDE = ["owner", "director"] as const;
type Subject = { subject_kind?: string; subject_ref?: string; attribute?: string; value?: string; origin?: string };

function checkSubject(b: Subject) {
  if (!SUBJECTS.includes(b.subject_kind as never)) throw new Problem(422, "INVALID", `subject_kind must be one of ${SUBJECTS.join(", ")}`);
  if (!ATTRIBUTES.includes(b.attribute as never)) throw new Problem(422, "INVALID", `attribute must be one of ${ATTRIBUTES.join(", ")}`);
  if (typeof b.subject_ref !== "string" || !/^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,119}$/.test(b.subject_ref)) throw new Problem(422, "INVALID", "subject_ref must be a short name or ID");
  if (typeof b.value !== "string" || !b.value.trim() || b.value.length > 500) throw new Problem(422, "INVALID", "value must be 1 to 500 characters");
  if (b.origin !== "human_authored" && b.origin !== "ai_proposed") throw new Problem(422, "INVALID", "origin must be human_authored or ai_proposed");
}
async function requireSubject(c: PoolClient, projectId: string, b: Subject) {
  if (b.subject_kind === "character" && !(await c.query("SELECT 1 FROM characters WHERE id::text=lower($1) AND project_id=$2", [b.subject_ref, projectId])).rowCount)
    throw new Problem(404, "NOT_FOUND", "That character is not in this project", "Use the character's ID.");
  if (b.subject_kind === "shot" && !(await c.query("SELECT 1 FROM shots sh JOIN scenes sc ON sc.tenant_id=sh.tenant_id AND sc.id=sh.scene_id WHERE sh.id::text=lower($1) AND sc.project_id=$2", [b.subject_ref, projectId])).rowCount)
    throw new Problem(404, "NOT_FOUND", "That shot is not in this project", "Use the shot's ID.");
}
const int = (v: unknown, name: string) => { if (!Number.isInteger(v)) throw new Problem(422, "INVALID", `${name} must be a whole number`); return v as number; };

export function registerContinuity(app: FastifyInstance, ctx: Ctx) {
  // ---- Where a scene sits: screenplay, story time, edit ----
  app.put("/v1/scenes/:id/timing", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { story_time?: unknown; edit_position?: unknown };
    const st = int(b.story_time, "story_time");
    const ep = b.edit_position === undefined || b.edit_position === null ? null : int(b.edit_position, "edit_position");
    if (ep !== null && ep < 0) throw new Problem(422, "INVALID", "edit_position cannot be negative");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { scene: id });
      if (!(await c.query("SELECT 1 FROM scenes WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Scene not found");
      await c.query("INSERT INTO scene_timing(tenant_id, scene_id, story_time, edit_position, created_by) VALUES ($1,$2,$3,$4,$5)", [s.tenantId, id, st, ep, s.principalId]);
      return { scene_id: id, story_time: st, edit_position: ep };
    });
  });

  // The orderings are separate on purpose; production order is not built.
  app.get("/v1/projects/:id/sequences", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      const rows = (await c.query(
        // The screenplay's current order wins over insertion order: scenes follow their latest screenplay
        // position and drop out when removed. Scenes created before the structured screenplay keep their own position.
        `SELECT sc.id, COALESCE(sp.position, sc.position) AS position, t.story_time, t.edit_position FROM scenes sc
         LEFT JOIN LATERAL (SELECT story_time, edit_position FROM scene_timing x WHERE x.scene_id=sc.id ORDER BY seq DESC LIMIT 1) t ON true
         LEFT JOIN LATERAL (SELECT v.position, v.removed FROM sp_elements e JOIN sp_element_versions v ON v.tenant_id=e.tenant_id AND v.element_id=e.id
                            WHERE e.scene_id=sc.id ORDER BY v.version_no DESC LIMIT 1) sp ON true
         WHERE sc.project_id=$1 AND COALESCE(sp.removed, false) = false`, [id])).rows;
      const ids = (f: (a: typeof rows[number], b: typeof rows[number]) => number, keep: (r: typeof rows[number]) => boolean) => rows.filter(keep).sort(f).map((r) => r.id as string);
      return {
        screenplay: ids((a, b) => a.position - b.position, () => true),
        narrative: ids((a, b) => a.story_time - b.story_time || a.position - b.position, (r) => r.story_time !== null),
        editorial: ids((a, b) => a.edit_position - b.edit_position || a.position - b.position, (r) => r.edit_position !== null),
        production: null,
        untimed: rows.filter((r) => r.story_time === null).map((r) => r.id as string),
      };
    });
  });

  // ---- Facts: proposed by anyone on the project, true only once a person approves ----
  app.post("/v1/projects/:id/continuity/facts", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as Subject & { story_time?: unknown; supersedes_fact_id?: string; note?: string };
    checkSubject(b); const st = int(b.story_time, "story_time");
    if (b.note !== undefined && (typeof b.note !== "string" || b.note.length > 500)) throw new Problem(422, "INVALID", "note is at most 500 characters");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      await requireSubject(c, id, b);
      if (b.supersedes_fact_id) {
        const old = (await c.query("SELECT subject_kind, lower(subject_ref) r, attribute FROM continuity_facts WHERE id=$1 AND project_id=$2", [b.supersedes_fact_id, id])).rows[0];
        if (!old) throw new Problem(404, "NOT_FOUND", "The fact to replace was not found");
        if (old.subject_kind !== b.subject_kind || old.r !== b.subject_ref!.toLowerCase() || old.attribute !== b.attribute) throw new Problem(422, "INVALID", "A fact can only replace a fact about the same thing");
      }
      const r = await c.query(
        "INSERT INTO continuity_facts(tenant_id, project_id, subject_kind, subject_ref, attribute, value, story_time, origin, supersedes_fact_id, note, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id",
        [s.tenantId, id, b.subject_kind, b.subject_ref, b.attribute, b.value, st, b.origin, b.supersedes_fact_id ?? null, b.note ?? null, s.principalId]);
      return { id: r.rows[0].id as string, status: "PROPOSED" };
    });
    return reply.code(201).send(out);
  });

  app.post("/v1/continuity/facts/:id/decisions", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as { decision?: string; reason?: string };
    if (!["APPROVED", "REJECTED", "WITHDRAWN"].includes(b.decision ?? "")) throw new Problem(422, "INVALID", "decision must be APPROVED, REJECTED or WITHDRAWN");
    if (b.reason !== undefined && (typeof b.reason !== "string" || b.reason.length > 500)) throw new Problem(422, "INVALID", "reason is at most 500 characters");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      const role = await authorizeProject(req, c, s, [...DECIDE], { fact: id });
      const f = (await c.query("SELECT * FROM continuity_facts WHERE id=$1", [id])).rows[0];
      if (!f) throw new Problem(404, "NOT_FOUND", "Fact not found");
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`film:${f.project_id}`]);
      const last = (await c.query("SELECT decision FROM continuity_fact_decisions WHERE fact_id=$1 ORDER BY seq DESC LIMIT 1", [id])).rows[0]?.decision;
      if (last === b.decision) throw new Problem(409, "STATE_CONFLICT", `Already ${String(b.decision).toLowerCase()}`);
      if (b.decision === "APPROVED") {
        // A person confirming an AI proposal, or replacing an approved fact, must say why.
        if ((f.origin === "ai_proposed" || f.supersedes_fact_id) && !b.reason?.trim()) throw new Problem(422, "REASON_REQUIRED", "A reason is required", f.supersedes_fact_id ? "Replacing an approved fact needs a recorded reason." : "Approving something an AI proposed needs a recorded reason.");
        if (f.supersedes_fact_id) {
          const was = (await c.query("SELECT decision FROM continuity_fact_decisions WHERE fact_id=$1 ORDER BY seq DESC LIMIT 1", [f.supersedes_fact_id])).rows[0]?.decision;
          if (was !== "APPROVED") throw new Problem(409, "STATE_CONFLICT", "The fact it replaces is not approved");
        }
        // Two different approved facts for the same moment cannot both be true.
        const clash = (await c.query(
          `SELECT e.id, e.value FROM (SELECT g.* FROM continuity_facts g WHERE g.project_id=$1
              AND (SELECT d.decision FROM continuity_fact_decisions d WHERE d.fact_id=g.id ORDER BY d.seq DESC LIMIT 1)='APPROVED'
              AND NOT EXISTS (SELECT 1 FROM continuity_facts h WHERE h.supersedes_fact_id=g.id
                AND (SELECT d.decision FROM continuity_fact_decisions d WHERE d.fact_id=h.id ORDER BY d.seq DESC LIMIT 1)='APPROVED')) e
           WHERE e.subject_kind=$2 AND lower(e.subject_ref)=lower($3) AND e.attribute=$4 AND e.story_time=$5 AND e.id <> $6 AND e.id IS DISTINCT FROM $7 AND lower(e.value) <> lower($8)`,
          [f.project_id, f.subject_kind, f.subject_ref, f.attribute, f.story_time, id, f.supersedes_fact_id, f.value])).rows;
        if (clash.length) throw new Problem(409, "FACT_CONFLICT", "An approved fact already says something different for this moment", "Replace that fact explicitly, or reject this one.", { conflicts_with: clash.map((x) => x.id) });
      }
      // Taking away an approved replacement can bring the fact it replaced back into force.
      // That must not leave two different approved facts for one moment either.
      if (b.decision !== "APPROVED" && last === "APPROVED" && f.supersedes_fact_id) {
        const p = (await c.query("SELECT * FROM continuity_facts WHERE id=$1", [f.supersedes_fact_id])).rows[0];
        const stillReplaced = (await c.query(
          `SELECT 1 FROM continuity_facts h WHERE h.supersedes_fact_id=$1 AND h.id <> $2
             AND (SELECT d.decision FROM continuity_fact_decisions d WHERE d.fact_id=h.id ORDER BY d.seq DESC LIMIT 1)='APPROVED'`, [p.id, id])).rowCount;
        // A predecessor that was itself rejected or withdrawn cannot come back, so there is nothing to guard.
        const predecessorApproved = p && (await c.query("SELECT decision FROM continuity_fact_decisions WHERE fact_id=$1 ORDER BY seq DESC LIMIT 1", [p.id])).rows[0]?.decision === "APPROVED";
        if (p && predecessorApproved && !stillReplaced) {
          const clash = (await c.query(
            `SELECT e.id FROM (SELECT g.* FROM continuity_facts g WHERE g.project_id=$1
                AND (SELECT d.decision FROM continuity_fact_decisions d WHERE d.fact_id=g.id ORDER BY d.seq DESC LIMIT 1)='APPROVED'
                AND NOT EXISTS (SELECT 1 FROM continuity_facts h WHERE h.supersedes_fact_id=g.id
                  AND (SELECT d.decision FROM continuity_fact_decisions d WHERE d.fact_id=h.id ORDER BY d.seq DESC LIMIT 1)='APPROVED')) e
             WHERE e.subject_kind=$2 AND lower(e.subject_ref)=lower($3) AND e.attribute=$4 AND e.story_time=$5 AND e.id NOT IN ($6, $7) AND lower(e.value) <> lower($8)`,
            [p.project_id, p.subject_kind, p.subject_ref, p.attribute, p.story_time, id, p.id, p.value])).rows;
          if (clash.length) throw new Problem(409, "FACT_CONFLICT", "Taking this away would bring back an older fact that contradicts another approved fact", "Reject or replace the other approved fact first.", { conflicts_with: clash.map((x) => x.id) });
        }
      }
      await c.query("INSERT INTO continuity_fact_decisions(tenant_id, fact_id, decision, reason, decided_by, role) VALUES ($1,$2,$3,$4,$5,$6)", [s.tenantId, id, b.decision, b.reason ?? null, s.principalId, role]);
      return { id, status: b.decision };
    });
    return reply.code(201).send(out);
  });

  app.get("/v1/projects/:id/continuity/facts", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      return (await c.query(
        `SELECT f.id, f.subject_kind, f.subject_ref, f.attribute, f.value, f.story_time, f.origin, f.supersedes_fact_id, f.created_by,
           COALESCE((SELECT d.decision FROM continuity_fact_decisions d WHERE d.fact_id=f.id ORDER BY d.seq DESC LIMIT 1),'PROPOSED') AS status
         FROM continuity_facts f WHERE f.project_id=$1 ORDER BY f.seq`, [id])).rows;
    });
  });

  // Film Memory 2.0: one structured read of everything the film knows at a story time, with each kind of knowledge kept apart.
  // Only the first group is authoritative. Suggestions, unverified claims, rejected and superseded facts are shown so nobody mistakes them for history.
  app.get("/v1/projects/:id/continuity/memory", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const q = req.query as { story_time?: string; subject_kind?: string; subject_ref?: string; attribute?: string };
    const at = q.story_time === undefined ? null : Number(q.story_time);
    if (at !== null && !Number.isInteger(at)) throw new Problem(422, "INVALID", "story_time must be a whole number");
    if (q.subject_kind !== undefined && !SUBJECTS.includes(q.subject_kind as never)) throw new Problem(422, "INVALID", "Unknown subject_kind");
    if (q.attribute !== undefined && !ATTRIBUTES.includes(q.attribute as never)) throw new Problem(422, "INVALID", "Unknown attribute");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      const t = at ?? (await c.query("SELECT COALESCE(max(story_time), 0)::int AS t FROM continuity_facts WHERE project_id=$1", [id])).rows[0].t as number;
      const match = (x: { subject_kind: string; subject_ref: string; attribute: string }) => (!q.subject_kind || x.subject_kind === q.subject_kind) && (!q.subject_ref || x.subject_ref.toLowerCase() === q.subject_ref.toLowerCase()) && (!q.attribute || x.attribute === q.attribute);
      const all = (await c.query(
        `SELECT f.id, f.subject_kind, f.subject_ref, f.attribute, f.value, f.story_time, f.origin, f.supersedes_fact_id,
           COALESCE((SELECT d.decision FROM continuity_fact_decisions d WHERE d.fact_id=f.id ORDER BY d.seq DESC LIMIT 1),'PROPOSED') AS status,
           EXISTS (SELECT 1 FROM continuity_facts h WHERE h.supersedes_fact_id=f.id AND (SELECT d.decision FROM continuity_fact_decisions d WHERE d.fact_id=h.id ORDER BY d.seq DESC LIMIT 1)='APPROVED') AS replaced
         FROM continuity_facts f WHERE f.project_id=$1 ORDER BY f.seq`, [id])).rows.filter(match);
      const authoritative = (await resolveAt(c, id, t)).filter(match);
      const scenes = (await c.query("SELECT id FROM scenes WHERE project_id=$1", [id])).rows as { id: string }[];
      const contradictions = []; for (const sc of scenes) for (const k of await openConflicts(c, sc.id)) contradictions.push({ scene_id: sc.id, ...k });
      return {
        story_time: t, authoritative,
        ai_suggestions: all.filter((x) => x.status === "PROPOSED" && x.origin === "ai_proposed"),
        unverified: all.filter((x) => x.status === "PROPOSED" && x.origin !== "ai_proposed"),
        rejected: all.filter((x) => x.status === "REJECTED" || x.status === "WITHDRAWN"),
        superseded: all.filter((x) => x.status === "APPROVED" && x.replaced),
        contradictions,
      };
    });
  });

  // The production pipeline's state, read from what the project holds. Nothing here is reported by a caller.
  app.get("/v1/projects/:id/production", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { project: id });
      if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      return productionStatus(c, id);
    });
  });

  // ---- What a scene sees ----
  app.get("/v1/scenes/:id/continuity", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { scene: id });
      const sc = (await c.query("SELECT project_id FROM scenes WHERE id=$1", [id])).rows[0];
      if (!sc) throw new Problem(404, "NOT_FOUND", "Scene not found");
      const t = await sceneTiming(c, id);
      if (!t) return { scene_id: id, story_time: null, state: [], conflicts: [], note: "This scene has no place in story time yet." };
      return { scene_id: id, story_time: t.story_time, state: await resolveAt(c, sc.project_id, t.story_time), conflicts: await openConflicts(c, id) };
    });
  });

  // ---- Requested looks: checked against chronology, never written into it ----
  app.post("/v1/scenes/:id/continuity/requests", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const b = (req.body ?? {}) as Subject; checkSubject(b);
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { scene: id });
      const sc = (await c.query("SELECT project_id FROM scenes WHERE id=$1", [id])).rows[0];
      if (!sc) throw new Problem(404, "NOT_FOUND", "Scene not found");
      await requireSubject(c, sc.project_id, b);
      const r = await c.query("INSERT INTO continuity_requests(tenant_id, scene_id, subject_kind, subject_ref, attribute, value, origin, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
        [s.tenantId, id, b.subject_kind, b.subject_ref, b.attribute, b.value, b.origin, s.principalId]);
      const conflicts = (await openConflicts(c, id)).filter((x) => x.request_id === r.rows[0].id);
      return { id: r.rows[0].id as string, conflicts };
    });
    return reply.code(201).send(out);
  });
  app.post("/v1/continuity/requests/:id/withdraw", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const reason = (req.body as { reason?: string } | undefined)?.reason;
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { request: id });
      if (!(await c.query("SELECT 1 FROM continuity_requests WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Request not found");
      const r = await c.query("INSERT INTO continuity_request_withdrawals(tenant_id, request_id, reason, created_by) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING", [s.tenantId, id, reason ?? null, s.principalId]);
      if (!r.rowCount) throw new Problem(409, "STATE_CONFLICT", "Already withdrawn");
      return { id, status: "WITHDRAWN" };
    });
  });

  // ---- Frozen snapshots ----
  app.post("/v1/scenes/:id/continuity/snapshots", async (req, reply) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { scene: id });
      const sc = (await c.query("SELECT project_id FROM scenes WHERE id=$1", [id])).rows[0];
      if (!sc) throw new Problem(404, "NOT_FOUND", "Scene not found");
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`film:${sc.project_id}`]);
      const t = await sceneTiming(c, id);
      if (!t) throw new Problem(409, "SCENE_UNTIMED", "Place the scene in story time first");
      const conflicts = await openConflicts(c, id);
      if (conflicts.length) throw new Problem(409, "CONTINUITY_CONFLICT", "A requested look disagrees with approved chronology", "Withdraw the request or change chronology through an approved, explained replacement.", { conflicts });
      const state = await resolveAt(c, sc.project_id, t.story_time);
      const hash = snapshotHash(t.story_time, state);
      const r = await c.query("INSERT INTO continuity_snapshots(tenant_id, project_id, scene_id, story_time, state, fact_ids, hash, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
        [s.tenantId, sc.project_id, id, t.story_time, JSON.stringify(state), state.map((x) => x.fact_id), hash, s.principalId]);
      return { id: r.rows[0].id as string, story_time: t.story_time, hash, state };
    });
    return reply.code(201).send(out);
  });
  app.get("/v1/continuity/snapshots/:id", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { snapshot: id });
      const sn = (await c.query("SELECT id, project_id, scene_id, story_time, state, hash, created_at FROM continuity_snapshots WHERE id=$1", [id])).rows[0];
      if (!sn) throw new Problem(404, "NOT_FOUND", "Snapshot not found");
      return { ...sn, ...(await snapshotStatus(c, sn)) };
    });
  });
  app.get("/v1/scenes/:id/continuity/snapshots", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, [...ALL], { scene: id });
      const rows = (await c.query("SELECT id, project_id, scene_id, story_time, state, hash, created_at FROM continuity_snapshots WHERE scene_id=$1 ORDER BY created_at, id", [id])).rows;
      const out = [];
      for (const r of rows) out.push({ ...r, ...(await snapshotStatus(c, r)) });
      return out;
    });
  });
}
