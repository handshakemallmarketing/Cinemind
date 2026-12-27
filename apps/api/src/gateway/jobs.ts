import type pg from "pg";
import type { PoolClient } from "pg";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { Problem } from "../problem";
import { micros, settle } from "./budget";
import { simulated, type Scenario } from "./provider";

// Durable execution for simulated jobs. A worker holds a lease with a fencing token; every
// write it makes is checked against that token, so a worker that was too slow, or was
// restarted and came back, cannot overwrite what the job's new owner did.

export class LeaseLost extends Error { constructor() { super("This worker no longer holds the job"); } }
export class Crash extends Error { constructor(readonly at: string) { super(`Worker stopped after ${at}`); } }

export type Opts = { workerId: string; now: Date; jobId?: string; leaseMs?: number; maxPolls?: number; crashAfter?: "submit" | "poll" | "collect" };
export type Job = { id: string; project_id: string; shot_id: string; take_id: string; spec_id: string; context_id: string; scenario: Scenario; quote_micros: string | null; dispatch_key: string; status: string; attempts: number; max_attempts: number; fence: string; lease_owner: string | null; provider_handle: string | null };
const LEASE_MS = 30_000;
const plus = (d: Date, ms: number) => new Date(d.getTime() + ms);
export const backoffMs = (attempt: number) => Math.min(2 ** attempt, 60) * 1000;

// The provider remembers each dispatch identity. After a crash we ask under the same identity and
// get the same run back, so nothing is submitted or charged twice. Only a failure the provider
// confirmed earns a fresh identity for the retry.
async function latestKey(c: PoolClient, base: string): Promise<{ key: string; next: string; state: string | null }> {
  let n = 0;
  for (;;) {
    const key = n === 0 ? base : `${base}#${n}`;
    const run = await simulated.lookup(c, key);
    if (!run) return { key, next: key, state: null };
    if (run.state !== "failed") return { key, next: key, state: run.state };
    n++;
    const after = n === 0 ? base : `${base}#${n}`;
    if (!(await simulated.lookup(c, after))) return { key, next: after, state: "failed" };
  }
}

async function event(c: PoolClient, jobId: string, kind: string, fence: number | null, detail: object = {}) {
  await c.query("INSERT INTO job_events(tenant_id, job_id, kind, fence, detail) VALUES (current_setting('app.tenant_id')::uuid, $1, $2, $3, $4)", [jobId, kind, fence, JSON.stringify(detail)]);
}

// Every worker write goes through this check.
async function guard(c: PoolClient, j: Job, fence: number, o: Opts, set: string, params: unknown[] = []) {
  const r = await c.query(
    `UPDATE gen_jobs SET ${set} WHERE id=$1 AND fence=$2 AND lease_owner=$3 AND lease_expires_at > $4 AND status IN ('leased','submitted')`,
    [j.id, fence, o.workerId, o.now, ...params]);
  if (!r.rowCount) throw new LeaseLost();
}

// Take the next job that is ready, or one whose worker stopped answering. A job that has
// used all its attempts goes to the dead-letter state instead of running again.
export async function claim(pool: pg.Pool, tenantId: string, o: Opts): Promise<{ job: Job; fence: number } | null> {
  return withTenant(pool, tenantId, async (c) => {
    for (;;) {
      const j = (await c.query(
        `SELECT * FROM gen_jobs WHERE ((status='queued' AND next_attempt_at <= $1) OR (status IN ('leased','submitted') AND lease_expires_at <= $1))
           AND ($2::uuid IS NULL OR id = $2::uuid)
         ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED`, [o.now, o.jobId ?? null])).rows[0] as Job | undefined;
      if (!j) return null;
      const wasRunning = j.status !== "queued";
      if (wasRunning && j.attempts >= j.max_attempts) {
        // Out of attempts and the last worker went silent: nobody knows what the provider did, so the
        // reservation stays open until reconciliation settles it.
        await c.query("UPDATE gen_jobs SET status='dead', lease_owner=NULL, lease_expires_at=NULL, last_error='The worker stopped answering and no attempts were left', finished_at=$2 WHERE id=$1", [j.id, o.now]);
        await event(c, j.id, "dead_lettered", Number(j.fence), { reason: "lease expired with no attempts left", unresolved: true });
        continue;
      }
      const fence = Number(j.fence) + 1;
      await c.query("UPDATE gen_jobs SET status='leased', lease_owner=$2, lease_expires_at=$3, heartbeat_at=$4, fence=$5, attempts=attempts+1 WHERE id=$1", [j.id, o.workerId, plus(o.now, o.leaseMs ?? LEASE_MS), o.now, fence]);
      await event(c, j.id, wasRunning ? "reclaimed" : "claimed", fence, { worker: o.workerId, attempt: j.attempts + 1 });
      return { job: { ...j, attempts: j.attempts + 1 }, fence };
    }
  });
}

