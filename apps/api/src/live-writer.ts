import type { FastifyInstance } from "fastify";
import type { PoolClient } from "pg";
import { withTenant } from "../../../packages/db/src/withTenant";
import { Problem } from "./problem";
import { NotSent, SimulatedWriter } from "./drafting/provider";
import { SimulatedShotWriter } from "./suggesting/provider";
import { authorize, authorizeProject, requireSession, type Ctx } from "./routes/projects";

// Everything that must be true before any text may go to a live writer. Checked when a job starts and again when it runs.
export type GateState = "no_key" | "company_off" | "film_not_marked" | "open";
export const GATE_SENTENCE: Record<Exclude<GateState, "open">, string> = {
  no_key: "This server has no live writer key, so nothing can be sent to a live writer.",
  company_off: "The live writer is switched off for this company. An owner can switch it on.",
  film_not_marked: "This film has not been marked as allowed to go to a live writer. An owner can mark it.",
};

export async function liveGate(c: PoolClient, hasKey: boolean, projectId: string): Promise<GateState> {
  if (!hasKey) return "no_key";
  if ((await c.query("SELECT live_writer FROM tenant_features")).rows[0]?.live_writer !== true) return "company_off";
  if ((await c.query("SELECT live_writer_ok FROM projects WHERE id=$1", [projectId])).rows[0]?.live_writer_ok !== true) return "film_not_marked";
  return "open";
}

// Stands where a real writer will go. It has no address and never calls out: it refuses before anything is sent.
export class LiveDraftWriter extends SimulatedWriter {
  id = "live_writer" as const;
  async write(): Promise<unknown> { this.runs++; throw new NotSent("The live writer is not connected yet"); }
}
export class LiveShotWriter extends SimulatedShotWriter {
  id = "live_writer" as const;
  async write(): Promise<unknown> { this.runs++; throw new NotSent("The live writer is not connected yet"); }
}

// What a panel shows. Never the key, only whether there is one.
export async function liveInfo(c: PoolClient, ctx: Ctx, role: string, projectId: string) {
  return { state: await liveGate(c, !!ctx.writerKey, projectId), key_connected: !!ctx.writerKey, can_switch: role === "owner",
    company_on: (await c.query("SELECT live_writer FROM tenant_features")).rows[0]?.live_writer === true,
    film_marked: (await c.query("SELECT live_writer_ok FROM projects WHERE id=$1", [projectId])).rows[0]?.live_writer_ok === true };
}

export async function refuseIfClosed(c: PoolClient, ctx: Ctx, projectId: string) {
  const g = await liveGate(c, !!ctx.writerKey, projectId);
  if (g !== "open") throw new Problem(403, "LIVE_WRITER_CLOSED", GATE_SENTENCE[g], "Nothing was sent and nothing was charged.");
}

const isUuid = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

// Only an owner changes either switch.
export function registerLiveSwitches(app: FastifyInstance, ctx: Ctx) {
  app.post("/v1/features/live-writer", async (req) => {
    const s = requireSession(req, ctx);
    const on = (req.body as { on?: unknown } | undefined)?.on;
    if (typeof on !== "boolean") throw new Problem(422, "INVALID", "Say whether the live writer should be on or off");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorize(req, c, s, ["owner"]);
      await c.query(
        `INSERT INTO tenant_features(tenant_id, live_writer, set_by) VALUES (current_setting('app.tenant_id')::uuid, $1, $2)
         ON CONFLICT (tenant_id) DO UPDATE SET live_writer=excluded.live_writer, set_by=excluded.set_by, set_at=now()`, [on, s.principalId]);
      return { on };
    });
  });
  app.post("/v1/projects/:id/live-writer", async (req) => {
    const s = requireSession(req, ctx); const { id } = req.params as { id: string };
    if (!isUuid(id)) throw new Problem(404, "NOT_FOUND", "Project not found");
    const allowed = (req.body as { allowed?: unknown } | undefined)?.allowed;
    if (typeof allowed !== "boolean") throw new Problem(422, "INVALID", "Say whether this film may go to a live writer");
    return withTenant(ctx.pool, s.tenantId, async (c) => {
      await authorizeProject(req, c, s, ["owner"], { project: id });
      const r = await c.query("UPDATE projects SET live_writer_ok=$2 WHERE id=$1", [id, allowed]);
      if (!r.rowCount) throw new Problem(404, "NOT_FOUND", "Project not found");
      return { allowed };
    });
  });
}
