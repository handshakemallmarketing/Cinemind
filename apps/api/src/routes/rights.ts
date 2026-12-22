import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { decisionTime, insertRights, type RightsInput, type Subject } from "../rights";
import { affectedByRecord, lapsedIdentityVersions, staleForRights, withDownstream } from "../rights-stale";
import { latestRelyingOn, unclearedApprovalRights, unclearedFor } from "../rights";
import { authorize, requireSession, type Ctx } from "./projects";

export function registerRights(app: FastifyInstance, ctx: Ctx) {
  app.post("/v1/rights", async (req, reply) => {
    const s = requireSession(req, ctx);
    const b = (req.body ?? {}) as RightsInput & { subject?: { kind?: string; id?: string } };
    if (!b.subject || !["asset_version", "actor"].includes(b.subject.kind ?? "") || !b.subject.id) throw new Problem(422, "INVALID", "Name exactly one subject: an asset_version or an actor");
    const out = await withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director"]);
      // A lapsed approval must end before new rights arrive, or the grant would bring it back to life.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`deps:${s.tenantId}`]);
      const subj = b.subject as Subject;
      const now = await decisionTime(c);
      const lapsedHolders: string[] = [];
      for (const id of await latestRelyingOn(c, subj)) {
        // A shot may have been approved even if its DNA was not itself approved.
        // Preserve that lapse for ALL downstream approvals before adding a grant.
        if ((await unclearedFor(c, id, now)).some((u) => u.reason === "no_valid_rights" && u.subject.kind === subj.kind && u.subject.id === subj.id)) lapsedHolders.push(id);
      }
      if (lapsedHolders.length) await staleForRights(c, { tenantId: s.tenantId, principalId: s.principalId, versionIds: lapsedHolders, reason: "rights expired" });
      return { id: await insertRights(c, s.tenantId, s.principalId, subj, b, now) };
    });
    return reply.code(201).send(out);
  });

  app.get("/v1/asset-versions/:id/rights", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director", "editor"]);
      const r = await c.query(
        `SELECT r.id, r.source, r.purposes, r.regions, r.term_start, r.term_end, r.consent_ref,
           EXISTS (SELECT 1 FROM rights_events e WHERE e.rights_id = r.id) AS revoked,
           (r.term_start <= now() AND (r.term_end IS NULL OR r.term_end > now())
             AND NOT EXISTS (SELECT 1 FROM rights_events e WHERE e.rights_id = r.id)) AS valid
         FROM rights_records r WHERE r.asset_version_id = $1 ORDER BY r.created_at`, [id]);
      return r.rows;
    });
  });

  app.post("/v1/rights/:id/revoke", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    const reason = ((req.body ?? {}) as { reason?: string }).reason;
    if (!reason || !reason.trim()) throw new Problem(422, "INVALID", "A reason is required");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director"]);
      if (!(await c.query("SELECT 1 FROM rights_records WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Rights record not found");
      // The same tenant lock as saves, approvals and sweeps, so only one of them ends an approval.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`deps:${s.tenantId}`]);
      if ((await c.query("SELECT 1 FROM rights_events WHERE rights_id=$1", [id])).rowCount) throw new Problem(409, "STATE_CONFLICT", "These rights are already revoked");
      const now = await decisionTime(c);
      await c.query("INSERT INTO rights_events(tenant_id, rights_id, kind, reason, created_by, created_at) VALUES ($1,$2,'REVOKED',$3,$4,$5)", [s.tenantId, id, reason, s.principalId, now]);
      const staled = await staleForRights(c, { tenantId: s.tenantId, principalId: s.principalId, versionIds: await affectedByRecord(c, id, now), reason: "rights revoked" });
      return { revoked: true, staled };
    });
  });

  app.get("/v1/rights/:id/impact", async (req) => {
    const s = requireSession(req, ctx);
    const { id } = req.params as { id: string };
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director", "editor"]);
      if (!(await c.query("SELECT 1 FROM rights_records WHERE id=$1", [id])).rowCount) throw new Problem(404, "NOT_FOUND", "Rights record not found");
      return { versions: await withDownstream(c, await affectedByRecord(c, id, new Date())) };
    });
  });

  app.post("/v1/rights/sweep", async (req) => {
    const s = requireSession(req, ctx);
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner", "director"]);
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`deps:${s.tenantId}`]);
      const now = await decisionTime(c);
      const lapsed = await lapsedIdentityVersions(c, now);
      let staled = await staleForRights(c, { tenantId: s.tenantId, principalId: s.principalId, versionIds: lapsed, reason: "rights expired" });
      // A scheduled renewal may already have started after an earlier gap.
      // Persist the loss for each still-open approval with interrupted coverage;
      // a newer, independently reviewed approval must not be staled with it.
      const open = await c.query(`SELECT id,subject_version_id FROM approvals a WHERE decision='APPROVED'
        AND (expires_at IS NULL OR expires_at>$1) AND NOT EXISTS (SELECT 1 FROM approval_events e WHERE e.approval_id=a.id)`,[now]);
      for (const a of open.rows) {
        if ((await unclearedApprovalRights(c,a.subject_version_id,now,a.id)).length===0) continue;
        const event=await c.query(`INSERT INTO approval_events(tenant_id,approval_id,kind,reason,created_by)
          VALUES($1,$2,'STALE','rights coverage interrupted',$3)`,[s.tenantId,a.id,s.principalId]);
        staled+=event.rowCount??0;
      }
      return { staled };
    });
  });
}
