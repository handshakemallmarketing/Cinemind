import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { micros, reserve, settle } from "../gateway/budget";
import { latestElements } from "../screenplay";
import { insertShot } from "../routes/shots";
import { NotSent, type ShotWriter, type SuggestScenario } from "./provider";
import { buildSuggestRequest, checkSuggestOutput, suggestRequestHash, type SceneText } from "./request";

class StoppedEarly extends Error {}
export const MAX_ATTEMPTS = 3;
// The only reasons a suggestion can give. They are fixed sentences: a writer's reply or a scene's own words never reach an error.
export const REASON = {
  gateClosed: "Sending to a live writer was switched off before this job ran, so nothing was sent and nothing was charged.",
  notSent: "The writer could not be reached, so nothing was sent and nothing was charged.",
  unknown: "We sent the scenes, but the writer's answer was lost, so we cannot tell whether it did the work. To be safe the estimate was counted as spent. No shots were saved.",
  output: "The writer's answer was not a usable list of shots, so nothing was saved. The estimate was counted as spent because the writer had answered.",
  changedEarly: "The film changed before the writer was asked, so nothing was sent and nothing was charged.",
  changed: "The film changed while the writer worked, so nothing was saved. The estimate was counted as spent because the writer had answered.",
  save: "The shots could not be saved, so nothing was saved. The estimate was counted as spent because the writer had answered.",
  stale: "The suggestion did not finish, for example because the server restarted, so it was stopped. Nothing was sent, saved or charged.",
  staleSent: "The suggestion did not finish, for example because the server restarted, and the scenes may already have been sent. It was stopped and nothing was saved. To be safe the estimate was counted as spent.",
} as const;

// A suggestion is answered inside one request, so one still open after this long was cut off. Its reserved spend is given back
// here rather than held for ever. A real writer that is allowed to take longer must raise this first.
export const STALE_AFTER_MINUTES = 15;

// Stops suggestions that were cut off and gives back what they had reserved. Safe to repeat. Runs in the caller's transaction.
export async function sweepStaleSuggestions(c: PoolClient): Promise<number> {
  // A job that was marked as sent may have been paid for, so its estimate is counted; one never marked is free.
  const r = await c.query(
    `UPDATE shot_suggestions SET status='failed', last_error=CASE WHEN dispatched_at IS NULL THEN $2 ELSE $3 END, outcome_unknown=(dispatched_at IS NOT NULL), finished_at=now()
     WHERE status IN ('queued','running') AND created_at < now() - make_interval(mins => $1)
     RETURNING id, (dispatched_at IS NOT NULL) AS sent, quote_micros`,
    [STALE_AFTER_MINUTES, REASON.stale, REASON.staleSent]);
  for (const row of r.rows) await settle(c, row.id as string, row.sent ? micros(row.quote_micros, "The quote") : 0, "suggest");
  return r.rowCount ?? 0;
}

// The text of the film's scenes in screenplay order. Left to itself it is every scene that has no shot yet, and only those are ever
// sent or touched; a run reads again the exact scenes that were quoted, whether or not someone has since added a shot to one.
export async function scenesWithoutShots(c: PoolClient, projectId: string, only?: Set<string>): Promise<SceneText[]> {
  const live = (await latestElements(c, projectId)).filter((e) => !e.removed);
  const scenes = live.filter((e) => e.kind === "scene" && e.scene_id).sort((a, b) => a.position - b.position);
  if (scenes.length === 0) return [];
  const content = new Map((await c.query("SELECT id, content FROM sp_element_versions WHERE id = ANY($1::uuid[])", [live.map((e) => e.version_id)])).rows.map((r) => [r.id as string, (r.content ?? {}) as Record<string, unknown>]));
  const say = (e: { version_id: string }, key: string) => (typeof content.get(e.version_id)?.[key] === "string" ? (content.get(e.version_id)![key] as string).trim() : "");
  const withShots = new Set((await c.query("SELECT DISTINCT scene_id FROM shots WHERE scene_id = ANY($1::uuid[])", [scenes.map((s) => s.scene_id)])).rows.map((r) => r.scene_id as string));
  return scenes.filter((sc) => (only ? only.has(sc.scene_id!) : !withShots.has(sc.scene_id!))).map((sc) => ({
    scene_id: sc.scene_id!,
    heading: say(sc, "heading").slice(0, 300),
    beats: live.filter((e) => e.kind === "beat" && e.parent_element_id === sc.element_id).sort((a, b) => a.position - b.position)
      .map((b) => ({ action: (say(b, "action") || say(b, "purpose")).slice(0, 500) })),
  }));
}

