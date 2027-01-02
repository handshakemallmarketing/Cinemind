import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { isCleared, INTERNAL, type Subject } from "../rights";
import { runSynthetic, SyntheticFailure, type Scenario } from "./synthetic-provider";
import type { Storage } from "../storage";
import { verifyMedia } from "../media";

// The inference gateway: one door for text, image, image editing, text-to-video, image-to-video and video extension. It checks who is
// asking, the project, the rights on every input, the model, what the model can do, the mode and the budget; it never calls a real
// model. The same model and budget checks are repeated by the database (migration 0039), so a bug here cannot open the door.
export type Kind = "text" | "image" | "image_edit" | "text_to_video" | "image_to_video" | "video_extension";
export type Role = "draft" | "suggest" | "critique" | "image" | "image_edit" | "preview" | "hero" | "extend";
export type Use = "commercial_film_production" | "internal_testing" | "research";
export type Submission = Readonly<{
  tenantId: string; principalId: string; projectId: string; kind: Kind; role: Role; checkpointId: string; manifestSha256: string; mode: string;
  territory: string; use: Use; idempotencyKey: string; payload: Record<string, unknown>; inputs?: readonly Subject[]; timeoutSeconds?: number;
  routingIntent?: { role: string | null; quality: string | null };       // what the caller asked the router for, kept apart from the model the router chose
}>;
export type Failure = "LIVE_INFERENCE_DISABLED" | "UNKNOWN_PROJECT" | "RIGHTS_NOT_CLEARED" | "MODEL_UNKNOWN" | "MODEL_NOT_APPROVED" | "MODEL_LICENSE_HELD" | "MODEL_TERRITORY" | "MODEL_USE"
  | "MODEL_ROLE" | "MODEL_NOT_PINNED" | "MODEL_MANIFEST_CHANGED" | "MODEL_CAPABILITY" | "BUDGET_EXHAUSTED" | "IDEMPOTENCY_CONFLICT" | "BAD_REQUEST"
  | "ARTIFACT_CHECKSUM_MISMATCH" | "ARTIFACT_NOT_PLAYABLE" | "RIGHTS_REVOKED" | "EXTERNAL_TRANSMISSION_REFUSED" | "BILLING_CONFLICT" | "BILLING_INVALID" | "BILLING_NOT_YOURS" | "BILLING_NOTHING_OPEN" | "BILLING_EXCEEDS_ESTIMATE" | "SYNTHETIC_PROVIDER_ERROR" | "TIMED_OUT" | "CANCELLED" | "INFERENCE_SUSPENDED";
export class GatewayRefused extends Error { constructor(readonly code: Failure, message: string) { super(message); } }

const MODE_OF: Record<Kind, string> = { text: "text", image: "image", image_edit: "image_edit", text_to_video: "text_to_video", image_to_video: "image_to_video", video_extension: "video_extension" };
const ROLES: Record<Kind, readonly Role[]> = { text: ["draft", "suggest", "critique"], image: ["image"], image_edit: ["image_edit"], text_to_video: ["preview", "hero"], image_to_video: ["preview", "hero"], video_extension: ["extend"] };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const canon = (v: unknown): string => Array.isArray(v) ? `[${v.map(canon).join(",")}]` : v && typeof v === "object" ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon((v as Record<string, unknown>)[k])}`).join(",")}}` : JSON.stringify(v);

// Whole numbers of micro-dollars, from a fixed table. These are simulated prices, not provider quotes.
export function estimateMicros(kind: Kind, payload: Record<string, unknown>): number {
  const secs = Math.max(1, Math.min(120, Math.ceil(Number(payload.seconds ?? 1))));
  const base: Record<Kind, number> = { text: 2_000, image: 40_000, image_edit: 60_000, text_to_video: 150_000 * secs, image_to_video: 150_000 * secs, video_extension: 120_000 * secs };
  return base[kind];
}

const MAP: [RegExp, Failure][] = [[/INFERENCE_SUSPENDED/, "INFERENCE_SUSPENDED"], [/LIVE_INFERENCE_DISABLED/, "LIVE_INFERENCE_DISABLED"], [/MODEL_UNKNOWN/, "MODEL_UNKNOWN"], [/MODEL_NOT_APPROVED/, "MODEL_NOT_APPROVED"], [/MODEL_LICENSE_HELD/, "MODEL_LICENSE_HELD"],
  [/MODEL_TERRITORY/, "MODEL_TERRITORY"], [/MODEL_USE/, "MODEL_USE"], [/MODEL_ROLE/, "MODEL_ROLE"], [/MODEL_NOT_PINNED/, "MODEL_NOT_PINNED"], [/MODEL_MANIFEST_CHANGED/, "MODEL_MANIFEST_CHANGED"], [/BUDGET_EXHAUSTED/, "BUDGET_EXHAUSTED"]];
export function structured(e: unknown): GatewayRefused | null {
  if (e instanceof GatewayRefused) return e;
  const m = String((e as Error)?.message ?? "");
  for (const [re, code] of MAP) if (re.test(m)) return new GatewayRefused(code, code);
  return null;
}

