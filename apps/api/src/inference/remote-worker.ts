import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { runSynthetic, SyntheticFailure, type SyntheticKind } from "./synthetic-provider";
import type { Outcome, Termination } from "./supervised-run";

// CM-009: the worker that runs OUTSIDE the private network. It holds one short-lived token and nothing else: no database address, no database
// password, no storage account key. It asks the API for work, does it, hands bytes to a one-use upload address the API issued, and reports. Anything
// the API refuses ends the work: a 401 means "stop everything, you are no longer trusted", a 409 means "this attempt is no longer yours". The worker
// does not retry its way past a refusal. This file must never import a database client; a test reads this file to make sure.
export type Post = (path: string, body: Record<string, unknown>) => Promise<{ status: number; body: Record<string, any> }>;
export type PutObject = (url: string, bytes: Buffer, mime: string) => Promise<void>;
export type WorkerEnd = "idle" | "delivered" | "failed" | "stopped_untrusted" | "lost_attempt" | "cancelled";
export type Result = { end: WorkerEnd; requestId?: string; detail?: string; termination?: Termination };
export type Job = { request_id: string; attempt: number; kind: string; request_hash: string; payload: Record<string, unknown> };
// Runs the job somewhere the worker can stop it. `poll` renews the lease and returns a Result when the work must stop. Without one, the work runs in this process.
export type Execute = (job: Job, poll: () => Promise<Result | null>) => Promise<Outcome<Result>>;

export class RemoteWorker {
  identity = "";
  // Set when the control plane refuses this worker's heartbeat. From then on nothing more is claimed, renewed, uploaded or settled, including by a job already in progress.
  private distrusted = false;
  private seq: number;
  constructor(private o: { post: Post; put: PutObject; vramGb: number; kinds: string[]; scenario?: "ok" | "fail" | "slow"; sleep?: (ms: number) => Promise<void>; workDir?: string; seqStart?: number; execute?: Execute }) { this.seq = o.seqStart ?? 0; }
  // One call at a time. Call numbers must reach the server in the order they were taken, or an honest call would be refused as a replay.
  private chain: Promise<unknown> = Promise.resolve();
  private call = (path: string, body: Record<string, unknown> = {}) => { const run = this.chain.then(() => this.o.post(path, { ...body, identity: this.identity, seq: ++this.seq })); this.chain = run.catch(() => undefined); return run; };
  // The worker's pulse. "error" is a network problem, not a verdict.
  async pulse(): Promise<"alive" | "superseded" | "untrusted" | "error"> {
    const r = await this.call("heartbeat");
    if (r.status === 401 || r.status === 403) { this.distrusted = true; return "untrusted"; }
    if (r.status !== 200) return "error";
    return r.body.alive === true ? "alive" : "superseded";
  }

  async start(): Promise<void> {
    const r = await this.chain.then(() => this.o.post("register", { seq: ++this.seq }));
    if (r.status === 401 || r.status === 403) throw Object.assign(new Error("not accepted"), { untrusted: true });
    if (r.status !== 200) throw new Error("not accepted");
    this.identity = r.body.identity;
    const c = await this.call("capabilities", { vram_gb: this.o.vramGb, kinds: this.o.kinds });
    if (c.status !== 200) throw new Error("capabilities refused");
  }

