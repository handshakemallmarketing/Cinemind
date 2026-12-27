import { createHash } from "node:crypto";
// The only provider that exists. It makes no network call and loads no model: it derives a deterministic stand-in "artifact" from
// the request, so every step of the workload lifecycle can be exercised. Everything it returns is labelled synthetic by the caller.
export type SyntheticOutput = { sha256: string; bytes: number; steps: number[] };
export type Scenario = "ok" | "corrupt" | "fail" | "slow";
export function expectedOutput(requestId: string, requestHash: string): { sha256: string; bytes: number } {
  const h = createHash("sha256").update(`cm.synthetic.v1|${requestId}|${requestHash}`).digest("hex");
  return { sha256: h, bytes: 1024 + (parseInt(h.slice(0, 4), 16) % 4096) };
}
// `corrupt` returns an artifact whose bytes do not match what was promised; the gateway must catch it. `slow` never answers in time.
export async function runSynthetic(requestId: string, requestHash: string, scenario: Scenario, onProgress: (pct: number) => Promise<void>, sleep: (ms: number) => Promise<void>): Promise<SyntheticOutput> {
  if (scenario === "fail") throw new SyntheticFailure("SYNTHETIC_PROVIDER_ERROR", "The synthetic provider was told to fail this request.");
  for (const pct of [25, 50, 75]) { await onProgress(pct); if (scenario === "slow") await sleep(60_000); }
  const exp = expectedOutput(requestId, requestHash);
  return scenario === "corrupt" ? { sha256: createHash("sha256").update("tampered").digest("hex"), bytes: exp.bytes, steps: [25, 50, 75] } : { ...exp, steps: [25, 50, 75] };
}
export class SyntheticFailure extends Error { constructor(readonly code: string, message: string) { super(message); } }