async function receipt(c: PoolClient, tenantId: string, requestId: string | null, event: string, code: string | null, detail: object = {}) {
  await c.query("INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES ($1,$2,$3,$4,$5)", [tenantId, requestId, event, code, JSON.stringify(detail)]);
}

// The same rights question as at submission, asked again against the inputs saved with the request. Returns the first one not cleared.
export async function unclearedInput(c: PoolClient, requestId: string): Promise<Subject | null> {
  const now = new Date();
  const rows = (await c.query("SELECT subject_kind, subject_id FROM inference_inputs WHERE request_id=$1 ORDER BY ord", [requestId])).rows;
  for (const r of rows) { const subj: Subject = { kind: r.subject_kind, id: r.subject_id }; if (!(await isCleared(c, subj, now, null, INTERNAL))) return subj; }
  return null;
}

export type Accepted = { id: string; replayed: boolean; estimateMicros: number; status: string };

export async function submit(pool: Pool, s: Submission): Promise<Accepted> {
  try { return await accept(pool, s); } catch (e) {
    const f = structured(e);
    if (f) { // Refusals leave a receipt too, written in their own transaction because the refused one rolled back.
      await withTenant(pool, s.tenantId, (c) => receipt(c, s.tenantId, null, "refused", f.code, { kind: s.kind, role: s.role, checkpoint: s.checkpointId, key: s.idempotencyKey }));
      throw f;
    }
    throw e;
  }
}

const DEST_KEY = /^(url|uri|endpoint|webhook|callback|callback_url|upload_url|destination|host|s3|bucket|ftp|email|smtp)$|_(url|uri|endpoint|webhook|destination|host)$/i;
const DEST_VALUE = /\b[a-z][a-z0-9+.-]*:\/\/|\bwww\.[a-z0-9-]+\.|\b[a-z0-9-]+\.(com|net|org|io|ai|dev|app|cloud)\b/i;
function namesDestination(v: unknown, depth = 0): boolean {
  if (depth > 8) return true;                                       // too deep to inspect is too deep to trust
  if (typeof v === "string") return DEST_VALUE.test(v);
  if (Array.isArray(v)) return v.some((x) => namesDestination(x, depth + 1));
  if (v && typeof v === "object") return Object.entries(v).some(([k, x]) => DEST_KEY.test(k) || namesDestination(x, depth + 1));
  return false;
}

async function accept(pool: Pool, s: Submission): Promise<Accepted> {
  // API boundary: live use is refused before anything else is looked at.
  if (s.mode !== "simulation") throw new GatewayRefused("LIVE_INFERENCE_DISABLED", "Live inference is not available.");
  if (!ROLES[s.kind]?.includes(s.role)) throw new GatewayRefused("BAD_REQUEST", `A ${s.kind} request cannot use the ${s.role} role.`);
  if (!/^[a-z0-9_-]{8,100}$/i.test(s.idempotencyKey)) throw new GatewayRefused("BAD_REQUEST", "An idempotency key of 8 to 100 letters, digits, _ or - is required.");
  // Nothing a company owns may be sent to an address it names: no provider here makes a network call, and a request that tries to name a
  // destination (a web address, or a field whose job is to say where to send) is refused rather than quietly ignored.
  if (namesDestination(s.payload)) throw new GatewayRefused("EXTERNAL_TRANSMISSION_REFUSED", "A request cannot name an outside address to send data to.");
  const NEEDS_INPUT: readonly Kind[] = ["image_edit", "image_to_video", "video_extension"];
  if (NEEDS_INPUT.includes(s.kind) && !(s.inputs && s.inputs.length)) throw new GatewayRefused("BAD_REQUEST", `A ${s.kind} request needs the picture or video it starts from.`);
  const requestHash = sha(canon({ p: s.projectId, k: s.kind, r: s.role, c: s.checkpointId, m: s.manifestSha256, t: s.territory, u: s.use, pl: s.payload, i: s.inputs ?? [] }));
  const timeout = Math.min(3600, Math.max(1, Math.floor(s.timeoutSeconds ?? 600)));
  return withTenant(pool, s.tenantId, async (c) => {
    const prior = await c.query("SELECT id, request_hash, estimate_micros, status FROM inference_requests WHERE idempotency_key=$1", [s.idempotencyKey]);
    if (prior.rowCount) {
      if (prior.rows[0].request_hash !== requestHash) throw new GatewayRefused("IDEMPOTENCY_CONFLICT", "That key was already used for a different request.");
      await receipt(c, s.tenantId, prior.rows[0].id, "replayed", null);
      return { id: prior.rows[0].id, replayed: true, estimateMicros: Number(prior.rows[0].estimate_micros), status: prior.rows[0].status };
    }
    if (!(await c.query("SELECT 1 FROM projects WHERE id=$1", [s.projectId])).rowCount) throw new GatewayRefused("UNKNOWN_PROJECT", "No such project in this company.");
    const now = new Date();
    for (const subj of s.inputs ?? []) if (!(await isCleared(c, subj, now, null, INTERNAL))) throw new GatewayRefused("RIGHTS_NOT_CLEARED", `Rights are not cleared for ${subj.kind} ${subj.id}.`);
    // Eligibility first (approval, license, territory, use, manifest, role), under the shared lock; the insert below checks again.
    await c.query("SELECT assert_checkpoint_usable($1,$2,$3,$4,$5,$6)", [s.checkpointId, s.role, s.territory, s.use, s.manifestSha256, s.mode]);
    // Capability: the model must list this kind of work and be able to do the length asked for.
    const m = (await c.query("SELECT modes, max_seconds FROM model_checkpoints WHERE id=$1", [s.checkpointId])).rows[0];
    if (!m) throw new GatewayRefused("MODEL_UNKNOWN", "No such model.");
    const secs = Number(s.payload.seconds ?? 0);
    if (!m.modes.includes(MODE_OF[s.kind]) || (secs > 0 && m.max_seconds != null && secs > Number(m.max_seconds))) throw new GatewayRefused("MODEL_CAPABILITY", "That model cannot do this kind of work at this length.");
    const estimate = estimateMicros(s.kind, s.payload);
    // The insert runs the database's own model and budget checks.
    const r = await c.query(`INSERT INTO inference_requests(tenant_id, project_id, kind, role, checkpoint_id, manifest_sha256, territory, intended_use, idempotency_key, request_hash, payload, estimate_micros, deadline_at, created_by, routing_intent)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11, $12, now() + make_interval(secs => $13), $14, $15) RETURNING id, status`,
      [s.tenantId, s.projectId, s.kind, s.role, s.checkpointId, s.manifestSha256, s.territory, s.use, s.idempotencyKey, requestHash, JSON.stringify(s.payload), estimate, timeout, s.principalId, s.routingIntent ? JSON.stringify(s.routingIntent) : null]);
    for (const [i, subj] of (s.inputs ?? []).entries()) await c.query("INSERT INTO inference_inputs(tenant_id, request_id, ord, subject_kind, subject_id) VALUES ($1,$2,$3,$4,$5)", [s.tenantId, r.rows[0].id, i, subj.kind, subj.id]);
    await receipt(c, s.tenantId, r.rows[0].id, "accepted", null, { estimate_micros: estimate, inputs: (s.inputs ?? []).length, simulated: true });
    return { id: r.rows[0].id, replayed: false, estimateMicros: estimate, status: r.rows[0].status };
  });
}

