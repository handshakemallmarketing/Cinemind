import type { FastifyInstance } from "fastify";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { authorize, requireSession, type Ctx } from "./projects";

const uuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

// The people in a company, for its owners. Service identities (machines) have their own screens and are not listed here.
export function registerMembers(app: FastifyInstance, ctx: Ctx) {
  app.get("/v1/members", async (req) => {
    const s = requireSession(req, ctx);
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      const m = (await c.query("SELECT principal_id, role, project_scope, status, created_at FROM members WHERE NOT is_service ORDER BY created_at, principal_id")).rows as
        { principal_id: string; role: string; project_scope: string; status: string; created_at: Date }[];
      // An email is looked up only for people who are members of this company, so an owner never learns who else exists.
      const who = (await ctx.pool.query("SELECT principal_id, email, email_verified FROM person_identities WHERE principal_id = ANY($1::uuid[])", [m.map((x) => x.principal_id)])).rows as
        { principal_id: string; email: string | null; email_verified: boolean }[];
      return { members: m.map((x) => ({ ...x, email: who.find((w) => w.principal_id === x.principal_id)?.email ?? null, is_you: x.principal_id === s.principalId })) };
    });
  });

  // Takes a person out of the company. They lose it on their next request. What they made stays; so does the record of who made it.
  app.post("/v1/members/:principalId/remove", async (req) => {
    const s = requireSession(req, ctx); const { principalId } = req.params as { principalId: string };
    if (!uuid(principalId)) throw new Problem(404, "NOT_FOUND", "Member not found");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      // Two owners removing each other at the same moment must not leave the company with no owner, so removals queue up here.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`members:${s.tenantId}`]);
      const m = (await c.query("SELECT role, status, is_service FROM members WHERE principal_id=$1", [principalId])).rows[0];
      if (!m || m.is_service || m.status !== "active") throw new Problem(404, "NOT_FOUND", "Member not found");
      if (principalId.toLowerCase() === s.principalId.toLowerCase()) throw new Problem(409, "STATE_CONFLICT", "You cannot remove yourself", "Ask another owner to do it.");
      if (m.role === "owner" && (await c.query("SELECT count(*)::int AS n FROM members WHERE role='owner' AND status='active' AND NOT is_service")).rows[0].n <= 1)
        throw new Problem(409, "STATE_CONFLICT", "A company must keep at least one owner", "Make someone else an owner first.");
      await c.query("UPDATE members SET status='removed' WHERE principal_id=$1", [principalId]);
      await c.query("UPDATE project_assignments SET revoked_at=clock_timestamp(), revoked_by=$2 WHERE principal_id=$1 AND revoked_at IS NULL", [principalId, s.principalId]);
      return { principal_id: principalId, status: "removed" };
    });
  });

  // Changes a person's role. Owners and directors are people who must use a second sign-in step, so someone promoted into either is asked
  // for one at their next request. An owner always reaches every film, so promoting someone to owner also ends any "only these films" list.
  app.post("/v1/members/:principalId/role", async (req) => {
    const s = requireSession(req, ctx); const { principalId } = req.params as { principalId: string };
    const role = ((req.body ?? {}) as { role?: unknown }).role;
    if (!uuid(principalId)) throw new Problem(404, "NOT_FOUND", "Member not found");
    if (role !== "owner" && role !== "director" && role !== "editor") throw new Problem(422, "INVALID", "role must be owner, director or editor");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      // The same queue as removals: the last-owner rule must hold however removals and role changes interleave.
      await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`members:${s.tenantId}`]);
      // Being an owner was checked before waiting in the queue; someone ahead of this request may have changed that.
      const me = (await c.query("SELECT role, status FROM members WHERE principal_id=$1", [s.principalId])).rows[0];
      if (!me || me.status !== "active" || me.role !== "owner") throw new Problem(403, "FORBIDDEN", "Only owners can change roles");
      const m = (await c.query("SELECT role, status, is_service FROM members WHERE principal_id=$1", [principalId])).rows[0];
      if (!m || m.is_service || m.status !== "active") throw new Problem(404, "NOT_FOUND", "Member not found");
      if (principalId.toLowerCase() === s.principalId.toLowerCase()) throw new Problem(409, "STATE_CONFLICT", "You cannot change your own role", "Ask another owner to do it.");
      if (m.role === role) return { principal_id: principalId, role, changed: false };
      if (m.role === "owner" && (await c.query("SELECT count(*)::int AS n FROM members WHERE role='owner' AND status='active' AND NOT is_service")).rows[0].n <= 1)
        throw new Problem(409, "STATE_CONFLICT", "A company must keep at least one owner", "Make someone else an owner first.");
      if (role === "owner") {
        await c.query("UPDATE members SET role='owner', project_scope='all' WHERE principal_id=$1", [principalId]);
        await c.query("UPDATE project_assignments SET revoked_at=clock_timestamp(), revoked_by=$2 WHERE principal_id=$1 AND revoked_at IS NULL", [principalId, s.principalId]);
      } else await c.query("UPDATE members SET role=$2 WHERE principal_id=$1", [principalId, role]);
      return { principal_id: principalId, role, changed: true };
    });
  });
}