export async function heartbeat(pool: pg.Pool, tenantId: string, j: Job, fence: number, o: Opts) {
  await withTenant(pool, tenantId, async (c) => {
    await guard(c, j, fence, o, "lease_expires_at=$5, heartbeat_at=$4", [plus(o.now, o.leaseMs ?? LEASE_MS)]);
    await event(c, j.id, "heartbeat", fence);
  });
}

async function fail(pool: pg.Pool, tenantId: string, j: Job, fence: number, o: Opts, reason: string, outcomeKnown: boolean) {
  await withTenant(pool, tenantId, async (c) => {
    const last = j.attempts >= j.max_attempts;
    if (!last) {
      await guard(c, j, fence, o, "status='queued', lease_owner=NULL, lease_expires_at=NULL, next_attempt_at=$5, last_error=$6", [plus(o.now, backoffMs(j.attempts)), reason]);
      await event(c, j.id, "retry_scheduled", fence, { reason, attempt: j.attempts, of: j.max_attempts });
    } else {
      await guard(c, j, fence, o, "status='dead', lease_owner=NULL, lease_expires_at=NULL, last_error=$5, finished_at=$4", [reason]);
      // A failure the provider confirmed costs nothing. An answer we never got keeps the reservation open.
      if (outcomeKnown) await settle(c, j.id, 0);
      await event(c, j.id, "dead_lettered", fence, { reason, unresolved: !outcomeKnown });
    }
  });
}

// Run one claimed job as far as it goes. A thrown Crash leaves the job exactly where a killed
// process would: leased, with whatever the provider already did still on the provider's side.
export async function execute(pool: pg.Pool, tenantId: string, claimed: { job: Job; fence: number }, o: Opts): Promise<string> {
  const { job: j, fence } = claimed;
  const spec = (await withTenant(pool, tenantId, (c) => c.query("SELECT spec_hash, spec FROM shot_specs WHERE id=$1", [j.spec_id]))).rows[0];
  const durationFrames = Number(spec.spec.duration.frames);
  const ok = simulated.validate({ durationFrames });
  if (!ok.ok) {
    await withTenant(pool, tenantId, async (c) => {
      await guard(c, j, fence, o, "status='failed', lease_owner=NULL, lease_expires_at=NULL, last_error=$5, finished_at=$4", [ok.problems.join("; ")]);
      await settle(c, j.id, 0); await event(c, j.id, "failed", fence, { problems: ok.problems });
    });
    return "failed";
  }
  // The provider answers in its own transaction, as a separate service would.
  // The lease is checked in the same transaction, holding the job's row, so a worker that lost its
  // lease or was cancelled cannot start provider work, and a cancel waits for a submission in progress.
  const run = await withTenant(pool, tenantId, async (c) => {
    const held = await c.query(
      "SELECT 1 FROM gen_jobs WHERE id=$1 AND fence=$2 AND lease_owner=$3 AND lease_expires_at > $4 AND status IN ('leased','submitted') FOR UPDATE", [j.id, fence, o.workerId, o.now]);
    if (!held.rowCount) throw new LeaseLost();
    const k = await latestKey(c, j.dispatch_key);
    return simulated.submit(c, { dispatchKey: k.state === "failed" ? k.next : k.key, specHash: spec.spec_hash, durationFrames, scenario: j.scenario, attempt: j.attempts });
  });
  if (o.crashAfter === "submit") throw new Crash("submit");
  await withTenant(pool, tenantId, async (c) => {
    await guard(c, j, fence, o, "status='submitted', provider_handle=$5", [run.handle]);
    await event(c, j.id, "submitted", fence, { provider: "simulated", handle_is_dispatch_key: true });
  });
  if (j.scenario === "lose_result") { await fail(pool, tenantId, j, fence, o, "The provider did not answer", false); return "retry_or_dead"; }

  let state = run.state as string, outputHash: string | null = null;
  for (let i = 0; i < (o.maxPolls ?? 6) && !["succeeded", "failed", "cancelled"].includes(state); i++) {
    const r = await withTenant(pool, tenantId, (c) => simulated.poll(c, run.handle));
    state = r.state; outputHash = r.outputHash;
    if (o.crashAfter === "poll") throw new Crash("poll");
    if (!["succeeded", "failed", "cancelled"].includes(state)) await heartbeat(pool, tenantId, j, fence, { ...o, now: plus(o.now, 1000 * (i + 1)) }).catch((e) => { throw e; });
  }
  if (state === "succeeded") {
    await withTenant(pool, tenantId, async (c) => {
      await guard(c, j, fence, o, "status='succeeded', lease_owner=NULL, lease_expires_at=NULL, finished_at=$4");
      const out = await simulated.collect(c, run.handle, { specHash: spec.spec_hash, durationFrames });
      await c.query("INSERT INTO job_outputs(tenant_id, job_id, take_id, simulated, output_hash, descriptor) VALUES (current_setting('app.tenant_id')::uuid, $1, $2, true, $3, $4)", [j.id, j.take_id, out.outputHash, JSON.stringify(out.descriptor)]);
      await settle(c, j.id, j.quote_micros === null ? 0 : micros(j.quote_micros, "Quote"));
      await event(c, j.id, "succeeded", fence, { output_hash: out.outputHash, simulated: true });
    });
    if (o.crashAfter === "collect") throw new Crash("collect");
    return "succeeded";
  }
  if (state === "failed") { await fail(pool, tenantId, j, fence, o, "The simulated provider reported a failure", true); return "retry_or_dead"; }
  await fail(pool, tenantId, j, fence, o, "The provider did not finish in time", false);
  return "retry_or_dead";
}