export async function cancel(pool: Pool, tenantId: string, id: string, projectId?: string): Promise<string> {
  return withTenant(pool, tenantId, (c) => cancelIn(c, tenantId, id, projectId));
}
// The same cancellation, inside a transaction the caller already holds, so it can be made one step with something else (a worker's acknowledgement).
export async function cancelIn(c: PoolClient, tenantId: string, id: string, projectId?: string): Promise<string> {
  const r = await c.query("SELECT status FROM inference_requests WHERE id=$1 AND ($2::uuid IS NULL OR project_id=$2) FOR UPDATE", [id, projectId ?? null]);
  if (!r.rowCount) throw new GatewayRefused("BAD_REQUEST", "No such request.");
  if (["succeeded", "failed", "cancelled", "timed_out"].includes(r.rows[0].status)) return r.rows[0].status;
  // A request that a worker was running may already have cost something the provider has not reported, so its estimate stays counted
  // (open exposure) until reconcileExposure() settles it. A request that never started cost nothing.
  const wasRunning = r.rows[0].status === "running";
  await c.query("UPDATE inference_requests SET status='cancelled', cancel_worker_id=coalesce(lease_owner, cancel_worker_id), lease_owner=NULL, lease_expires_at=NULL, exposure_open=$2 WHERE id=$1", [id, wasRunning]);
  await c.query("SELECT release_gpu($1)", [id]);
  await receipt(c, tenantId, id, "cancelled", "CANCELLED", wasRunning ? { exposure_open: true } : {});
  return "cancelled";
}

export async function progressOf(pool: Pool, tenantId: string, id: string, projectId?: string) {
  return withTenant(pool, tenantId, async (c) => (await c.query("SELECT status, progress, error_code, error_message, output_sha256, output_bytes, output_mime, output_seconds, estimate_micros, kind, role, checkpoint_id, simulated_label FROM (SELECT *, 'SYNTHETIC: made by the test provider, not a model' AS simulated_label FROM inference_requests) q WHERE id=$1 AND ($2::uuid IS NULL OR project_id=$2)", [id, projectId ?? null])).rows[0] ?? null);
}

