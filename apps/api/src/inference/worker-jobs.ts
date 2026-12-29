import type { Pool, PoolClient } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import type { Storage } from "../storage";
import { verifyMedia } from "../media";
import { claimNext, settleClaim, renewLease, cancelIn, recoverLost, registerWorker, LeaseLost, GatewayRefused, WorkerOutOfService, GrantNoLongerValid, type Kind } from "./gateway";
import type { Verified } from "./worker-auth";

// CM-009: everything a worker may ask for over HTTP, decided here and nowhere else. The worker supplies only an identity it was given, a request
// id and an attempt number it was handed; the company comes from its token, the owner of a lease from the database, prices from the request,
// approvals and rights from the database. Nothing it says about those is read.
export class JobRefused extends Error { constructor(readonly code: string, readonly status: number, message: string) { super(message); } }

const KINDS: readonly Kind[] = ["text", "image", "image_edit", "text_to_video", "image_to_video", "video_extension"];
const MIMES_BY_KIND: Record<Kind, readonly string[]> = { text: ["text/plain"], image: ["image/png", "image/jpeg"], image_edit: ["image/png", "image/jpeg"], text_to_video: ["video/mp4"], image_to_video: ["video/mp4"], video_extension: ["video/mp4"] };
export const MAX_UPLOAD_BYTES = 512 * 1024 * 1024, UPLOAD_TTL_SECONDS = 300, MAX_OPEN_UPLOADS = 3;
const WORKER_FAILURE_CODES = new Set(["SYNTHETIC_PROVIDER_ERROR", "WORKER_ERROR", "OUT_OF_MEMORY", "TIMED_OUT"]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX64 = /^[a-f0-9]{64}$/;
const refuse = (code: string, status: number, msg = code): never => { throw new JobRefused(code, status, msg); };
const uuid = (v: unknown, what: string) => (typeof v === "string" && UUID.test(v) ? v.toLowerCase() : refuse("BAD_REQUEST", 422, `${what} is not valid`));
const attemptOf = (v: unknown) => (Number.isInteger(v) && (v as number) >= 1 && (v as number) <= 5 ? (v as number) : refuse("BAD_REQUEST", 422, "attempt is not valid"));

// The identity must be one this very grant registered, still current, not retired, not put out of service.
async function identityOk(c: PoolClient, v: Verified, identity: unknown): Promise<string> {
  if (typeof identity !== "string" || identity.length > 100) return refuse("WORKER_NOT_ACCEPTED", 403);
  const r = await c.query("SELECT h.capabilities FROM worker_heartbeats h WHERE h.worker_id=$1 AND h.grant_id=$2 AND h.superseded_at IS NULL AND h.quarantined_at IS NULL AND NOT EXISTS (SELECT 1 FROM worker_heartbeats q WHERE q.base_id = h.base_id AND q.quarantined_at IS NOT NULL AND q.quarantine_released_at IS NULL)", [identity, v.grantId]);
  if (!r.rowCount) return refuse("WORKER_NOT_ACCEPTED", 403);
  return identity;
}
const asIdentity = (pool: Pool, v: Verified, identity: unknown) => withTenant(pool, v.tenantId, (c) => identityOk(c, v, identity));

// The worker's credential was replaced (rotation without a restart). Its identity is bound to the credential it registered under, so the move is explicit and
// checked: the identity must belong to the same worker as the new credential, still be in service, and be bound to a credential that was NOT revoked (a person who
// revoked it meant it) and is OLDER than the new one (never back onto an older credential). Every move is recorded.
export async function rolloverHttp(pool: Pool, v: Verified, identity: unknown): Promise<{ rolled: boolean }> {
  if (typeof identity !== "string" || identity.length > 100 || !identity.startsWith(`${v.workerBaseId}#`)) return refuse("WORKER_NOT_ACCEPTED", 403);
  return withTenant(pool, v.tenantId, async (c) => {
    const h = (await c.query("SELECT h.grant_id FROM worker_heartbeats h WHERE h.worker_id=$1 AND h.base_id=$2 AND h.superseded_at IS NULL AND h.quarantined_at IS NULL FOR UPDATE", [identity, v.workerBaseId])).rows[0];
    if (!h || h.grant_id === null) return refuse("WORKER_NOT_ACCEPTED", 403);
    if (h.grant_id === v.grantId) return { rolled: false };                          // already on this credential: nothing to do, nothing to record
    if ((await c.query("SELECT 1 FROM worker_heartbeats q WHERE q.base_id=$1 AND q.quarantined_at IS NOT NULL AND q.quarantine_released_at IS NULL", [v.workerBaseId])).rowCount) return refuse("WORKER_NOT_ACCEPTED", 403);
    const ok = (await c.query("SELECT 1 FROM worker_token_grants o, worker_token_grants n WHERE o.id=$1 AND n.id=$2 AND o.worker_base_id = n.worker_base_id AND o.revoked_at IS NULL AND n.issued_at > o.issued_at", [h.grant_id, v.grantId])).rowCount;
    if (!ok) return refuse("WORKER_NOT_ACCEPTED", 403);
    await c.query("UPDATE worker_heartbeats SET grant_id=$2 WHERE worker_id=$1", [identity, v.grantId]);
    await c.query("INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES ($1,NULL,'worker_credential_rolled',NULL,$2)", [v.tenantId, JSON.stringify({ worker: identity, from: h.grant_id, to: v.grantId })]);
    return { rolled: true };
  });
}

export async function registerHttp(pool: Pool, v: Verified): Promise<{ identity: string }> {
  try { return { identity: await registerWorker(pool, v.tenantId, v.workerBaseId, undefined, v.grantId) }; }
  catch (e) { if (e instanceof WorkerOutOfService) return refuse("WORKER_NOT_ACCEPTED", 403); throw e; }   // same answer as any other refused worker
}

export async function declareCapabilities(pool: Pool, v: Verified, identity: unknown, body: { vram_gb?: unknown; kinds?: unknown }): Promise<{ kinds: Kind[]; vram_gb: number }> {
  const vram = body.vram_gb, kinds = body.kinds;
  if (!Number.isInteger(vram) || (vram as number) < 0 || (vram as number) > 1024) return refuse("BAD_REQUEST", 422, "vram_gb must be a whole number from 0 to 1024");
  if (!Array.isArray(kinds) || !kinds.length || kinds.some((k) => !KINDS.includes(k as Kind))) return refuse("BAD_REQUEST", 422, "kinds must name known kinds of work");
  const caps = { vram_gb: vram as number, kinds: [...new Set(kinds as Kind[])] };
  await withTenant(pool, v.tenantId, async (c) => { await identityOk(c, v, identity); await c.query("UPDATE worker_heartbeats SET capabilities=$2 WHERE worker_id=$1", [identity, JSON.stringify(caps)]); });
  return caps;
}

export type Job = { request_id: string; attempt: number; kind: Kind; request_hash: string; payload: Record<string, unknown>; lease_seconds: number };
export async function claimHttp(pool: Pool, v: Verified, identity: unknown, o: { leaseSeconds?: unknown } = {}): Promise<{ job: Job | null; note?: string }> {
  const caps = await withTenant(pool, v.tenantId, async (c) => { await identityOk(c, v, identity); return (await c.query("SELECT capabilities FROM worker_heartbeats WHERE worker_id=$1", [identity])).rows[0].capabilities as { vram_gb: number; kinds: Kind[] } | null; });
  if (!caps) return refuse("CAPABILITIES_REQUIRED", 409, "Declare what this worker can do before asking for work.");
  const lease = Math.min(300, Math.max(10, Number.isInteger(o.leaseSeconds) ? (o.leaseSeconds as number) : 60));   // the server bounds it; a worker cannot ask for a long hold
  let got: Awaited<ReturnType<typeof claimNext>>;
  try { got = await claimNext(pool, v.tenantId, { workerId: identity as string, leaseSeconds: lease, kinds: caps.kinds, maxVramGb: caps.vram_gb, grantId: v.grantId }); }
  catch (e) { if (e instanceof GrantNoLongerValid || e instanceof WorkerOutOfService) return refuse("WORKER_NOT_ACCEPTED", 403); throw e; }          // revoked or expired between the check and the dispatch
  if (!got) return { job: null };
  if ("refused" in got) return { job: null, note: got.id === "" ? "no capacity" : "a request was refused at dispatch" };
  return { job: { request_id: got.id, attempt: got.attempt, kind: got.kind, request_hash: got.hash, payload: got.payload, lease_seconds: lease } };
}

// The row for one running attempt, if and only if this identity holds it right now.
async function holding(c: PoolClient, identity: string, id: string, attempt: number) {
  const r = (await c.query("SELECT kind, status, cancel_requested_at IS NOT NULL AS cancel_asked, (lease_owner=$2 AND attempts=$3 AND lease_expires_at > clock_timestamp() AND holds_gpu(id)) AS owned, EXISTS (SELECT 1 FROM inference_halts) AS halted FROM inference_requests WHERE id=$1 FOR SHARE", [id, identity, attempt])).rows[0];
  if (!r) return refuse("NOT_FOUND", 404);
  return r as { kind: Kind; status: string; cancel_asked: boolean; owned: boolean; halted: boolean };
}

export async function renewHttp(pool: Pool, v: Verified, identity: unknown, b: { request_id?: unknown; attempt?: unknown; progress?: unknown }) {
  const id = uuid(b.request_id, "request_id"), attempt = attemptOf(b.attempt), who = await asIdentity(pool, v, identity);
  const pct = b.progress === undefined ? undefined : (Number.isInteger(b.progress) && (b.progress as number) >= 0 && (b.progress as number) <= 100 ? (b.progress as number) : refuse("BAD_REQUEST", 422, "progress must be 0 to 100"));
  try { const r = await renewLease(pool, v.tenantId, who, { id, attempt }, 60, pct); return { lease_renewed: true, cancel_requested: r.cancelRequested }; }
  catch (e) { if (e instanceof LeaseLost) return refuse("LEASE_LOST", 409, "This attempt is no longer yours."); if (e instanceof GatewayRefused && e.code === "CANCELLED") return refuse("CANCELLED", 409, "The request was cancelled."); throw e; }
}

// A worker may acknowledge a cancellation only if one was actually asked for. It cannot cancel work on its own say-so.
export async function ackCancelHttp(pool: Pool, v: Verified, identity: unknown, b: { request_id?: unknown; attempt?: unknown; termination?: unknown }) {
  const id = uuid(b.request_id, "request_id"), attempt = attemptOf(b.attempt), who = await asIdentity(pool, v, identity);
  // Acknowledging and cancelling are ONE step: the acknowledgement is written while the request is still running (a finished request accepts no further change),
  // and the cancellation follows in the same transaction, so there is no moment when one has happened and the other has not.
  await withTenant(pool, v.tenantId, async (c) => {
    const h = await holding(c, who, id, attempt); if (h.status === "cancelled") return;
    if (!h.owned || h.status !== "running") return refuse("LEASE_LOST", 409); if (!h.cancel_asked) return refuse("NOT_REQUESTED", 409, "No cancellation was asked for.");
    await c.query("UPDATE inference_requests SET cancel_acked_at = clock_timestamp() WHERE id=$1", [id]);
    await cancelIn(c, v.tenantId, id);
    await c.query("INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES ($1,$2,'cancel_acknowledged',NULL,$3)", [v.tenantId, id, JSON.stringify({ worker: who })]);
  });
  if (b.termination !== undefined) await reportTermination(pool, v, identity, { request_id: id, termination: b.termination });
  return { status: "cancelled" };
}

export const TERMINATION_REPORTS = new Set(["exited_after_request", "killed_after_grace", "could_not_stop"]);
// What the worker says happened to its own process after a stop or a cancel. It is recorded as a REPORT: the API cannot see the process, so this is
// never proof that it ended, and it says nothing about what the provider is charging. 'could_not_stop' puts the worker out of service.
export async function reportTermination(pool: Pool, v: Verified, identity: unknown, b: { request_id?: unknown; termination?: unknown }) {
  const id = uuid(b.request_id, "request_id"), who = await asIdentity(pool, v, identity);
  if (typeof b.termination !== "string" || !TERMINATION_REPORTS.has(b.termination)) return refuse("BAD_REQUEST", 422, "termination must be one of: exited_after_request, killed_after_grace, could_not_stop");
  const t = b.termination;
  return withTenant(pool, v.tenantId, async (c) => {
    const r = (await c.query("SELECT cancel_worker_id, termination_report, status FROM inference_requests WHERE id=$1", [id])).rows[0];
    if (!r || r.cancel_worker_id !== who) return refuse("NOT_FOUND", 404);                  // only the worker that held the work, and only after a stop or cancel was asked
    if (r.termination_report) return r.termination_report === t ? { recorded: true, replayed: true } : refuse("ALREADY_REPORTED", 409);
    await c.query("UPDATE inference_requests SET termination_reported_at = clock_timestamp(), termination_report = $2 WHERE id=$1", [id, t]);
    await c.query("INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES ($1,$2,'termination_reported',NULL,$3)", [v.tenantId, id, JSON.stringify({ worker: who, report: t, basis: "worker_self_report", independently_confirmed: false })]);
    if (t === "could_not_stop") await c.query("UPDATE worker_heartbeats SET quarantined_at = coalesce(quarantined_at, clock_timestamp()) WHERE worker_id=$1", [who]);
    return { recorded: true, replayed: false };
  });
}

// Authorizes ONE upload: this company, this request, this attempt, this worker, this exact type and size, for five minutes. The signed address
// cannot be recalled once issued (no object store here can); what stops a late or stolen address from mattering is that nothing uploaded is
// accepted unless this row is still 'issued', the lease is still this attempt's, and the company is not stopped.
export async function authorizeUpload(pool: Pool, storage: Storage, v: Verified, identity: unknown, b: { request_id?: unknown; attempt?: unknown; mime?: unknown; bytes?: unknown }) {
  const id = uuid(b.request_id, "request_id"), attempt = attemptOf(b.attempt), who = await asIdentity(pool, v, identity);
  const bytes = b.bytes, mime = b.mime;
  if (!Number.isSafeInteger(bytes) || (bytes as number) < 1 || (bytes as number) > MAX_UPLOAD_BYTES) return refuse("TOO_LARGE", 413, `An upload is 1 to ${MAX_UPLOAD_BYTES} bytes.`);
  const row = await withTenant(pool, v.tenantId, async (c) => {
    const h = await holding(c, who, id, attempt);
    if (!h.owned || h.status !== "running") return refuse("LEASE_LOST", 409);
    if (h.halted || h.cancel_asked) return refuse(h.halted ? "INFERENCE_SUSPENDED" : "CANCEL_REQUESTED", 409);
    if (typeof mime !== "string" || !MIMES_BY_KIND[h.kind].includes(mime)) return refuse("TYPE_NOT_ALLOWED", 422, "That file type is not allowed for this kind of work.");
    // Two authorizations that arrive together must not both pass the count: the request's lock is shared, so it does not queue them. This one does, per attempt, until commit.
    await c.query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))", [`upload-quota:${id}:${attempt}`]);
    const open = (await c.query("SELECT count(*)::int n FROM worker_uploads WHERE request_id=$1 AND attempt=$2 AND state='issued' AND expires_at > clock_timestamp()", [id, attempt])).rows[0].n;
    if (open >= MAX_OPEN_UPLOADS) return refuse("TOO_MANY_UPLOADS", 429);
    const r = await c.query("INSERT INTO worker_uploads(tenant_id, request_id, attempt, worker_id, mime, bytes, expires_at) VALUES ($1,$2,$3,$4,$5,$6, clock_timestamp() + make_interval(secs => $7)) RETURNING id, expires_at", [v.tenantId, id, attempt, who, mime, bytes, UPLOAD_TTL_SECONDS]);
    await c.query("INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES ($1,$2,'upload_authorized',NULL,$3)", [v.tenantId, id, JSON.stringify({ upload: r.rows[0].id, worker: who, attempt, mime, bytes })]);
    return r.rows[0] as { id: string; expires_at: Date };
  });
  const key = `tenant/${v.tenantId}/${row.id}`;
  return { upload_id: row.id, key, url: await storage.signPut(key, mime as string, bytes as number), mime, bytes, expires_at: row.expires_at, revocable: false };
}