  async runOnce(): Promise<Result> {
    if (this.distrusted) return { end: "stopped_untrusted" };
    const got = await this.call("claim");
    if (got.status === 401 || got.status === 403) return { end: "stopped_untrusted" };
    if (got.status !== 200 || !got.body.job) return { end: "idle" };
    const job = got.body.job as { request_id: string; attempt: number; kind: string; request_hash: string; payload: Record<string, unknown> };
    const ref = { request_id: job.request_id, attempt: job.attempt };
    // Every progress report is a lease renewal and also the way a stop reaches this process. Any refusal ends the work at once.
    const check = async (pct?: number, deferAck = false): Promise<Result | null> => {
      if (this.distrusted) return { end: "stopped_untrusted", requestId: job.request_id };
      const r = await this.call("renew", { ...ref, progress: pct });
      if (r.status === 0) return null;                                  // the network blinked: keep going; the server will say if the lease was lost
      if (r.status === 401 || r.status === 403) return { end: "stopped_untrusted", requestId: job.request_id };
      if (r.status === 409 && r.body.code === "CANCELLED") return { end: "cancelled", requestId: job.request_id };
      if (r.status === 409) return { end: "lost_attempt", requestId: job.request_id };
      if (r.status === 200 && r.body.cancel_requested) { if (deferAck) return { end: "cancelled", requestId: job.request_id, detail: "ack_needed" }; await this.call("cancel-ack", ref); return { end: "cancelled", requestId: job.request_id }; }
      return r.status === 200 ? null : { end: "lost_attempt", requestId: job.request_id };
    };
    try {
      if (this.o.execute) {
        const r = await this.o.execute(job, () => check(undefined, true));
        if ("stopped" in r) {
          // The work process is down (or could not be brought down). Say what happened to it, in the one way the API accepts, before anything else.
          const stop = r.stopped, why = r.termination;
          if (stop.end === "cancelled") { if (stop.detail === "ack_needed") await this.call("cancel-ack", { ...ref, termination: why }); else await this.call("termination", { request_id: job.request_id, termination: why }); }
          return { ...stop, termination: why };
        }
        if ("failed" in r) { await this.call("fail", { ...ref, code: r.failed.code, message: r.failed.message }); return { end: "failed", requestId: job.request_id }; }
        return await this.deliver(job, ref, r.done);
      }
      const out = await runSynthetic({ requestId: job.request_id, requestHash: job.request_hash, kind: job.kind as SyntheticKind, payload: job.payload, scenario: this.o.scenario ?? "ok" },
        async (pct) => { const stop = await check(pct); if (stop) throw stop; }, this.o.sleep ?? (async () => undefined));
      return await this.deliver(job, ref, out);
    } catch (e) {
      if (e && typeof e === "object" && "end" in e) return e as Result;
      const code = e instanceof SyntheticFailure ? e.code : "WORKER_ERROR";
      await this.call("fail", { ...ref, code, message: e instanceof Error ? e.message : "failed" });
      return { end: "failed", requestId: job.request_id };
    }
  }

  private async deliver(job: Job, ref: { request_id: string; attempt: number }, out: { path: string; mime: string }): Promise<Result> {
    const gone = (): Result | null => (this.distrusted ? { end: "stopped_untrusted", requestId: job.request_id } : null);
    const bytes = await readFile(out.path); const sha = createHash("sha256").update(bytes).digest("hex");
    let g = gone(); if (g) return g;
    const renew = await this.call("renew", ref);
    if (renew.status === 401 || renew.status === 403) return { end: "stopped_untrusted", requestId: job.request_id };
    if (renew.status === 409) return { end: renew.body.code === "CANCELLED" ? "cancelled" : "lost_attempt", requestId: job.request_id };
    if (renew.status === 200 && renew.body.cancel_requested) { await this.call("cancel-ack", ref); return { end: "cancelled", requestId: job.request_id }; }
    g = gone(); if (g) return g;
    const up = await this.call("uploads", { ...ref, mime: out.mime, bytes: bytes.length });
    if (up.status === 401 || up.status === 403) return { end: "stopped_untrusted", requestId: job.request_id };
    if (up.status !== 200) return { end: "lost_attempt", requestId: job.request_id, detail: up.body.code };
    g = gone(); if (g) return g;
    await this.o.put(up.body.url, bytes, out.mime);
    g = gone(); if (g) return g;
    const reg = await this.call("artifacts", { ...ref, upload_id: up.body.upload_id, sha256: sha, bytes: bytes.length });
    if (reg.status === 401 || reg.status === 403) return { end: "stopped_untrusted", requestId: job.request_id };
    if (reg.status !== 200) { await this.call("fail", { ...ref, code: "WORKER_ERROR", message: `artifact refused: ${reg.body.code ?? reg.status}` }); return { end: "failed", requestId: job.request_id, detail: reg.body.code }; }
    g = gone(); if (g) return g;
    const fin = await this.call("settle", { ...ref, upload_id: up.body.upload_id });
    if (fin.status === 401 || fin.status === 403) return { end: "stopped_untrusted", requestId: job.request_id };
    return fin.status === 200 ? { end: "delivered", requestId: job.request_id } : { end: "lost_attempt", requestId: job.request_id, detail: fin.body.code };
  }

  async stop(): Promise<void> { if (this.identity) await this.call("deregister"); }
}