// A worker that died leaves a leased request behind. Once its lease has lapsed the request goes back in the queue, up to five tries.
// Every start of a worker is a new identity, "<name>#<incarnation>". Starting one supersedes earlier incarnations of the same name: they can no
// longer pulse, and their lease-owner string differs, so they cannot take, refresh or finish work under the new process's name.
export class WorkerOutOfService extends Error { constructor() { super("This worker was put out of service."); } }
export async function registerWorker(pool: Pool, tenantId: string, name: string, pid?: number, grantId?: string): Promise<string> {
  const identity = `${name}#${randomUUID().slice(0, 8)}`;
  await withTenant(pool, tenantId, async (c) => {
    // Putting a worker out of service has to outlive the process: a fresh start with the same credential, or a new credential under the same name, is the same
    // untrusted machine. Only an owner lifting it (release_worker_quarantine, migration 0056) lets that name register again, and then only with a credential issued
    // AFTER the release: anything older is refused even if it somehow survived the release's revocation.
    if (grantId !== undefined && (await c.query(
      `SELECT 1 FROM worker_heartbeats h WHERE h.quarantined_at IS NOT NULL AND (h.grant_id=$1 OR h.base_id=$2)
          AND (h.quarantine_released_at IS NULL OR h.quarantine_released_at >= coalesce((SELECT g.issued_at FROM worker_token_grants g WHERE g.id=$1), 'infinity'::timestamptz)) LIMIT 1`, [grantId, name])).rowCount) throw new WorkerOutOfService();
    await c.query("INSERT INTO worker_heartbeats(tenant_id, worker_id, base_id, pid, grant_id) VALUES ($1,$2,$3,$4,$5)", [tenantId, identity, name, pid ?? null, grantId ?? null]);
    await c.query("UPDATE worker_heartbeats SET superseded_at = clock_timestamp() WHERE base_id = $1 AND worker_id <> $2 AND superseded_at IS NULL", [name, identity]);
  });
  return identity;
}
// A worker's pulse. False means "you have been replaced or removed: stop taking work". The database clock is the only clock that counts.
export async function heartbeat(pool: Pool, tenantId: string, identity: string, pid?: number): Promise<boolean> {
  return withTenant(pool, tenantId, async (c) => (await c.query("UPDATE worker_heartbeats SET last_seen_at = clock_timestamp(), pid = $2 WHERE worker_id = $1 AND superseded_at IS NULL", [identity, pid ?? null])).rowCount === 1);
}
export const STALE_AFTER_SECONDS = 15;
export async function workerStatus(pool: Pool, tenantId: string) {
  return withTenant(pool, tenantId, async (c) => {
    const w = (await c.query("SELECT worker_id, pid, last_seen_at, superseded_at, extract(epoch from (clock_timestamp() - last_seen_at))::int AS quiet_seconds FROM worker_heartbeats ORDER BY worker_id")).rows
      .map((r) => ({ worker_id: r.worker_id as string, pid: r.pid as number | null, last_seen_at: r.last_seen_at as Date, quiet_seconds: r.quiet_seconds as number, superseded: r.superseded_at !== null, stale: r.superseded_at !== null || (r.quiet_seconds as number) > STALE_AFTER_SECONDS }));
    const q = (await c.query("SELECT count(*)::int AS queued, coalesce(extract(epoch from (clock_timestamp() - min(created_at)))::int, 0) AS oldest_seconds FROM inference_requests WHERE status='queued'")).rows[0];
    const alive = w.filter((x) => !x.stale).length;
    // Work is waiting and nothing is alive to take it: say so plainly.
    return { workers: w, alive, queued: q.queued as number, oldest_queued_seconds: q.oldest_seconds as number, needs_attention: q.queued > 0 && alive === 0 };
  });
}

// Losing contact is not the same as the work having stopped. Synthetic work has nothing running outside the worker and the attempt fence refuses any
// late result, so it is requeued with that recorded as its evidence. Anything else is quarantined: its GPU stays held and its money stays committed
// until confirm_termination() records proof from the provider or a person.
// Work that already has a stop pending is NOT recovered here. Putting it back in the queue would abandon the stop (a stopped company dispatches nothing, so it would
// sit queued for ever) and would never put the worker that did not answer out of service. Escalation owns it: after the grace period it cancels the request and quarantines the worker.
export async function recoverLost(pool: Pool, tenantId: string): Promise<number> {
  return withTenant(pool, tenantId, async (c) => {
    const lost = await c.query("SELECT id, attempts, provider FROM inference_requests WHERE status='running' AND cancel_requested_at IS NULL AND (lease_expires_at < now() OR NOT holds_gpu(id) OR EXISTS (SELECT 1 FROM worker_heartbeats h WHERE h.worker_id = inference_requests.lease_owner AND (h.superseded_at IS NOT NULL OR h.last_seen_at < clock_timestamp() - make_interval(secs => 15)))) FOR UPDATE SKIP LOCKED");
    for (const r of lost.rows) {
      if (r.provider !== "synthetic") {
        await c.query("UPDATE inference_requests SET status='quarantined', error_code='WORKER_LOST' WHERE id=$1", [r.id]);
        await receipt(c, tenantId, r.id, "quarantined", "WORKER_LOST"); continue;
      }
      await c.query("INSERT INTO termination_evidence(tenant_id, request_id, attempt, kind, recorded_by, detail) VALUES ($1,$2,$3,'synthetic_fenced','system','worker lost; synthetic work has no computation outside the worker and the attempt fence refuses a late result') ON CONFLICT DO NOTHING", [tenantId, r.id, r.attempts]);
      await c.query("SELECT release_gpu($1)", [r.id]);
      if (r.attempts >= 5) { await c.query("UPDATE inference_requests SET status='failed', error_code='WORKER_LOST', error_message='The worker kept disappearing.', exposure_open=true WHERE id=$1", [r.id]); await receipt(c, tenantId, r.id, "failed", "WORKER_LOST"); }
      else { await c.query("UPDATE inference_requests SET status='queued', lease_owner=NULL, lease_expires_at=NULL WHERE id=$1", [r.id]); await receipt(c, tenantId, r.id, "requeued", "WORKER_LOST"); }
    }
    return lost.rowCount ?? 0;
  });
}
// A person (or a provider's cancellation receipt) says the computation has really stopped. Only then are the GPU and the work released.
export async function confirmTermination(pool: Pool, tenantId: string, requestId: string, kind: "provider_cancel_confirmed" | "node_destroyed" | "operator_attested", by: string, detail: string) {
  return withTenant(pool, tenantId, async (c) => { const r = await c.query("SELECT confirm_termination($1,$2,$3,$4) AS outcome", [requestId, kind, by, detail]); await receipt(c, tenantId, requestId, `termination_confirmed:${kind}`, "WORKER_LOST"); return r.rows[0].outcome as string; });
}

