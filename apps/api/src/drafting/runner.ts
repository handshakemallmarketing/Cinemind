import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { micros, reserve, settle } from "../gateway/budget";
import { latestElements, writeRevision } from "../screenplay";
import type { DraftScenario, TextProvider } from "./provider";
import { buildDraftRequest, checkDraftOutput, requestHash } from "./request";

class StoppedEarly extends Error {}
export const MAX_ATTEMPTS = 3;
// The only reasons a draft can give. They are fixed sentences: a writer's reply or the script's own words never reach an error.
export const REASON = {
  writer: "The writer did not answer, so no screenplay was saved and nothing was charged.",
  output: "The writer's answer was not a usable screenplay, so nothing was saved and nothing was charged.",
  changed: "The screenplay changed while drafting, so nothing was saved and nothing was charged.",
  save: "The draft could not be saved, so nothing was saved and nothing was charged.",
  stale: "The draft did not finish, for example because the server restarted, so it was stopped. Nothing was saved and nothing was charged.",
} as const;

// A draft is answered inside one request, so one still open after this long was cut off. Its reserved spend is given back here
// rather than held for ever. A real writer that is allowed to take longer must raise this first.
export const STALE_AFTER_MINUTES = 15;

// Stops drafts that were cut off and gives back what they had reserved. Safe to repeat. Runs in the caller's transaction, so it
// is called wherever the spend figure matters: before a draft reserves, and before the ceiling is shown.
export async function sweepStaleDrafts(c: PoolClient): Promise<number> {
  const r = await c.query(
    "UPDATE screenplay_drafts SET status='failed', last_error=$2, finished_at=now() WHERE status IN ('queued','running') AND created_at < now() - make_interval(mins => $1) RETURNING id",
    [STALE_AFTER_MINUTES, REASON.stale]);
  for (const row of r.rows) await settle(c, row.id as string, 0, "draft");
  return r.rowCount ?? 0;
}

export async function latestScript(c: PoolClient, projectId: string, versionId?: string) {
  const r = await c.query(
    `SELECT sv.id, sv.body, sv.revision FROM script_versions sv JOIN scripts s ON s.tenant_id=sv.tenant_id AND s.id=sv.script_id
     WHERE s.project_id=$1 AND ($2::uuid IS NULL OR sv.id=$2) ORDER BY sv.revision DESC LIMIT 1`, [projectId, versionId ?? null]);
  return (r.rows[0] as { id: string; body: string; revision: number } | undefined) ?? null;
}
export const hasScenes = async (c: PoolClient, projectId: string) => (await latestElements(c, projectId)).some((e) => e.kind === "scene" && !e.removed);
export const currentRevision = async (c: PoolClient, projectId: string) =>
  (await c.query("SELECT COALESCE(max(revision_no),0)::int n FROM screenplay_revisions WHERE project_id=$1", [projectId])).rows[0].n as number;

export type StartOpts = { key: string; scriptVersionId?: string; scenario?: DraftScenario };