export type StartOpts = { key: string; scenario?: SuggestScenario };

// One transaction: check, price, reserve and record. If anything refuses, nothing at all is written.
export async function startSuggestion(c: PoolClient, tenantId: string, principal: string, projectId: string, o: StartOpts, writer: ShotWriter): Promise<{ id: string; status: string; replay: boolean }> {
  await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`suggest-start:${tenantId}:${o.key}`]);
  await sweepStaleSuggestions(c);
  const prior = (await c.query("SELECT id, status, project_id FROM shot_suggestions WHERE idempotency_key=$1", [o.key])).rows[0];
  if (prior) {
    if (prior.project_id !== projectId) throw new Problem(409, "IDEMPOTENCY_CONFLICT", "That Idempotency-Key was used for a different film", "Use a new key for a new request.");
    return { id: prior.id, status: prior.status, replay: true };
  }
  const scenes = await scenesWithoutShots(c, projectId);
  if (scenes.length === 0) throw new Problem(409, "NOTHING_TO_SUGGEST", "There are no scenes without shots to suggest for", "Every scene already has shots, or the film has no screenplay yet.");
  const req = buildSuggestRequest(scenes);
  const id = randomUUID();
  const quote = writer.quote(req);
  await c.query(
    `INSERT INTO shot_suggestions(id,tenant_id,project_id,provider,scenario,scene_ids,idempotency_key,dispatch_key,request_hash,instruction_version,created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [id, tenantId, projectId, writer.id, o.scenario ?? "succeed", scenes.map((s) => s.scene_id), o.key, `${tenantId}:${id}`, suggestRequestHash(req), req.instruction_version, principal]);
  await reserve(c, id, quote, "suggest"); // refuses with a plain sentence when there is no quote or no room
  await c.query("UPDATE shot_suggestions SET quote_micros=$2 WHERE id=$1", [id, quote]);
  return { id, status: "queued", replay: false };
}

// `counted` settles at the quote (the writer was asked, so the work may have been billed); otherwise nothing is charged.
async function failSuggestion(pool: Pool, tenantId: string, id: string, reason: keyof typeof REASON, o: { counted?: boolean; unknown?: boolean } = {}) {
  await withTenant(pool, tenantId, async (c) => {
    const r = await c.query("UPDATE shot_suggestions SET status='failed', last_error=$2, outcome_unknown=$3, finished_at=now() WHERE id=$1 AND status IN ('queued','running') RETURNING quote_micros", [id, REASON[reason], o.unknown === true]);
    if (r.rowCount) await settle(c, id, o.counted ? micros(r.rows[0].quote_micros, "The quote") : 0, "suggest");
  });
}

// Runs a queued suggestion to its end. The writer is asked outside any transaction; saving, charging and marking done happen
// together, so a suggestion is either fully there and paid for, or not there and free.
export type Gate = (c: PoolClient) => Promise<"open" | "no_key" | "company_off" | "film_not_marked">;
export async function runSuggestion(pool: Pool, tenantId: string, id: string, writer: ShotWriter, gate?: Gate): Promise<void> {
  const d = await withTenant(pool, tenantId, async (c) => {
    const took = await c.query("UPDATE shot_suggestions SET status='running' WHERE id=$1 AND status='queued' RETURNING id", [id]);
    if (!took.rowCount) return null;
    const row = (await c.query("SELECT * FROM shot_suggestions WHERE id=$1", [id])).rows[0];
    if (row.provider === "live_writer" && (!gate || (await gate(c)) !== "open")) return { closed: true as const };
    const asked = new Set(row.scene_ids as string[]);
    // The scenes are read again by their saved ids, so the writer is asked about exactly the scenes that were quoted.
    const scenes = await scenesWithoutShots(c, row.project_id, asked);
    return { row, scenes };
  });
  if (!d) return;
  if ("closed" in d) return await failSuggestion(pool, tenantId, id, "gateClosed");
  const { row } = d;
  try {
    const askedIds = row.scene_ids as string[];
    if (d.scenes.length !== askedIds.length) return await failSuggestion(pool, tenantId, id, "changedEarly");
    const req = buildSuggestRequest(d.scenes);
    let raw: unknown, answered = false, maybeSent = false;
    // Sent once. The mark is saved before the request leaves, so a restart can tell "never sent" from "possibly sent". Only a refusal
    // that certainly never left (NotSent) is tried again; after anything else the request may have been paid for, so it is never repeated.
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && !answered && !maybeSent; attempt++) {
      await withTenant(pool, tenantId, (c) => c.query("UPDATE shot_suggestions SET attempts=$2, dispatched_at=now() WHERE id=$1 AND status='running'", [id, attempt]));
      try { raw = await writer.write(row.dispatch_key, req, row.scenario as SuggestScenario, attempt); answered = true; }
      catch (e) {
        if (!(e instanceof NotSent)) { maybeSent = true; break; }
        await withTenant(pool, tenantId, (c) => c.query("UPDATE shot_suggestions SET dispatched_at=NULL WHERE id=$1 AND status='running'", [id]));
      }
    }
    if (maybeSent) return await failSuggestion(pool, tenantId, id, "unknown", { counted: true, unknown: true });
    if (!answered) return await failSuggestion(pool, tenantId, id, "notSent");
    const checked = checkSuggestOutput(raw, d.scenes.map((s) => s.scene_id));
    if (!checked.ok) return await failSuggestion(pool, tenantId, id, "output", { counted: true });
    try {
      await withTenant(pool, tenantId, async (c) => {
        // If it was stopped as cut off while the writer was still working, its answer arrives too late: nothing is saved.
        const now = (await c.query("SELECT status FROM shot_suggestions WHERE id=$1 FOR UPDATE", [id])).rows[0]?.status;
        if (now !== "running") throw new StoppedEarly();
        // Wait for anyone adding a shot to these scenes right now (the same per-scene lock a new shot takes, in a fixed order so two
        // runs cannot wait on each other), and for starter shots on this film, so the check below is still true when the shots are saved.
        await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`starter-shots:${row.project_id}`]);
        for (const sid of [...new Set(checked.shots.map((x) => x.scene_id))].sort()) await c.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`scene:${sid}`]);
        // A scene that gained a shot while the writer worked is left alone: suggestions never add to a scene a person has started.
        const taken = new Set((await c.query("SELECT DISTINCT scene_id FROM shots WHERE scene_id = ANY($1::uuid[])", [askedIds])).rows.map((r) => r.scene_id as string));
        const keep = checked.shots.filter((s) => !taken.has(s.scene_id));
        if (keep.length === 0) throw new StoppedEarly("changed");
        for (const s of keep) {
          const made = await insertShot(c, tenantId, row.created_by, s.scene_id, s.frames, s.note);
          await c.query("INSERT INTO suggested_shots(tenant_id, suggestion_id, shot_id) VALUES ($1,$2,$3)", [tenantId, id, made.shot_id]);
        }
        await settle(c, id, micros(row.quote_micros, "The quote"), "suggest");
        await c.query("UPDATE shot_suggestions SET status='succeeded', finished_at=now() WHERE id=$1", [id]);
      });
    } catch (e) {
      if (e instanceof StoppedEarly) { if (e.message === "changed") await failSuggestion(pool, tenantId, id, "changed", { counted: true }); return; }
      await failSuggestion(pool, tenantId, id, "save", { counted: true });
      if (!(e instanceof Problem)) throw e;
    }
  } finally { writer.forget(row.dispatch_key); }
}

export async function cancelSuggestion(c: PoolClient, id: string) {
  const r = await c.query("UPDATE shot_suggestions SET status='cancelled', finished_at=now() WHERE id=$1 AND status='queued' RETURNING id", [id]);
  if (!r.rowCount) throw new Problem(409, "SUGGESTION_NOT_CANCELLABLE", "This suggestion has already started or finished", "Only a suggestion that has not started can be cancelled.");
  await settle(c, id, 0, "suggest");
}