// Takes the oldest queued request that this worker may do and leases it. The database decides everything: who the worker is, which request,
// the attempt number (the fence) and the lease. Nothing the worker says is consulted. Used by the in-process worker and by the HTTP door.
export type Claimed = { id: string; attempt: number; hash: string; kind: Kind; payload: Record<string, unknown> };
export type ClaimResult = null | { id: string; refused: string } | Claimed;
export class GrantNoLongerValid extends Error { constructor() { super("The credential that asked for this work is no longer valid."); } }
// `grantId`: the credential the work is being handed to. It is locked and re-read in the SAME transaction as the dispatch, so a revocation either commits first (nothing is
// dispatched) or waits until the dispatch has committed (and then the held work is the quarantine and recovery paths' to deal with). It is never "revoked a moment after we looked".
export async function claimNext(pool: Pool, tenantId: string, o: { workerId: string; leaseSeconds?: number; kinds?: readonly Kind[]; maxVramGb?: number; grantId?: string }): Promise<ClaimResult> {
  const lease = Math.max(5, o.leaseSeconds ?? 60);
  // Dispatch: queued -> running. The database re-checks the model here, so a suspension after acceptance stops the work.
  return await withTenant(pool, tenantId, async (c) => {
    if (o.grantId !== undefined && !(await c.query("SELECT 1 FROM worker_token_grants WHERE id=$1 AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR SHARE", [o.grantId])).rowCount) throw new GrantNoLongerValid();
    // A worker that registered again while an earlier incarnation still held work is the same machine: when ANY incarnation of it is quarantined, none of them is given
    // work. The rows are locked here, so a quarantine that is being written either lands first (nothing is dispatched) or waits for this dispatch to commit.
    const sib = await c.query("SELECT quarantined_at IS NOT NULL AND quarantine_released_at IS NULL AS out FROM worker_heartbeats WHERE base_id = (SELECT base_id FROM worker_heartbeats WHERE worker_id=$1) FOR SHARE", [o.workerId]);
    if (sib.rows.some((r) => r.out === true)) throw new WorkerOutOfService();
    // A stopped company dispatches nothing: queued work waits, running work finishes. The database refuses the start as well (migration 0052).
    if ((await c.query("SELECT 1 FROM inference_halts")).rowCount) return null;
    const q = await c.query("SELECT i.id, i.kind, i.request_hash, i.payload, i.deadline_at < now() AS late, m.min_vram_gb FROM inference_requests i JOIN model_checkpoints m ON m.id = i.checkpoint_id WHERE i.status='queued' AND ($1::text[] IS NULL OR i.kind = ANY($1::text[])) AND ($2::int IS NULL OR coalesce(m.min_vram_gb, 0) <= $2::int) ORDER BY i.created_at LIMIT 20 FOR UPDATE OF i SKIP LOCKED", [o.kinds ? [...o.kinds] : null, o.maxVramGb ?? null]);
    if (!q.rowCount) return null;
    let waiting = false;
    for (const row of q.rows) {
      if (row.late) { await c.query("UPDATE inference_requests SET status='failed', error_code='TIMED_OUT', error_message='It waited too long to start.' WHERE id=$1", [row.id]); await receipt(c, tenantId, row.id, "failed", "TIMED_OUT"); return { id: row.id, refused: "timed_out" as const }; }
      const gone = await unclearedInput(c, row.id);
      if (gone) { await c.query("UPDATE inference_requests SET status='failed', error_code='RIGHTS_NOT_CLEARED', error_message='Rights for an input are no longer cleared.' WHERE id=$1", [row.id]); await receipt(c, tenantId, row.id, "failed", "RIGHTS_NOT_CLEARED", { at: "dispatch", subject: gone }); return { id: row.id, refused: "RIGHTS_NOT_CLEARED" as const }; }
      try {
        await c.query("SAVEPOINT d");
        const claim = await c.query("UPDATE inference_requests SET status='running', lease_owner=$2, lease_expires_at=now() + make_interval(secs => $3) WHERE id=$1 RETURNING attempts", [row.id, o.workerId, lease]);
        // Capacity comes from the fleet, not from the caller. With none free the request simply stays queued for a later pass.
        const node = (await c.query("SELECT reserve_gpu($1,$2) AS node", [row.id, row.min_vram_gb ?? 0])).rows[0].node as string;
        // reserve_gpu waits on the fleet lock, and that wait can be long. The credential was checked before it, so it is checked again now that the lock is held: a
        // credential that expired or was revoked during the wait must not hand over work. Throwing rolls the whole dispatch back (nothing reserved, started or counted).
        if (o.grantId !== undefined && !(await c.query("SELECT 1 FROM worker_token_grants WHERE id=$1 AND revoked_at IS NULL AND expires_at > clock_timestamp() FOR SHARE", [o.grantId])).rowCount) throw new GrantNoLongerValid();
        await receipt(c, tenantId, row.id, "started", null, { worker: o.workerId, attempt: claim.rows[0].attempts, node });
        return { id: row.id, attempt: Number(claim.rows[0].attempts), hash: row.request_hash as string, kind: row.kind as Kind, payload: row.payload as Record<string, unknown> };
      } catch (e) {
        await c.query("ROLLBACK TO SAVEPOINT d");
        if (/GPU_UNAVAILABLE/.test(String((e as Error).message))) { waiting = true; continue; }
        const f = structured(e); if (!f) throw e;
        await c.query("UPDATE inference_requests SET status='failed', error_code=$2, error_message='The model is no longer approved for this work.' WHERE id=$1", [row.id, f.code]);
        await receipt(c, tenantId, row.id, "failed", f.code, { at: "dispatch" });
        return { id: row.id, refused: f.code };
      }
    }
    return waiting ? { id: "", refused: "NO_CAPACITY" as const } : null;
  });
}

