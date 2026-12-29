import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import type { Pool } from "pg";
import type { Storage } from "../storage";
import { escalateCancellations, recoverLost } from "./gateway";
import { sweepUploads } from "./worker-jobs";

// CM-009A: the two jobs that keep the worker door honest, run by the application itself and not by anything new on Railway or Cloudflare.
//   sweep_uploads            closes uploads that were authorized and never finished, and removes their temporary objects
//   escalate_cancellations   a stop nobody acknowledged: cancel it, keep its money counted, put the worker out of service; and work whose worker was lost
//                            (lease over, or the worker gone) is recovered here too, so a replacement can take it without anyone calling anything by hand
// Every API process runs this supervisor; the database decides which one works. A job holds a short lease that its holder keeps extending; a holder that
// dies simply stops extending it and another process takes over, and that is written down. Nothing here talks to a person: a job that keeps failing or has
// not succeeded in too long shows up as an alert on the health answer and in the log, which is as far as it can go without a new service.
export type JobName = "sweep_uploads" | "escalate_cancellations";
export const JOBS: JobName[] = ["sweep_uploads", "escalate_cancellations"];
export const DEFAULT_INTERVAL_SECONDS: Record<JobName, number> = { sweep_uploads: 60, escalate_cancellations: 15 };
export const MAX_BACKOFF_SECONDS = 600;
export const ALERT_AFTER_FAILURES = 3;

const clean = (e: unknown) => String((e as Error)?.message ?? e).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>").replace(/[^\x20-\x7e]/g, " ").slice(0, 200);
export type Options = { holder?: string; intervals?: Partial<Record<JobName, number>>; graceSeconds?: number; leaseSeconds?: number; tickMs?: number; perCompanyMs?: number; log?: (line: Record<string, unknown>) => void;
  // for tests only: lets a run be interrupted between two steps
  beforeCompany?: (job: JobName, index: number) => Promise<void> | void };

export class Housekeeping {
  readonly holder: string;
  private timer: NodeJS.Timeout | null = null;
  private inflight = new Set<Promise<unknown>>();
  private stopping = false;
  constructor(private pool: Pool, private storage: Storage | undefined, private o: Options = {}) { this.holder = o.holder ?? `${hostname()}:${process.pid}:${randomBytes(3).toString("hex")}`; }
  private log = (line: Record<string, unknown>) => (this.o.log ?? ((l) => console.log(JSON.stringify({ component: "housekeeping", ...l }))))(line);
  private interval = (j: JobName) => Math.min(3600, Math.max(5, Math.floor(this.o.intervals?.[j] ?? DEFAULT_INTERVAL_SECONDS[j])));

  // Makes the two rows exist and keeps their interval current. Never resets a lease or a next-run time that another process is relying on.
  async prepare(): Promise<void> {
    for (const j of JOBS) await this.pool.query("INSERT INTO housekeeping_jobs(job, interval_seconds) VALUES ($1,$2) ON CONFLICT (job) DO UPDATE SET interval_seconds = EXCLUDED.interval_seconds", [j, this.interval(j)]);
  }

  start(): void {
    if (this.timer) return;
    this.stopping = false;
    const tick = () => { if (!this.stopping) this.track(this.runDue().catch((e) => this.log({ level: "error", event: "tick_failed", error: clean(e) }))); };
    this.track(this.prepare().then(tick).catch((e) => this.log({ level: "error", event: "prepare_failed", error: clean(e) })));
    this.timer = setInterval(tick, this.o.tickMs ?? 1000); this.timer.unref();
  }
  // Stops taking new runs, lets a run in progress finish its current company, and hands the lease back.
  async stop(): Promise<void> { this.stopping = true; if (this.timer) clearInterval(this.timer); this.timer = null; await Promise.allSettled([...this.inflight]); }
  private track<T>(p: Promise<T>) { this.inflight.add(p); p.finally(() => this.inflight.delete(p)); return p; }

  async runDue(): Promise<Array<{ job: JobName; ran: boolean; outcome?: string }>> {
    const out = [];
    for (const j of JOBS) { if (this.stopping) break; out.push(await this.runJob(j)); }
    return out;
  }

