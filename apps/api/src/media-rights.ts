import type { PoolClient } from "pg";
import { Problem } from "./problem";
import { decisionTime, isCleared, INTERNAL, type Subject } from "./rights";

// One answer to "may this media be handed out or used again?", shared by every route that delivers or reuses media (CM-DEC-RIGHTS-001). It reuses isCleared, the same rule
// that approvals and requests use, so a clip is judged the same way everywhere, and it looks at a record only when rights were RECORDED for the subject: media whose rights were
// never recorded stays usable for private development exactly as before, and is never treated as commercially cleared by this check (it says nothing about commercial use).
// Several rights records for one subject are judged together by isCleared: revoking one leaves a subject cleared while another record still covers it.
// A file made from other media is followed back to what it was made from (an imported result to the request that made it, that request to its inputs, and so on), so a
// derived file cannot be fetched after the rights for its source were withdrawn merely because it has a different identifier.
const col = (s: Subject) => (s.kind === "actor" ? "actor_id" : "asset_version_id");
const MAX_SUBJECTS = 500;

export async function rightsLapsed(c: PoolClient, subjects: Subject[], now?: Date): Promise<Subject | null> {
  const at = now ?? (await decisionTime(c));
  const seen = new Set<string>(); const todo = [...subjects];
  while (todo.length && seen.size < MAX_SUBJECTS) {
    const s = todo.pop()!; const k = `${s.kind}:${s.id}`; if (seen.has(k)) continue; seen.add(k);
    const recorded = (await c.query(`SELECT 1 FROM rights_records WHERE ${col(s)}=$1 LIMIT 1`, [s.id])).rowCount;
    if (recorded && !(await isCleared(c, s, at, null, INTERNAL))) return s;
    if (s.kind === "asset_version") {
      const made = (await c.query("SELECT i.subject_kind, i.subject_id FROM media_imports m JOIN inference_inputs i ON i.request_id = m.request_id WHERE m.asset_version_id=$1", [s.id])).rows;
      for (const r of made) todo.push({ kind: r.subject_kind, id: r.subject_id });
    }
  }
  return null;
}

export async function inputsOfRequest(c: PoolClient, requestId: string): Promise<Subject[]> {
  return (await c.query("SELECT subject_kind, subject_id FROM inference_inputs WHERE request_id=$1", [requestId])).rows.map((r) => ({ kind: r.subject_kind, id: r.subject_id }) as Subject);
}

export const RIGHTS_LAPSED = () => new Problem(409, "RIGHTS_NOT_CLEARED", "Rights for this media are no longer cleared", "Add or renew the rights for the media this was made from, then try again.");

// Throws 409 RIGHTS_NOT_CLEARED when any of the subjects, or anything they were made from, had rights recorded that are no longer in force.
export async function requireRights(c: PoolClient, subjects: Subject[]): Promise<void> {
  if (await rightsLapsed(c, subjects)) throw RIGHTS_LAPSED();
}