type UploadRow = { id: string; request_id: string; attempt: number; worker_id: string; mime: string; bytes: string; state: string; declared_sha256: string | null; accepted_key: string | null; seconds: string | null; expired: boolean };
async function uploadFor(c: PoolClient, uploadId: string): Promise<UploadRow> {
  const r = (await c.query("SELECT id, request_id, attempt, worker_id, mime, bytes, state, declared_sha256, accepted_key, seconds, (expires_at <= clock_timestamp()) AS expired FROM worker_uploads WHERE id=$1", [uploadId])).rows[0];
  return r ?? refuse("NOT_FOUND", 404);
}

// The worker says the bytes are there and what they hash to. The server reads them itself, checks size and checksum against that claim, decodes
// the media, and only then records them as accepted, content-addressed under the company. A claim that does not match is refused and the temporary object removed.
export async function registerArtifact(pool: Pool, storage: Storage, v: Verified, identity: unknown, b: { request_id?: unknown; attempt?: unknown; upload_id?: unknown; sha256?: unknown; bytes?: unknown }) {
  const id = uuid(b.request_id, "request_id"), attempt = attemptOf(b.attempt), who = await asIdentity(pool, v, identity), uploadId = uuid(b.upload_id, "upload_id");
  if (typeof b.sha256 !== "string" || !HEX64.test(b.sha256)) return refuse("BAD_REQUEST", 422, "sha256 must be 64 lowercase hex characters");
  const sha = b.sha256, tmp = `tenant/${v.tenantId}/${uploadId}`;
  const up = await withTenant(pool, v.tenantId, async (c) => {
    const u = await uploadFor(c, uploadId);
    if (u.request_id !== id || u.attempt !== attempt || u.worker_id !== who) return refuse("NOT_FOUND", 404);       // an upload belongs to exactly one attempt of one worker
    if (u.state === "accepted") { if (u.declared_sha256 === sha) return { ...u, replay: true }; return refuse("ALREADY_REGISTERED", 409); }
    if (u.state !== "issued") return refuse("UPLOAD_CLOSED", 409);
    if (u.expired) return refuse("UPLOAD_EXPIRED", 409);
    if (Number(b.bytes) !== Number(u.bytes)) return refuse("SIZE_MISMATCH", 422, "The size is not the size that was authorized.");
    const h = await holding(c, who, id, attempt);
    if (!h.owned || h.status !== "running") return refuse("LEASE_LOST", 409);
    if (h.halted) return refuse("INFERENCE_SUSPENDED", 409);
    if (h.cancel_asked) return refuse("CANCEL_REQUESTED", 409);
    return { ...u, replay: false };
  });
  if (up.replay) { await storage.remove(tmp).catch(() => undefined); return { accepted: true, key: up.accepted_key, sha256: sha, replayed: true }; }
  const blobKey = `tenant/${v.tenantId}/blobs/${sha}`;
  const reject = async (reason: string, status = 422) => {
    await storage.remove(tmp).catch(() => undefined);
    await withTenant(pool, v.tenantId, async (c) => { await c.query("UPDATE worker_uploads SET state='rejected', declared_sha256=$2, reject_reason=$3 WHERE id=$1 AND state='issued'", [uploadId, sha, reason]); await c.query("INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES ($1,$2,'artifact_rejected',$3,$4)", [v.tenantId, id, reason, JSON.stringify({ upload: uploadId, worker: who })]); });
    return refuse(reason, status);
  };
  if (!(await storage.verifyAndPromote(tmp, blobKey, { bytes: Number(up.bytes), sha256: sha }))) return reject("ARTIFACT_CHECKSUM_MISMATCH");
  let seconds: number | null = null;
  if (up.mime !== "text/plain") {
    const verdict = await storage.withLocalFile(blobKey, (p) => verifyMedia(p, up.mime));
    if (!verdict.ok) return reject("ARTIFACT_NOT_PLAYABLE");
    seconds = verdict.probe.durationSeconds ?? null;                                  // measured by the server, not claimed by the worker
  }
  // The temporary upload is NOT removed yet. If recording the acceptance fails (the database was cut), the worker's retry must still find the bytes it uploaded; removing them
  // first made the retry fail the checksum and closed the upload for good over a transient fault. It is removed once the acceptance is on record (and by the replay path).
  await withTenant(pool, v.tenantId, async (c) => {
    // The checks at the top were true when they were made; checking the bytes took time. Ask again, in the transaction that records the acceptance, whether this
    // worker still holds this attempt and nobody has asked for a stop, so a result for work that has been cancelled or handed on is never recorded as accepted.
    const h = await holding(c, who, id, attempt);
    if (!h.owned || h.status !== "running") return refuse("LEASE_LOST", 409);
    if (h.halted) return refuse("INFERENCE_SUSPENDED", 409);
    if (h.cancel_asked) return refuse("CANCEL_REQUESTED", 409);
    const r = await c.query("UPDATE worker_uploads SET state='accepted', declared_sha256=$2, accepted_key=$3, accepted_at=clock_timestamp(), seconds=$4 WHERE id=$1 AND state='issued' AND expires_at > clock_timestamp()", [uploadId, sha, blobKey, seconds]);
    if (!r.rowCount) return refuse("UPLOAD_CLOSED", 409);                                // closed by a stop or a sweep while we were checking
    await c.query("INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES ($1,$2,'artifact_accepted',NULL,$3)", [v.tenantId, id, JSON.stringify({ upload: uploadId, worker: who, attempt, sha256: sha, bytes: Number(up.bytes), mime: up.mime })]);
  });
  await storage.remove(tmp).catch(() => undefined);
  return { accepted: true, key: blobKey, sha256: sha, bytes: Number(up.bytes), mime: up.mime, seconds };
}

