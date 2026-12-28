import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { runSynthetic, SyntheticFailure, type SyntheticKind } from "./synthetic-provider";

// CM-009: the worker that runs OUTSIDE the private network. It holds one short-lived token and nothing else: no database address, no database
// password, no storage account key. It asks the API for work, does it, hands bytes to a one-use upload address the API issued, and reports. Anything
// the API refuses ends the work: a 401 means "stop everything, you are no longer trusted", a 409 means "this attempt is no longer yours". The worker
// does not retry its way past a refusal. This file must never import a database client; a test reads this file to make sure.
export type Post = (path: string, body: Record<string, unknown>) => Promise<{ status: number; body: Record<string, any> }>;
export type PutObject = (url: string, bytes: Buffer, mime: string) => Promise<void>;
export type WorkerEnd = "idle" | "delivered" | "failed" | "stopped_untrusted" | "lost_attempt" | "cancelled";
export type Result = { end: WorkerEnd; requestId?: string; detail?: string };

export class RemoteWorker {
  identity = "";
  private seq = 0;
  constructor(private o: { post: Post; put: PutObject; vramGb: number; kinds: string[]; scenario?: "ok" | "fail" | "slow"; sleep?: (ms: number) => Promise<void>; workDir?: string }) {}
  private call = (path: string, body: Record<string, unknown> = {}) => this.o.post(path, { ...body, identity: this.identity, seq: ++this.seq });

  async start(): Promise<void> {
    const r = await this.o.post("register", { seq: ++this.seq });
    if (r.status !== 200) throw new Error("not accepted");
    this.identity = r.body.identity;
    const c = await this.call("capabilities", { vram_gb: this.o.vramGb, kinds: this.o.kinds });
    if (c.status !== 200) throw new Error("capabilities refused");
  }

  async runOnce(): Promise<Result> {
    const got = await this.call("claim");
    if (got.status === 401 || got.status === 403) return { end: "stopped_untrusted" };
    if (got.status !== 200 || !got.body.job) return { end: "idle" };
    const job = got.body.job as { request_id: string; attempt: number; kind: string; request_hash: string; payload: Record<string, unknown> };
    const ref = { request_id: job.request_id, attempt: job.attempt };
    // Every progress report is a lease renewal and also the way a stop reaches this process. Any refusal ends the work at once.
    const check = async (pct?: number): Promise<Result | null> => {
      const r = await this.call("renew", { ...ref, progress: pct });
      if (r.status === 401 || r.status === 403) return { end: "stopped_untrusted", requestId: job.request_id };
      if (r.status === 409 && r.body.code === "CANCELLED") return { end: "cancelled", requestId: job.request_id };
      if (r.status === 409) return { end: "lost_attempt", requestId: job.request_id };
      if (r.status === 200 && r.body.cancel_requested) { await this.call("cancel-ack", ref); return { end: "cancelled", requestId: job.request_id }; }
      return r.status === 200 ? null : { end: "lost_attempt", requestId: job.request_id };
    };
    try {
      const out = await runSynthetic({ requestId: job.request_id, requestHash: job.request_hash, kind: job.kind as SyntheticKind, payload: job.payload, scenario: this.o.scenario ?? "ok" },
        async (pct) => { const stop = await check(pct); if (stop) throw stop; }, this.o.sleep ?? (async () => undefined));
      const bytes = await readFile(out.path); const sha = createHash("sha256").update(bytes).digest("hex");
      const stop = await check(); if (stop) return stop;
      const up = await this.call("uploads", { ...ref, mime: out.mime, bytes: bytes.length });
      if (up.status === 401 || up.status === 403) return { end: "stopped_untrusted", requestId: job.request_id };
      if (up.status !== 200) return { end: "lost_attempt", requestId: job.request_id, detail: up.body.code };
      await this.o.put(up.body.url, bytes, out.mime);
      const reg = await this.call("artifacts", { ...ref, upload_id: up.body.upload_id, sha256: sha, bytes: bytes.length });
      if (reg.status === 401 || reg.status === 403) return { end: "stopped_untrusted", requestId: job.request_id };
      if (reg.status !== 200) { await this.call("fail", { ...ref, code: "WORKER_ERROR", message: `artifact refused: ${reg.body.code ?? reg.status}` }); return { end: "failed", requestId: job.request_id, detail: reg.body.code }; }
      const fin = await this.call("settle", { ...ref, upload_id: up.body.upload_id });
      if (fin.status === 401 || fin.status === 403) return { end: "stopped_untrusted", requestId: job.request_id };
      return fin.status === 200 ? { end: "delivered", requestId: job.request_id } : { end: "lost_attempt", requestId: job.request_id, detail: fin.body.code };
    } catch (e) {
      if (e && typeof e === "object" && "end" in e) return e as Result;
      const code = e instanceof SyntheticFailure ? e.code : "WORKER_ERROR";
      await this.call("fail", { ...ref, code, message: e instanceof Error ? e.message : "failed" });
      return { end: "failed", requestId: job.request_id };
    }
  }

  async stop(): Promise<void> { if (this.identity) await this.call("deregister"); }
}