// One transaction: check, price, reserve and record. If anything refuses, nothing at all is written.
export async function startDraft(c: PoolClient, tenantId: string, principal: string, projectId: string, o: StartOpts, writer: TextProvider): Promise<{ id: string; status: string; replay: boolean }> {
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`draft-start:${tenantId}:${o.key}`]);
  await sweepStaleDrafts(c);
  const script = await latestScript(c, projectId, o.scriptVersionId);
  if (!script) throw new Problem(422, "SCRIPT_EMPTY", "This film has no script text to draft from", "Save a script first, then ask for a draft.");
  const req = buildDraftRequest(script.body);
  const hash = requestHash(req);
  const prior = (await c.query("SELECT id, status, request_hash, project_id, script_version_id FROM screenplay_drafts WHERE idempotency_key=$1", [o.key])).rows[0];
  if (prior) {
    if (prior.request_hash !== hash || prior.project_id !== projectId || prior.script_version_id !== script.id) throw new Problem(409, "IDEMPOTENCY_CONFLICT", "That Idempotency-Key was used for a different request");
    return { id: prior.id, status: prior.status, replay: true };
  }
  if (await hasScenes(c, projectId)) throw new Problem(409, "SCREENPLAY_HAS_SCENES", "This film already has a screenplay", "Drafting only starts a film with no scenes. Remove the scenes you do not want, or edit them by hand.");
  const id = randomUUID();
  const quote = writer.quote(req);
  await c.query(
    `INSERT INTO screenplay_drafts(id,tenant_id,project_id,script_version_id,base_revision,provider,scenario,idempotency_key,dispatch_key,request_hash,instruction_version,created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
    [id, tenantId, projectId, script.id, await currentRevision(c, projectId), writer.id, o.scenario ?? "succeed", o.key, `${tenantId}:${id}`, hash, req.instruction_version, principal]);
  await reserve(c, id, quote, "draft"); // refuses with a plain sentence when there is no quote or no room
  await c.query("UPDATE screenplay_drafts SET quote_micros=$2 WHERE id=$1", [id, quote]);
  return { id, status: "queued", replay: false };
}

async function failDraft(pool: Pool, tenantId: string, id: string, reason: keyof typeof REASON) {
  await withTenant(pool, tenantId, async (c) => {
    const r = await c.query("UPDATE screenplay_drafts SET status='failed', last_error=$2, finished_at=now() WHERE id=$1 AND status IN ('queued','running') RETURNING id", [id, REASON[reason]]);
    if (r.rowCount) await settle(c, id, 0, "draft");
  });
}

// Runs a queued draft to its end. The writer is asked outside any transaction; saving, charging and
// marking done happen together, so a draft is either fully there and paid for, or not there and free.
export async function runDraft(pool: Pool, tenantId: string, draftId: string, writer: TextProvider): Promise<void> {
  const d = await withTenant(pool, tenantId, async (c) => {
    const took = await c.query("UPDATE screenplay_drafts SET status='running' WHERE id=$1 AND status='queued' RETURNING id", [draftId]);
    if (!took.rowCount) return null;
    return (await c.query(
      "SELECT d.*, sv.body, sv.revision AS script_revision FROM screenplay_drafts d JOIN script_versions sv ON sv.tenant_id=d.tenant_id AND sv.id=d.script_version_id WHERE d.id=$1", [draftId])).rows[0];
  });
  if (!d) return;
  try {
    const req = buildDraftRequest(d.body);
    let raw: unknown, answered = false;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && !answered; attempt++) {
      await withTenant(pool, tenantId, (c) => c.query("UPDATE screenplay_drafts SET attempts=$2 WHERE id=$1", [draftId, attempt]));
      try { raw = await writer.write(d.dispatch_key, req, d.scenario as DraftScenario, attempt); answered = true; } catch { /* try again; the writer remembers a dispatch key, so a retry never pays twice */ }
    }
    if (!answered) return await failDraft(pool, tenantId, draftId, "writer");
    const checked = checkDraftOutput(raw, d.base_revision);
    if (!checked.ok) return await failDraft(pool, tenantId, draftId, "output");
    try {
      await withTenant(pool, tenantId, async (c) => {
        // If the draft was stopped as cut off while the writer was still working, its answer arrives too late: nothing is saved.
        const now = (await c.query("SELECT status FROM screenplay_drafts WHERE id=$1 FOR UPDATE", [draftId])).rows[0]?.status;
        if (now !== "running") throw new StoppedEarly();
        const rev = await writeRevision(c, tenantId, d.created_by, d.project_id, checked.doc, {
          source: "ai_draft",
          meta: { draft_id: draftId, provider: writer.id, simulated: true, instruction_version: d.instruction_version, script_version_id: d.script_version_id, script_revision: d.script_revision },
        });
        await settle(c, draftId, micros(d.quote_micros, "The quote"), "draft");
        await c.query("UPDATE screenplay_drafts SET status='succeeded', result_revision_id=$2, finished_at=now() WHERE id=$1", [draftId, rev.revision_id]);
      });
    } catch (e) {
      if (e instanceof StoppedEarly) return;
      if (e instanceof Problem && e.code === "REVISION_CONFLICT") return await failDraft(pool, tenantId, draftId, "changed");
      await failDraft(pool, tenantId, draftId, "save");
      if (!(e instanceof Problem)) throw e;
    }
  } finally { writer.forget(d.dispatch_key); }
}

export async function cancelDraft(c: PoolClient, draftId: string) {
  const r = await c.query("UPDATE screenplay_drafts SET status='cancelled', finished_at=now() WHERE id=$1 AND status='queued' RETURNING id", [draftId]);
  if (!r.rowCount) throw new Problem(409, "DRAFT_NOT_CANCELLABLE", "This draft has already started or finished", "Only a draft that has not started can be cancelled.");
  await settle(c, draftId, 0, "draft");
}