// Refusing a result is a fact worth keeping: it shows a worker kept working after it should have stopped. It is not a statement that the process stopped.
async function lateRejected(pool: Pool, v: Verified, id: string, who: string, why: string) {
  await withTenant(pool, v.tenantId, (c) => c.query("INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES ($1,$2,'late_result_rejected',NULL,$3)", [v.tenantId, id, JSON.stringify({ worker: who, why })])).catch(() => undefined);
}

export async function settleSuccess(pool: Pool, v: Verified, identity: unknown, b: { request_id?: unknown; attempt?: unknown; upload_id?: unknown }) {
  const id = uuid(b.request_id, "request_id"), attempt = attemptOf(b.attempt), who = await asIdentity(pool, v, identity), uploadId = uuid(b.upload_id, "upload_id");
  const st = await withTenant(pool, v.tenantId, async (c) => {
    const u = await uploadFor(c, uploadId);
    if (u.request_id !== id || u.attempt !== attempt || u.worker_id !== who) return refuse("NOT_FOUND", 404);
    if (u.state !== "accepted" || !u.accepted_key) return refuse("NO_ACCEPTED_ARTIFACT", 409, "Register the artifact first; only an accepted one can settle a request.");
    const r = (await c.query("SELECT status, output_key, output_sha256, lease_owner FROM inference_requests WHERE id=$1", [id])).rows[0];
    return { u, r };
  });
  if (st.r.status === "succeeded") return st.r.output_key === st.u.accepted_key ? { status: "succeeded", replayed: true } : refuse("ALREADY_SETTLED", 409, "This request was settled with a different result.");
  if (["failed", "cancelled", "timed_out", "quarantined"].includes(st.r.status)) { await lateRejected(pool, v, id, who, `request already ${st.r.status}`); return refuse("ALREADY_SETTLED", 409, `This request is already ${st.r.status}.`); }
  const sha = st.u.declared_sha256 as string;
  const done = await settleClaim(pool, v.tenantId, who, { id, attempt }, "succeeded", { sha, bytes: Number(st.u.bytes), key: st.u.accepted_key!, mime: st.u.mime, seconds: st.u.seconds === null ? null : Number(st.u.seconds) });
  if (done === "succeeded") return { status: "succeeded", replayed: false };
  if (done === "failed") return { status: "failed", code: "RIGHTS_NOT_CLEARED" };
  const why = await withTenant(pool, v.tenantId, async (c) => holding(c, who, id, attempt));
  await lateRejected(pool, v, id, who, why.halted ? "company stopped" : why.cancel_asked ? "cancel requested" : "lease lost");
  return refuse(why.halted ? "INFERENCE_SUSPENDED" : why.cancel_asked ? "CANCEL_REQUESTED" : "LEASE_LOST", 409, "The result was not accepted.");
}