// One pass for one tenant: claim a job and run it.
export async function runOnce(pool: pg.Pool, tenantId: string, o: Opts) {
  const claimed = await claim(pool, tenantId, o);
  return claimed ? { job_id: claimed.job.id, result: await execute(pool, tenantId, claimed, o) } : null;
}

// Settle a dead job whose outcome was never learned, by asking the provider what it did for that dispatch identity.
export async function reconcile(c: PoolClient, jobId: string, now: Date): Promise<{ resolved: boolean; state: string }> {
  const j = (await c.query("SELECT * FROM gen_jobs WHERE id=$1 FOR UPDATE", [jobId])).rows[0] as Job | undefined;
  if (!j) throw new Problem(404, "NOT_FOUND", "Job not found");
  if (j.status !== "dead") throw new Problem(409, "NOT_DEAD", "Only a dead-lettered job needs reconciling");
  const settled = (await c.query("SELECT 1 FROM spend_entries WHERE job_id=$1 AND kind IN ('charge','release')", [jobId])).rowCount;
  if (settled) return { resolved: true, state: "already settled" };
  const key = (await latestKey(c, j.dispatch_key)).key;
  let run = await simulated.lookup(c, key);
  for (let i = 0; run && !["succeeded", "failed", "cancelled"].includes(run.state) && i < 6; i++) run = await simulated.poll(c, key);
  if (!run || !["succeeded", "failed", "cancelled"].includes(run.state)) return { resolved: false, state: run?.state ?? "unknown" };
  if (run.state === "succeeded") {
    const spec = (await c.query("SELECT spec_hash, spec FROM shot_specs WHERE id=$1", [j.spec_id])).rows[0];
    const out = await simulated.collect(c, key, { specHash: spec.spec_hash, durationFrames: Number(spec.spec.duration.frames) });
    await c.query("UPDATE gen_jobs SET status='succeeded', finished_at=$2, last_error=NULL WHERE id=$1", [jobId, now]);
    await c.query("INSERT INTO job_outputs(tenant_id, job_id, take_id, simulated, output_hash, descriptor) VALUES (current_setting('app.tenant_id')::uuid, $1, $2, true, $3, $4)", [jobId, j.take_id, out.outputHash, JSON.stringify(out.descriptor)]);
    await settle(c, jobId, j.quote_micros === null ? 0 : micros(j.quote_micros, "Quote"));
    await event(c, jobId, "reconciled", Number(j.fence), { provider_state: "succeeded", output_hash: out.outputHash });
  } else {
    await c.query("UPDATE gen_jobs SET status='failed', finished_at=$2 WHERE id=$1", [jobId, now]);
    await settle(c, jobId, 0);
    await event(c, jobId, "reconciled", Number(j.fence), { provider_state: run.state });
  }
  return { resolved: true, state: run.state };
}

export async function cancel(c: PoolClient, jobId: string, now: Date) {
  const j = (await c.query("SELECT * FROM gen_jobs WHERE id=$1 FOR UPDATE", [jobId])).rows[0] as Job | undefined;
  if (!j) throw new Problem(404, "NOT_FOUND", "Job not found");
  if (!["queued", "leased", "submitted"].includes(j.status)) throw new Problem(409, "NOT_CANCELLABLE", `A ${j.status} job cannot be cancelled`);
  // A worker may have stopped after the provider accepted the work but before the handle was saved,
  // so the provider is asked under the job's dispatch identity whether or not a handle is on record.
  const latest = await latestKey(c, j.dispatch_key);
  if (latest.state) {
    const run = await simulated.lookup(c, latest.key);
    if (run?.state === "succeeded") throw new Problem(409, "TOO_LATE", "The provider already finished this job", "Wait for the result to be recorded; if that never happens, reconcile it after it is dead-lettered.");
    await simulated.cancel(c, latest.key);
  }
  // Raising the fence cuts off a worker that is still holding the job.
  await c.query("UPDATE gen_jobs SET status='cancelled', lease_owner=NULL, lease_expires_at=NULL, fence=fence+1, finished_at=$2 WHERE id=$1", [jobId, now]);
  await settle(c, jobId, 0);
  await event(c, jobId, "cancelled", Number(j.fence) + 1);
}