  private async acquire(job: JobName): Promise<{ takeover: boolean } | null> {
    const lease = this.o.leaseSeconds ?? 30;
    const r = await this.pool.query(
      `WITH prev AS (SELECT job, lease_holder FROM housekeeping_jobs WHERE job=$1 FOR UPDATE)
       UPDATE housekeeping_jobs h SET lease_holder=$2, lease_until=clock_timestamp() + make_interval(secs => $3), last_started_at=clock_timestamp()
       FROM prev WHERE h.job = prev.job AND h.next_run_at <= clock_timestamp() AND (h.lease_until IS NULL OR h.lease_until <= clock_timestamp())
       RETURNING (prev.lease_holder IS NOT NULL) AS takeover`, [job, this.holder, lease]);
    return r.rowCount ? { takeover: r.rows[0].takeover as boolean } : null;
  }
  private async extend(job: JobName): Promise<boolean> {
    const r = await this.pool.query("UPDATE housekeeping_jobs SET lease_until = clock_timestamp() + make_interval(secs => $3) WHERE job=$1 AND lease_holder=$2", [job, this.holder, this.o.leaseSeconds ?? 30]);
    return r.rowCount === 1;
  }

  async runJob(job: JobName): Promise<{ job: JobName; ran: boolean; outcome?: string }> {
    const got = await this.acquire(job);
    if (!got) return { job, ran: false };
    if (got.takeover) await this.pool.query("UPDATE housekeeping_runs SET outcome='abandoned', finished_at=clock_timestamp() WHERE job=$1 AND outcome='running'", [job]);
    const run = (await this.pool.query("INSERT INTO housekeeping_runs(job, holder, takeover) VALUES ($1,$2,$3) RETURNING id", [job, this.holder, got.takeover])).rows[0].id as string;
    const t0 = Date.now(); let visited = 0, failed = 0, handled = 0, lost = false; let firstError = "";
    try {
      const ids = (await this.pool.query("SELECT housekeeping_tenants() AS id")).rows.map((r) => r.id as string);
      for (const tid of ids) {
        if (this.stopping) break;
        if (!(await this.extend(job))) { lost = true; break; }                   // someone else holds it now: stop, do not do the same work twice
        const index = visited++;
        try { handled += await this.guarded(tid, job, index); }
        catch (e) { failed++; firstError ||= clean(e); }                           // one company's trouble never stops the others
      }
    } catch (e) { failed++; firstError ||= clean(e); }
    const outcome = lost ? "abandoned" : failed ? "failed" : "ok", ms = Date.now() - t0;
    await this.pool.query("UPDATE housekeeping_runs SET outcome=$2, finished_at=clock_timestamp(), companies_visited=$3, companies_failed=$4, items_handled=$5, error=$6 WHERE id=$1", [run, outcome, visited, failed, handled, firstError || null]);
    if (!lost) {
      // Only the current holder writes the result. After a success the next run is one interval away; after a failure it backs off, up to ten minutes.
      await this.pool.query(
        `UPDATE housekeeping_jobs SET lease_holder=NULL, lease_until=NULL, last_duration_ms=$3::int,
           last_success_at = CASE WHEN $4::boolean THEN clock_timestamp() ELSE last_success_at END, last_failure_at = CASE WHEN $4::boolean THEN last_failure_at ELSE clock_timestamp() END,
           consecutive_failures = CASE WHEN $4::boolean THEN 0 ELSE consecutive_failures + 1 END, last_error = CASE WHEN $4::boolean THEN NULL ELSE $5::text END,
           next_run_at = clock_timestamp() + make_interval(secs => CASE WHEN $4::boolean THEN interval_seconds ELSE least($6::int, interval_seconds * power(2, least(consecutive_failures + 1, 10))) END)
         WHERE job=$1 AND lease_holder=$2`, [job, this.holder, ms, outcome === "ok", firstError || null, MAX_BACKOFF_SECONDS]);
    }
    if (outcome !== "ok") this.log({ level: "warn", event: "run_" + outcome, job, companies_visited: visited, companies_failed: failed, error: firstError });
    const v = await housekeepingStatus(this.pool).catch(() => null);
    if (v?.jobs.find((x) => x.job === job)?.alert) this.log({ level: "error", event: "alert", job, why: "failing or overdue" });
    return { job, ran: true, outcome };
  }

