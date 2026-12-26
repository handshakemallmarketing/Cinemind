// Runs drafts and suggestions behind the reply, inside this server process. It is not a durable queue: a restart loses what was
// waiting or running, and the 15-minute stop in the drafting and suggesting code gives the held money back.
// Why a cap: a real writer is slow, and a burst of presses should not open an unbounded number of calls at once.
export class JobRunner {
  private running = 0;
  private waitingRuns: Array<() => Promise<void>> = [];
  private closed = false;
  private idleWaiters: Array<() => void> = [];
  private inFlight = new Set<Promise<void>>();
  private cap: number;
  private drainMs: number;
  constructor(o: { cap?: number; drainMs?: number } = {}) { this.cap = o.cap ?? 2; this.drainMs = o.drainMs ?? 10_000; }

  submit(run: () => Promise<void>): void {
    if (this.closed) return;
    this.waitingRuns.push(run);
    this.pump();
  }
  active() { return this.running; }
  waiting() { return this.waitingRuns.length; }
  idle(): Promise<void> {
    if (this.running === 0 && this.waitingRuns.length === 0) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }
  // Stops taking work, forgets what is waiting (those jobs stay queued in the database), and gives running ones a short time to finish.
  async close(): Promise<void> {
    this.closed = true;
    this.waitingRuns = [];
    const running = Promise.allSettled([...this.inFlight]);
    await Promise.race([running, new Promise((r) => setTimeout(r, this.drainMs).unref())]);
    this.release();
  }

  private pump() {
    while (!this.closed && this.running < this.cap && this.waitingRuns.length) {
      const run = this.waitingRuns.shift()!;
      this.running++;
      const job = (async () => {
        try { await run(); }
        // The reason is never printed: a job's error can carry the person's text.
        catch { console.error("A background run stopped with an error."); }
      })();
      const p: Promise<void> = job.finally(() => { this.running--; this.inFlight.delete(p); this.pump(); this.release(); });
      this.inFlight.add(p);
    }
  }
  private release() {
    if (this.running === 0 && this.waitingRuns.length === 0) { const w = this.idleWaiters; this.idleWaiters = []; for (const r of w) r(); }
  }
}
