// CM-OSS-001 OSS-02a: pure process-local fleet simulation. No infrastructure SDK,
// endpoint, credential, real meter, clock, database or production registration.
// All costs below are hypothetical; they never touch the application spend ledger.
type State = "reserved" | "provisioning" | "running" | "stop_pending" | "unknown" | "settled";
type RecordState = { key: string; forecast: number; state: State; fence: number; worker: string | null; deadline: number | null; actual: number | null };
const workerIds = ["fixture-worker-a", "fixture-worker-b"];
const safe = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const stop = (code: string): never => { throw new Error(code); };

export class FleetFixture {
  #jobs = new Map<string, RecordState>();
  #now = 0;
  readonly hypotheticalCapMicros: number;
  constructor(cap: number) {
    if (!safe(cap) || cap > 50_000_000) stop("FIXTURE_CAP");
    this.hypotheticalCapMicros = cap;
  }
  #get(key: string) { return this.#jobs.get(key) ?? stop("UNKNOWN_FIXTURE_JOB"); }
  #view(j: RecordState) { return Object.freeze({ ...j, simulated: true as const, live: false as const }); }
  exposure() {
    let reserved = 0n, settled = 0n;
    for (const j of this.#jobs.values()) {
      if (j.actual !== null) settled += BigInt(j.actual);
      else reserved += BigInt(j.forecast);
    }
    const unknown = Array.from(this.#jobs.values()).some(j => j.state === "unknown");
    return Object.freeze({ reserved, settled, unknown, paused: unknown || reserved + settled > BigInt(this.hypotheticalCapMicros), actualChargeMicros: 0 as const });
  }
  reserve(key: string, quote: unknown) {
    if (typeof key !== "string" || !/^fixture-job-[1-9][0-9]{0,2}$/.test(key)) stop("FIXTURE_KEY");
    if (!safe(quote) || quote === 0) return stop("COST_UNKNOWN");
    const old = this.#jobs.get(key);
    if (old) {
      if (old.forecast !== quote) stop("DISPATCH_CONFLICT");
      return this.#view(old);
    }
    const e = this.exposure();
    if (e.paused || e.reserved + e.settled + BigInt(quote) > BigInt(this.hypotheticalCapMicros)) stop("CAP_OR_UNKNOWN");
    if (this.#jobs.size >= 128) stop("FIXTURE_LIMIT");
    const j: RecordState = { key, forecast: quote, state: "reserved", fence: 0, worker: null, deadline: null, actual: null };
    this.#jobs.set(key, j);
    return this.#view(j);
  }
  // Advance a controlled, explicit logical clock. Lease loss after a provisioning
  // intent is UNKNOWN: do not create a fresh instance or release its forecast.
  tick(now: number) {
    if (!safe(now) || now < this.#now) stop("FIXTURE_CLOCK");
    this.#now = now;
    for (const j of this.#jobs.values()) {
      if (j.deadline !== null && j.deadline <= this.#now && ["provisioning", "running", "stop_pending"].includes(j.state)) {
        j.state = "unknown"; j.worker = null; j.deadline = null;
      }
    }
  }
  claim(key: string, worker: string, ttl: number) {
    const j = this.#get(key);
    if (!workerIds.includes(worker) || !safe(ttl) || ttl < 1 || ttl > 60 || !safe(this.#now + ttl)) stop("FIXTURE_LEASE");
    // Same worker's repeated request is idempotent; no second provisioning.
    if (j.state === "provisioning" && j.worker === worker) return this.#view(j);
    if (this.exposure().paused || j.state !== "reserved") stop("CLAIM_REFUSED");
    j.state = "provisioning"; j.fence++; j.worker = worker; j.deadline = this.#now + ttl;
    return this.#view(j);
  }
  #guard(j: RecordState, worker: string, fence: number) {
    if (j.worker !== worker || j.fence !== fence || j.deadline === null || this.#now >= j.deadline) stop("STALE_FENCE");
  }
  started(key: string, worker: string, fence: number) {
    const j = this.#get(key); this.#guard(j, worker, fence);
    if (j.state === "running") return this.#view(j);
    if (j.state !== "provisioning") stop("START_REFUSED");
    j.state = "running"; return this.#view(j);
  }
  heartbeat(key: string, worker: string, fence: number, ttl: number) {
    const j = this.#get(key); this.#guard(j, worker, fence);
    if (j.state !== "running" && j.state !== "provisioning") stop("HEARTBEAT_REFUSED");
    if (!safe(ttl) || ttl < 1 || ttl > 60 || !safe(this.#now + ttl)) stop("FIXTURE_LEASE");
    j.deadline = this.#now + ttl; return this.#view(j);
  }
  cancel(key: string) {
    const j = this.#get(key);
    if (j.state === "reserved") { j.state = "settled"; j.actual = 0; }
    else if (j.state === "provisioning" || j.state === "running") j.state = "stop_pending";
    // stop_pending / unknown stay exposed until simulated independent receipt.
    return this.#view(j);
  }
  // Synthetic independent receipt fixture. In a production adapter this must be
  // authenticated, bound to provider instance/invoice and verified by reconciliation.
  reconcile(key: string, receipt: unknown) {
    const j = this.#get(key);
    if (typeof receipt !== "object" || receipt === null || Object.getPrototypeOf(receipt) !== Object.prototype ||
        Reflect.ownKeys(receipt).length !== 3 ||
        !["kind", "jobKey", "hypotheticalActualMicros"].every(k => {
          const d = Object.getOwnPropertyDescriptor(receipt, k); return d !== undefined && "value" in d;
        })) return stop("RECEIPT_REQUIRED");
    const r = receipt as Record<string, unknown>;
    if (r.kind !== "fixture-stop-receipt" || r.jobKey !== key || !safe(r.hypotheticalActualMicros)) return stop("RECEIPT_REQUIRED");
    if (j.state === "settled") {
      if (j.actual !== r.hypotheticalActualMicros) stop("RECEIPT_CONFLICT");
      return this.#view(j);
    }
    if (j.state !== "unknown" && j.state !== "stop_pending") stop("STOP_NOT_CONFIRMED");
    j.actual = r.hypotheticalActualMicros; j.state = "settled"; j.worker = null; j.deadline = null;
    return this.#view(j);
  }
}
