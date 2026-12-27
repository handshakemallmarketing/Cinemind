import type { PoolClient } from "pg";
import { createHash } from "node:crypto";

// The seam every provider will plug into. Only the simulated provider exists, and
// the database refuses any other provider name, so nothing here can reach a real service.

export type Scenario = "succeed" | "fail_once" | "always_fail" | "lose_result";
export const SCENARIOS: Scenario[] = ["succeed", "fail_once", "always_fail", "lose_result"];
export const SIMULATED_LABEL = "SIMULATED: not a live provider result";

export type Capabilities = { provider: "simulated"; simulated: true; live: false; max_duration_frames: number; output: "descriptor" };
export type DispatchSpec = { dispatchKey: string; specHash: string; durationFrames: number; scenario: Scenario; attempt: number };
export type RunState = { state: "accepted" | "running" | "succeeded" | "failed" | "cancelled"; outputHash: string | null };
export type Collected = { outputHash: string; descriptor: Record<string, unknown> };

export interface Provider {
  id: "simulated";
  capabilities(): Capabilities;
  validate(spec: { durationFrames: number }): { ok: boolean; problems: string[] };
  // Unknown cost is null and must stop spending; it is never zero.
  quote(input: { simCostMicros: number | null | undefined; unknownCost?: boolean }): number | null;
  submit(c: PoolClient, d: DispatchSpec): Promise<{ handle: string; state: RunState["state"] }>;
  poll(c: PoolClient, handle: string): Promise<RunState>;
  cancel(c: PoolClient, handle: string): Promise<void>;
  collect(c: PoolClient, handle: string, d: Pick<DispatchSpec, "specHash" | "durationFrames">): Promise<Collected>;
  // Ask what the provider did for a dispatch identity, without submitting anything.
  lookup(c: PoolClient, dispatchKey: string): Promise<RunState | null>;
}

const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export class SimulatedProvider implements Provider {
  id = "simulated" as const;
  capabilities(): Capabilities { return { provider: "simulated", simulated: true, live: false, max_duration_frames: 24 * 60, output: "descriptor" }; }
  validate(spec: { durationFrames: number }) {
    const problems: string[] = [];
    if (!Number.isInteger(spec.durationFrames) || spec.durationFrames < 1) problems.push("duration must be a whole number of frames");
    else if (spec.durationFrames > this.capabilities().max_duration_frames) problems.push(`duration is over the simulated limit of ${this.capabilities().max_duration_frames} frames`);
    return { ok: problems.length === 0, problems };
  }
  quote(input: { simCostMicros: number | null | undefined; unknownCost?: boolean }) {
    if (input.unknownCost) return null;
    return input.simCostMicros ?? 0;
  }
  // The provider remembers each dispatch identity, as a real one would, so asking twice never runs twice.
  async submit(c: PoolClient, d: DispatchSpec) {
    // fail_once fails only the first attempt; always_fail and lose_result never succeed from the caller's point of view.
    const outcome = d.scenario === "always_fail" || (d.scenario === "fail_once" && d.attempt === 1) ? "fail" : "succeed";
    await c.query(
      "INSERT INTO sim_provider_runs(tenant_id, dispatch_key, state, outcome) VALUES (current_setting('app.tenant_id')::uuid, $1, 'accepted', $2) ON CONFLICT (tenant_id, dispatch_key) DO NOTHING", [d.dispatchKey, outcome]);
    const r = await c.query("SELECT dispatch_key, state FROM sim_provider_runs WHERE dispatch_key=$1", [d.dispatchKey]);
    return { handle: r.rows[0].dispatch_key as string, state: r.rows[0].state as RunState["state"] };
  }
  async poll(c: PoolClient, handle: string): Promise<RunState> {
    const r = (await c.query("SELECT state, polls, outcome FROM sim_provider_runs WHERE dispatch_key=$1", [handle])).rows[0];
    if (!r) return { state: "failed", outputHash: null };
    if (["succeeded", "failed", "cancelled"].includes(r.state)) return { state: r.state, outputHash: await this.outputOf(c, handle) };
    const polls = r.polls + 1;
    const next = polls < 2 ? "running" : r.outcome === "succeed" ? "succeeded" : "failed";
    const out = next === "succeeded" ? hash(`simulated-output-v1:${handle}`) : null;
    await c.query("UPDATE sim_provider_runs SET state=$2, polls=$3, output_hash=$4 WHERE dispatch_key=$1", [handle, next, polls, out]);
    return { state: next, outputHash: out };
  }
  private async outputOf(c: PoolClient, handle: string) { return (await c.query("SELECT output_hash FROM sim_provider_runs WHERE dispatch_key=$1", [handle])).rows[0]?.output_hash ?? null; }
  async cancel(c: PoolClient, handle: string) { await c.query("UPDATE sim_provider_runs SET state='cancelled' WHERE dispatch_key=$1 AND state IN ('accepted','running')", [handle]); }
  async collect(c: PoolClient, handle: string, d: Pick<DispatchSpec, "specHash" | "durationFrames">): Promise<Collected> {
    const out = await this.outputOf(c, handle);
    if (!out) throw new Error("No output to collect");
    return { outputHash: out, descriptor: { simulated: true, label: SIMULATED_LABEL, provider: "simulated", spec_hash: d.specHash, duration_frames: d.durationFrames, media: null } };
  }
  async lookup(c: PoolClient, dispatchKey: string): Promise<RunState | null> {
    const r = (await c.query("SELECT state, output_hash FROM sim_provider_runs WHERE dispatch_key=$1", [dispatchKey])).rows[0];
    return r ? { state: r.state, outputHash: r.output_hash } : null;
  }
}
export const simulated = new SimulatedProvider();
export const dispatchKeyOf = (takeId: string, specHash: string) => hash(`dispatch:simulated:${takeId}:${specHash}`);