export type SettleExtra = { code?: string; message?: string; sha?: string; bytes?: number; key?: string; mime?: string; seconds?: number | null };
// The one place a result is accepted. Rights are asked again; a stopped company or a cancellation request refuses a success; only the
// current owner of the current attempt, with a live lease, can settle, and only once (a request that is no longer running changes nothing).
export async function settleClaim(pool: Pool, tenantId: string, workerId: string, taken: { id: string; attempt: number }, status: string, extra: SettleExtra): Promise<string | false> {
  return withTenant(pool, tenantId, async (c) => {
    if (status === "succeeded") {
      // Lock the row first: a stop that is part-way through committing is waited for, so the answer below is the one after it, never the one before.
      await c.query("SELECT 1 FROM inference_requests WHERE id=$1 FOR UPDATE", [taken.id]);
      const stop = (await c.query("SELECT (EXISTS (SELECT 1 FROM inference_halts)) AS halted, cancel_requested_at IS NOT NULL AS cancel_asked FROM inference_requests WHERE id=$1", [taken.id])).rows[0];
      if (stop?.halted || stop?.cancel_asked) return false;           // a late result after a stop or a cancel request is rejected, never accepted
      // A request has a deadline whoever runs it. A remote worker that was still going, and renewing, past it does not get to deliver: the result is discarded as a timeout.
      const late = (await c.query("SELECT deadline_at <= clock_timestamp() AS late FROM inference_requests WHERE id=$1", [taken.id])).rows[0]?.late === true;
      if (late) { status = "timed_out"; extra = { code: "TIMED_OUT", message: "It finished after its deadline; the result was discarded." }; }
      else {
        const gone = await unclearedInput(c, taken.id);
        if (gone) { status = "failed"; extra = { code: "RIGHTS_NOT_CLEARED", message: "Rights for an input were withdrawn while the work ran; the result was discarded." }; }
      }
    }
    const r = await c.query("UPDATE inference_requests SET status=$2, progress=CASE WHEN $2='succeeded' THEN 100 ELSE progress END, error_code=$3, error_message=$4, output_sha256=$5, output_bytes=$6, output_key=$9, output_mime=$10, output_seconds=$11, lease_owner=NULL, lease_expires_at=NULL WHERE id=$1 AND status='running' AND lease_owner=$7 AND attempts=$8 AND lease_expires_at > clock_timestamp() AND holds_gpu(id) AND ($2 <> 'succeeded' OR (cancel_requested_at IS NULL AND NOT EXISTS (SELECT 1 FROM inference_halts)))",
      [taken.id, status, extra.code ?? null, extra.message ?? null, extra.sha ?? null, extra.bytes ?? null, workerId, taken.attempt, extra.key ?? null, extra.mime ?? null, extra.seconds ?? null]);
    if (r.rowCount) await receipt(c, tenantId, taken.id, status, extra.code ?? null, extra.sha ? { sha256: extra.sha, bytes: extra.bytes, simulated: true } : {});
    if (r.rowCount) await c.query("SELECT release_gpu($1)", [taken.id]);
    return r.rowCount ? status : false;
  });
}