export async function settleFailure(pool: Pool, v: Verified, identity: unknown, b: { request_id?: unknown; attempt?: unknown; code?: unknown; message?: unknown }) {
  const id = uuid(b.request_id, "request_id"), attempt = attemptOf(b.attempt), who = await asIdentity(pool, v, identity);
  const code = typeof b.code === "string" && WORKER_FAILURE_CODES.has(b.code) ? b.code : "WORKER_ERROR";           // a worker cannot invent a code the studio would show as meaningful
  const message = typeof b.message === "string" ? b.message.replace(/[^\x20-\x7e]/g, " ").slice(0, 200) : "The worker could not finish this request.";
  const cur = await withTenant(pool, v.tenantId, async (c) => (await c.query("SELECT status, error_code FROM inference_requests WHERE id=$1", [id])).rows[0]);
  if (!cur) return refuse("NOT_FOUND", 404);
  if (cur.status === "failed" && cur.error_code === code) return { status: "failed", replayed: true };
  if (cur.status !== "running") return refuse("ALREADY_SETTLED", 409, `This request is already ${cur.status}.`);
  const done = await settleClaim(pool, v.tenantId, who, { id, attempt }, code === "TIMED_OUT" ? "timed_out" : "failed", { code, message });
  if (!done) return refuse("LEASE_LOST", 409);
  return { status: done, replayed: false };
}

