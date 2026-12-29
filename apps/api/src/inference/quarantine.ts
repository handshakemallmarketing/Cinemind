import type { Pool } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";

// CM-009A: lifting a worker's quarantine. The rules live in the database (migration 0056: release_worker_quarantine); this file only asks and translates the answer.
// Nothing here can lift a quarantine on its own authority: the database checks that the person is an active owner of this company, that the case they name is the
// current one, and that nothing the worker held is still unsettled.
export class QuarantineRefused extends Error { constructor(readonly code: string, readonly status: number, message: string) { super(message); } }
const MAP: Record<string, [number, string]> = {
  NOT_AN_OWNER: [403, "Only an owner of this workspace can do that."],
  ATTESTATION_REQUIRED: [422, "Confirm that the old machine was replaced or rebuilt; the release cannot go ahead without it."],
  REASON_REQUIRED: [422, "Say why, in at least ten characters; it is kept with the release."],
  NOT_QUARANTINED: [409, "That worker is not in quarantine."],
  STALE_CASE: [409, "The quarantine changed since you looked. Look again before releasing."],
  EXPOSURE_OPEN: [409, "Work this worker held is not settled yet."],
  ALREADY_ISSUED: [409, "A replacement credential was already issued for this release."],
  NOT_RELEASED: [409, "This worker was quarantined again after that release."],
  NO_SUCH_RELEASE: [404, "No such release."],
  GRANT_MISMATCH: [409, "The new credential does not match the release."],
  NOT_YOURS: [403, "Not allowed."],
};
export function asQuarantineRefusal(e: unknown): QuarantineRefused | null {
  const m = /(?:^|\b)(NOT_AN_OWNER|ATTESTATION_REQUIRED|REASON_REQUIRED|NOT_QUARANTINED|STALE_CASE|EXPOSURE_OPEN|ALREADY_ISSUED|NOT_RELEASED|NO_SUCH_RELEASE|GRANT_MISMATCH|NOT_YOURS)\b(?:: *(.*))?/.exec((e as Error)?.message ?? "");
  if (!m) return null;
  const [status, text] = MAP[m[1]!]!;
  return new QuarantineRefused(m[1]!, status, m[1] === "EXPOSURE_OPEN" && m[2] ? `${text} (${m[2]})` : text);
}

export type Quarantined = { worker: string; case: string; since: Date; unsettled: number };
export async function listQuarantined(pool: Pool, tenantId: string): Promise<Quarantined[]> {
  return withTenant(pool, tenantId, async (c) => (await c.query(
    `SELECT h.base_id AS worker, worker_quarantine_case(h.base_id) AS "case", min(h.quarantined_at) AS since,
            (SELECT count(*)::int FROM inference_requests r WHERE (r.lease_owner IN (SELECT e.worker_id FROM worker_heartbeats e WHERE e.base_id = h.base_id) OR r.cancel_worker_id IN (SELECT e.worker_id FROM worker_heartbeats e WHERE e.base_id = h.base_id))
               AND (r.status IN ('running','quarantined') OR r.exposure_open)) AS unsettled
       FROM worker_heartbeats h WHERE h.quarantined_at IS NOT NULL AND h.quarantine_released_at IS NULL AND h.base_id IS NOT NULL GROUP BY h.base_id ORDER BY since`)).rows
    .map((r) => ({ worker: r.worker as string, case: r.case as string, since: r.since as Date, unsettled: r.unsettled as number })));
}

// Every attempt that is refused leaves a receipt of its own (the refused transaction rolled back, so it is written separately), naming who tried and why it failed.
const refusedReceipt = (pool: Pool, tenantId: string, worker: string, by: string, code: string) =>
  withTenant(pool, tenantId, (c) => c.query("INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES ($1,NULL,'worker_quarantine_release_refused',$2,$3)", [tenantId, code, JSON.stringify({ worker, by })])).catch(() => undefined);

export async function releaseQuarantine(pool: Pool, tenantId: string, by: string, worker: string, caseToken: string, reason: string, machineReplaced: boolean): Promise<{ releaseId: string }> {
  try {
    const id = await withTenant(pool, tenantId, async (c) => (await c.query("SELECT release_worker_quarantine($1,$2,$3,$4,$5) AS id", [worker, caseToken, by, reason, machineReplaced])).rows[0].id as string);
    return { releaseId: id };
  } catch (e) {
    const r = asQuarantineRefusal(e);
    if (!r) throw e;
    await refusedReceipt(pool, tenantId, worker, by, r.code);
    throw r;
  }
}
export { refusedReceipt };