// A worker's progress report doubles as a lease renewal. Throws LeaseLost when the request is no longer this attempt's, GatewayRefused CANCELLED when it was cancelled.
// Returns whether a cancellation or stop has been asked for, so the worker can wind down and acknowledge.
export async function renewLease(pool: Pool, tenantId: string, workerId: string, taken: { id: string; attempt: number }, lease: number, pct?: number): Promise<{ cancelRequested: boolean }> {
  return withTenant(pool, tenantId, async (c) => {
    const r = await c.query("UPDATE inference_requests SET progress=greatest(progress, coalesce($2::int, progress)), lease_expires_at=now() + make_interval(secs => $4) WHERE id=$1 AND status='running' AND lease_owner=$3 AND attempts=$5 AND lease_expires_at > clock_timestamp() AND holds_gpu(id) RETURNING cancel_requested_at IS NOT NULL AS asked", [taken.id, pct ?? null, workerId, lease, taken.attempt]);
    if (!r.rowCount) {
      const current = (await c.query("SELECT status, (lease_owner=$2 AND attempts=$3 AND lease_expires_at > clock_timestamp() AND holds_gpu(id)) AS still_owned FROM inference_requests WHERE id=$1", [taken.id, workerId, taken.attempt])).rows[0];
      if (current?.status === "cancelled") throw new GatewayRefused("CANCELLED", "The request was cancelled.");
      if (current?.status !== "running" || !current.still_owned) throw new LeaseLost();
    }
    if (pct !== undefined) await receipt(c, tenantId, taken.id, "progress", null, { pct });
    let asked = r.rows[0]?.asked === true;
    // Past its deadline a running request is asked to stop, like any other stop: the worker winds down and acknowledges, and if it does not, escalation quarantines it.
    if (r.rowCount) {
      const late = await c.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp(), cancel_worker_id = lease_owner WHERE id=$1 AND status='running' AND cancel_requested_at IS NULL AND deadline_at <= clock_timestamp() RETURNING id", [taken.id]);
      if (late.rowCount) { await receipt(c, tenantId, taken.id, "cancel_requested", null, { why: "deadline" }); asked = true; }
    }
    return { cancelRequested: asked };
  });
}

// Worker IDs can be reused after a restart. The database-incremented attempt is the claim fence.
export class LeaseLost extends Error {}
export type WorkerOptions = { workerId: string; storage: Storage; leaseSeconds?: number; sleep?: (ms: number) => Promise<void>; stopAfterStart?: boolean };
// Takes the oldest queued request and runs it to the end. Returns what happened, or null if nothing was waiting.
export async function runNext(pool: Pool, tenantId: string, o: WorkerOptions): Promise<{ id: string; outcome: "succeeded" | "failed" | "cancelled" | "timed_out" | "refused" | "abandoned" | "no_capacity" } | null> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const lease = Math.max(5, o.leaseSeconds ?? 60);
  const taken = await claimNext(pool, tenantId, { workerId: o.workerId, leaseSeconds: o.leaseSeconds });
  if (!taken) return null;
  if ("refused" in taken) return taken.refused === "NO_CAPACITY" ? { id: "", outcome: "no_capacity" } : { id: taken.id, outcome: taken.refused === "timed_out" ? "timed_out" : "refused" };
  if (o.stopAfterStart) return { id: taken.id, outcome: "abandoned" }; // for tests: the worker "dies" holding the lease
  const scenario = (taken.payload.synthetic_scenario as Scenario | undefined) ?? "ok";
  const timeoutMs = await withTenant(pool, tenantId, async (c) => Math.max(1, Number((await c.query("SELECT extract(epoch FROM (deadline_at - now())) AS s FROM inference_requests WHERE id=$1", [taken.id])).rows[0].s)) * 1000);
  const settle = (status: string, extra: SettleExtra) => settleClaim(pool, tenantId, o.workerId, { id: taken.id, attempt: taken.attempt }, status, extra);
  // When settling is refused, say why: a cancellation that won, or a lease that was lost (the work is then someone else's to finish).
  const done = async (won: string | false, _outcome: "succeeded" | "failed" | "timed_out"): Promise<"succeeded" | "failed" | "timed_out" | "cancelled" | "abandoned"> => {
    if (won) return won as "succeeded" | "failed" | "timed_out";
    const st = await withTenant(pool, tenantId, async (c) => (await c.query("SELECT status FROM inference_requests WHERE id=$1", [taken.id])).rows[0]?.status);
    return st === "cancelled" ? "cancelled" : "abandoned";
  };
  const progress = async (pct: number) => { await renewLease(pool, tenantId, o.workerId, { id: taken.id, attempt: taken.attempt }, lease, pct); };
  try {
    const out = await Promise.race([
      runSynthetic({ requestId: taken.id, requestHash: taken.hash, kind: taken.kind, payload: taken.payload, scenario }, progress, sleep),
      new Promise<never>((_, rej) => setTimeout(() => rej(new GatewayRefused("TIMED_OUT", "The request took too long.")), timeoutMs).unref()),
    ]);
    // Materialise: the file goes into the company's immutable blob area, and what was stored must match what was promised and must decode.
    const stored = await o.storage.importFile(tenantId, out.path);
    if (stored.sha256 !== out.promisedSha256) return { id: taken.id, outcome: await done(await settle("failed", { code: "ARTIFACT_CHECKSUM_MISMATCH", message: "The artifact did not match its promised checksum and was discarded." }), "failed") };
    if (out.mime !== "text/plain") {
      const verdict = await o.storage.withLocalFile(stored.key, (p) => verifyMedia(p, out.mime));
      if (!verdict.ok) return { id: taken.id, outcome: await done(await settle("failed", { code: "ARTIFACT_NOT_PLAYABLE", message: "The artifact could not be decoded and was discarded." }), "failed") };
    }
    return { id: taken.id, outcome: await done(await settle("succeeded", { sha: stored.sha256, bytes: stored.bytes, key: stored.key, mime: out.mime, seconds: out.seconds }), "succeeded") };
  } catch (e) {
    if (e instanceof LeaseLost) return { id: taken.id, outcome: "abandoned" };
    if (e instanceof GatewayRefused && e.code === "CANCELLED") return { id: taken.id, outcome: "cancelled" };
    if (e instanceof GatewayRefused && e.code === "TIMED_OUT") return { id: taken.id, outcome: await done(await settle("timed_out", { code: "TIMED_OUT", message: e.message }), "timed_out") };
    if (e instanceof SyntheticFailure) return { id: taken.id, outcome: await done(await settle("failed", { code: e.code, message: e.message }), "failed") };
    throw e;
  }
}