export async function deregisterHttp(pool: Pool, v: Verified, identity: unknown) {
  const who = await asIdentity(pool, v, identity);
  await withTenant(pool, v.tenantId, async (c) => {
    await c.query("UPDATE worker_heartbeats SET superseded_at = clock_timestamp() WHERE worker_id=$1 AND superseded_at IS NULL", [who]);
    await c.query("INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES ($1,NULL,'worker_deregistered',NULL,$2)", [v.tenantId, JSON.stringify({ worker: who })]);
  });
  return { recovered: await recoverLost(pool, v.tenantId) };
}

// Housekeeping: uploads that were authorized and never finished are closed and their temporary objects removed. Nothing accepted is touched.
// "Closed" and "object removed" are two facts, and the second is recorded only when it is true: an upload is retried on every sweep until its removal has
// succeeded (the receipt 'upload_abandoned' is that record) AND the signed PUT address has expired: a removal before then can be undone by a PUT that was already
// in flight, so the object is removed again until a removal has been recorded after the address stopped working (review round 5). A storage outage therefore delays cleanup; it cannot make it forgotten.
export async function sweepUploads(pool: Pool, storage: Storage, tenantId: string, o: { all?: boolean; batch?: number } = {}): Promise<number> {
  await withTenant(pool, tenantId, (c) => c.query(
    "UPDATE worker_uploads SET state='abandoned' WHERE state='issued' AND ($1::boolean OR expires_at <= clock_timestamp() OR request_id IN (SELECT id FROM inference_requests WHERE status <> 'running'))", [o.all === true]));
  // Each sweep takes a bounded batch. Objects that have never failed come first, then the ones whose last failure is oldest, so a few objects that keep failing
  // move to the back and cannot keep newer ones from ever being tried (review round 2).
  const todo = await withTenant(pool, tenantId, async (c) => (await c.query(
    `SELECT u.id, u.request_id FROM worker_uploads u WHERE u.state IN ('abandoned','rejected') AND NOT EXISTS (SELECT 1 FROM inference_receipts r WHERE r.request_id = u.request_id AND r.event = 'upload_abandoned' AND r.detail->>'upload' = u.id::text AND r.created_at >= u.expires_at)
      ORDER BY (SELECT max(f.id) FROM inference_receipts f WHERE f.request_id = u.request_id AND f.event = 'upload_cleanup_failed' AND f.detail->>'upload' = u.id::text) NULLS FIRST, u.issued_at, u.id LIMIT $1`, [Math.max(1, Math.floor(o.batch ?? 200))])).rows);
  let done = 0;
  for (const r of todo) {
    try { await storage.remove(`tenant/${tenantId}/${r.id}`); } catch {
      // Left for a later sweep, and moved behind everything that has not failed. At most one failure receipt per object every five minutes, so a long outage is not a flood.
      await withTenant(pool, tenantId, (c) => c.query(
        `INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail)
         SELECT $1,$2,'upload_cleanup_failed','STORAGE_REMOVE_FAILED',$3 WHERE NOT EXISTS (SELECT 1 FROM inference_receipts f WHERE f.request_id=$2 AND f.event='upload_cleanup_failed' AND f.detail->>'upload'=$4 AND f.created_at > clock_timestamp() - interval '5 minutes')`,
        [tenantId, r.request_id, JSON.stringify({ upload: r.id }), r.id]));
      continue;
    }
    await withTenant(pool, tenantId, (c) => c.query("INSERT INTO inference_receipts(tenant_id, request_id, event, code, detail) VALUES ($1,$2,'upload_abandoned',NULL,$3)", [tenantId, r.request_id, JSON.stringify({ upload: r.id })]));
    done++;
  }
  return done;
}