  // One company's work runs through a pool that is limited to this run: its database statements and lock waits time out at the company limit, and once the limit has
  // passed it can start nothing new. A company stuck behind a lock therefore gives its connection back and cannot resume later; the others carry on.
  private async guarded<T>(tenantId: string, job: JobName, index: number): Promise<number> {
    const ms = this.o.perCompanyMs ?? 30_000; const g = limitedPool(this.pool, ms);
    let t: NodeJS.Timeout;
    try {
      return await Promise.race([
        (async () => { await this.o.beforeCompany?.(job, index); return this.one(job, tenantId, g.pool); })(),
        new Promise<number>((_, rej) => { t = setTimeout(() => { g.close(); rej(new Error("took too long")); }, ms); }),
      ]);
    } finally { clearTimeout(t!); g.close(); }
  }
  private async one(job: JobName, tenantId: string, pool: Pool): Promise<number> {
    if (job === "sweep_uploads") { if (!this.storage) throw new Error("no storage to sweep"); return sweepUploads(pool, this.storage, tenantId); }
    const recovered = await recoverLost(pool, tenantId);
    return recovered + (await escalateCancellations(pool, tenantId, this.o.graceSeconds ?? 60)).cancelled;
  }
}

// A view of the pool for ONE run. Every connection it hands out has statement and lock timeouts set to the run's limit (and cleared again before it goes back to the
// pool), and after close() it hands out nothing. It cannot stop a storage call already under way; it does stop everything that touches the database.
export function limitedPool(pool: Pool, ms: number): { pool: Pool; close: () => void } {
  let closed = false;
  const refuse = () => new Error("this run has ended and may not start anything new");
  const wrapped = {
    async connect() {
      if (closed) throw refuse();
      const c = await pool.connect();
      try { await c.query("SELECT set_config('statement_timeout', $1, false), set_config('lock_timeout', $1, false)", [String(Math.max(1, Math.floor(ms)))]); } catch (e) { c.release(true); throw e; }
      const release = c.release.bind(c);
      (c as { release: (err?: boolean | Error) => void }).release = (err?: boolean | Error) => {
        c.query("RESET statement_timeout; RESET lock_timeout").then(() => release(err), () => release(true));
      };
      if (closed) { c.release(true); throw refuse(); }
      return c;
    },
    async query(...a: unknown[]) { if (closed) throw refuse(); return (pool.query as (...x: unknown[]) => unknown)(...a); },
  };
  return { pool: wrapped as unknown as Pool, close: () => { closed = true; } };
}

export type JobStatus = { job: JobName; interval_seconds: number; last_success_at: Date | null; last_failure_at: Date | null; seconds_since_success: number | null; consecutive_failures: number; last_duration_ms: number | null; last_error: string | null; running: boolean; overdue: boolean; alert: boolean };
// Never claims health it cannot show: no row, or no success yet after the grace allowed, is not "ok".
export async function housekeepingStatus(pool: Pool): Promise<{ verdict: "ok" | "failing" | "overdue" | "not_running"; jobs: JobStatus[] }> {
  const rows = (await pool.query(`SELECT job, interval_seconds, last_success_at, last_failure_at, consecutive_failures, last_duration_ms, last_error, (lease_until IS NOT NULL AND lease_until > clock_timestamp()) AS running,
    extract(epoch from (clock_timestamp() - coalesce(last_success_at, (SELECT min(started_at) FROM housekeeping_runs r WHERE r.job = h.job), next_run_at)))::int AS quiet FROM housekeeping_jobs h ORDER BY job`)).rows;
  const jobs: JobStatus[] = rows.map((r) => {
    const quiet = r.quiet as number, interval = r.interval_seconds as number;
    const overdue = quiet > interval * 3 + MAX_BACKOFF_SECONDS * (r.consecutive_failures > 0 ? 1 : 0) + 30;
    return { job: r.job, interval_seconds: interval, last_success_at: r.last_success_at, last_failure_at: r.last_failure_at, seconds_since_success: r.last_success_at ? quiet : null, consecutive_failures: r.consecutive_failures, last_duration_ms: r.last_duration_ms, last_error: r.last_error, running: r.running, overdue, alert: r.consecutive_failures >= ALERT_AFTER_FAILURES || overdue };
  });
  const verdict = jobs.length < JOBS.length ? "not_running" : jobs.some((j) => j.consecutive_failures >= ALERT_AFTER_FAILURES) ? "failing" : jobs.some((j) => j.overdue) ? "overdue" : "ok";
  return { verdict, jobs };
}