// Settles money left open by a cancelled-while-running or worker-lost request, with the provider's own figure. The first report stands;
// a different one later is refused (BILLING_CONFLICT) and the same one again changes nothing.
export async function reconcileExposure(pool: Pool, tenantId: string, id: string, report: { source: string; amountMicros: number }): Promise<number> {
  try { return Number((await withTenant(pool, tenantId, (c) => c.query("SELECT reconcile_exposure($1,$2,$3) AS v", [id, report.source, report.amountMicros]))).rows[0].v); }
  catch (e) { const m = /(BILLING_[A-Z_]+)/.exec(String((e as Error).message)); if (m) throw new GatewayRefused(m[1] as Failure, `The billing report was refused: ${m[1]}.`); throw e; }
}

// Emergency stop for one company: nothing new is accepted, nothing queued starts, and every worker grant it holds is revoked at once.
// Work already running is not killed (its result is still checked for rights and checksum); cancel it separately if it must stop.
export async function suspendInference(pool: Pool, tenantId: string, by: string, reason: string): Promise<{ revokedGrants: number; cancelRequested: number }> {
  return withTenant(pool, tenantId, async (c) => {
    await c.query("INSERT INTO inference_halts(tenant_id, halted_by, reason) VALUES ($1,$2,$3) ON CONFLICT (tenant_id) DO NOTHING", [tenantId, by, reason.slice(0, 500)]);
    const r = await c.query("UPDATE worker_token_grants SET revoked_at = clock_timestamp() WHERE revoked_at IS NULL");
    // Running work is asked to stop. Asking is not stopping: the API cannot reach into a worker. What it can do is refuse every later call and every result.
    const asked = await c.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp(), cancel_worker_id = lease_owner WHERE status='running' AND cancel_requested_at IS NULL RETURNING id");
    for (const a of asked.rows) await receipt(c, tenantId, a.id, "cancel_requested", null, { by, why: "company stop" });
    // Uploads that were authorized and not finished can no longer become artifacts.
    await c.query("UPDATE worker_uploads SET state='abandoned' WHERE state='issued'");
    await receipt(c, tenantId, null, "inference_suspended", null, { by, grants_revoked: r.rowCount, cancel_requested: asked.rowCount });
    return { revokedGrants: r.rowCount ?? 0, cancelRequested: asked.rowCount ?? 0 };
  });
}
export async function resumeInference(pool: Pool, tenantId: string, by: string): Promise<boolean> {
  return withTenant(pool, tenantId, async (c) => {
    const r = await c.query("DELETE FROM inference_halts");
    if (r.rowCount) await receipt(c, tenantId, null, "inference_resumed", null, { by });
    return (r.rowCount ?? 0) > 0;     // old grants stay revoked: a worker must be given a new one on purpose
  });
}
export async function isSuspended(pool: Pool, tenantId: string): Promise<boolean> {
  return withTenant(pool, tenantId, async (c) => (await c.query("SELECT 1 FROM inference_halts")).rowCount === 1);
}

// Bounded escalation. A request asked to stop that has not been acknowledged within the grace period is cancelled by the control plane (so its late
// result can never be accepted, and its estimate stays counted as open exposure until reconciled) and the worker that held it is put out of service.
// This does NOT terminate the computation: only the worker's own host (or the provider) can, and until that is evidenced the money is treated as spent.
export async function escalateCancellations(pool: Pool, tenantId: string, graceSeconds = 60): Promise<{ cancelled: number; quarantinedWorkers: string[] }> {
  const stuck = await withTenant(pool, tenantId, async (c) => (await c.query(
    "SELECT id, lease_owner FROM inference_requests WHERE status='running' AND cancel_requested_at IS NOT NULL AND cancel_acked_at IS NULL AND cancel_requested_at < clock_timestamp() - make_interval(secs => $1)", [graceSeconds])).rows);
  const workers = new Set<string>();
  for (const r of stuck) {
    await cancel(pool, tenantId, r.id);
    if (r.lease_owner) workers.add(r.lease_owner);
    await withTenant(pool, tenantId, async (c) => {
      if (r.lease_owner) await c.query("UPDATE worker_heartbeats SET quarantined_at = coalesce(quarantined_at, clock_timestamp()) WHERE worker_id=$1", [r.lease_owner]);
      await receipt(c, tenantId, r.id, "worker_quarantined", null, { worker: r.lease_owner, why: "did not acknowledge a stop within the grace period", terminated: false });
    });
  }
  return { cancelled: stuck.length, quarantinedWorkers: [...workers] };
}