// The stop, kept as seven separate facts. They are never merged: a request can have the first and nothing else, and the last is never claimed here.
export async function stopReport(pool: Pool, tenantId: string, requestId: string) {
  return withTenant(pool, tenantId, async (c) => {
    const r = (await c.query("SELECT status, cancel_requested_at, cancel_acked_at, cancel_worker_id, termination_report, termination_reported_at, exposure_open, settled_micros, estimate_micros FROM inference_requests WHERE id=$1", [requestId])).rows[0];
    if (!r) return null;
    const q = r.cancel_worker_id ? (await c.query("SELECT quarantined_at FROM worker_heartbeats WHERE worker_id=$1", [r.cancel_worker_id])).rows[0] : undefined;
    // Only a person or a provider counts (confirm_termination()), and only for the attempt that is being stopped: the automatic fence on an earlier, lost attempt of
  // synthetic work says nothing about the process of a later attempt, and it is not a person's or a provider's word at all.
    const evidence = (await c.query("SELECT count(*)::int n FROM termination_evidence e WHERE e.request_id=$1 AND e.kind <> 'synthetic_fenced' AND e.attempt = (SELECT attempts FROM inference_requests WHERE id=$1)", [requestId])).rows[0].n as number;
    const late = (await c.query("SELECT count(*)::int n FROM inference_receipts WHERE request_id=$1 AND event='late_result_rejected'", [requestId])).rows[0].n as number;
    const asked = r.cancel_requested_at !== null || r.status === "cancelled";
    return {
      request_status: r.status as string,
      cancellation_requested: asked,
      cancellation_acknowledged_by_worker: r.cancel_acked_at !== null,
      process_termination: { state: r.termination_report ? "reported_by_worker" : "not_reported", report: r.termination_report as string | null, independently_confirmed: evidence > 0 },
      worker_quarantined: Boolean(q?.quarantined_at),
      late_results_rejected: late,
      financial_reservation: r.exposure_open ? "open_exposure_still_counted" : r.settled_micros !== null ? "reconciled_to_provider_figure" : "nothing_reserved_or_not_applicable",
      provider_spending_stopped: "not_established",
    };
  });
}
