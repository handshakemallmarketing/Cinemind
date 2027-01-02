// CM-OSS-001 OSS-01: a deliberately disconnected, immutable fixture contract.
// This module is not registered with the API, runner, provider allowlist or DB.
// It performs no I/O, loads no models and cannot provision or dispatch real work.
import { createHash } from "node:crypto";

export type FixtureOperation = "draft" | "suggest" | "critique" | "image" | "preview" | "hero";
type Candidate = Readonly<{ id: string; operations: readonly FixtureOperation[]; license: string; admission: "candidate" | "license_hold"; live: false }>;
const candidate = (id: string, operations: FixtureOperation[], license: string, admission: Candidate["admission"] = "candidate"): Candidate =>
  Object.freeze({ id, operations: Object.freeze(operations), license, admission, live: false as const });

// Publisher checkpoint names, not pinned artifact revisions or qualified runtime profiles.
export const OSS_CANDIDATES: readonly Candidate[] = Object.freeze([
  candidate("Qwen/Qwen3.5-9B", ["draft", "suggest"], "Apache-2.0"),
  candidate("deepseek-ai/DeepSeek-R1-Distill-Qwen-14B", ["critique"], "MIT with Apache-2.0 upstream"),
  candidate("Qwen/Qwen-Image-2512", ["image"], "Apache-2.0"),
  candidate("Qwen/Qwen-Image-Edit-2511", ["image"], "Apache-2.0"),
  candidate("Wan-AI/Wan2.2-TI2V-5B", ["preview"], "Apache-2.0"),
  candidate("Wan-AI/Wan2.2-I2V-A14B", ["hero"], "Apache-2.0"),
  candidate("tencent/HunyuanVideo-1.5", ["hero"], "Tencent community terms", "license_hold"),
  candidate("Skywork/SkyReels-V2-DF-14B-720P", ["hero"], "Skywork community terms", "license_hold"),
  candidate("Skywork/SkyReels-V3-R2V-14B", ["hero"], "Skywork community terms", "license_hold"),
]);

export class FixtureRefused extends Error {
  readonly code: string;
  constructor(code: string) { super(code); this.code = code; }
}
const refuse = (code: string): never => { throw new FixtureRefused(code); };
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const safeInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const plain = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && Object.getPrototypeOf(x) === Object.prototype &&
  Object.values(Object.getOwnPropertyDescriptors(x)).every(d => "value" in d);

// Fixed synthetic fixture IDs; no script, prompt, filename, URL, asset or tenant payload accepted.
const FIXTURE_ID = "cm-oss-synthetic-room-v1";
export type FixtureRequest = Readonly<{ schema: "cm.oss.fixture.v1"; mode: "simulated"; fixtureId: typeof FIXTURE_ID; operation: FixtureOperation; modelId: string; seed: number; frames: number }>;
const KEYS = ["schema", "mode", "fixtureId", "operation", "modelId", "seed", "frames"].sort().join(",");
export function validateFixture(input: unknown): FixtureRequest {
  if (!plain(input) || Reflect.ownKeys(input).length !== 7 || Object.keys(input).sort().join(",") !== KEYS) return refuse("FIXTURE_SHAPE");
  if (input.schema !== "cm.oss.fixture.v1" || input.mode !== "simulated" || input.fixtureId !== FIXTURE_ID) return refuse("FIXTURE_ONLY");
  const model = OSS_CANDIDATES.find(m => m.id === input.modelId);
  if (!model || model.admission !== "candidate") return refuse("MODEL_HELD");
  if (!model.operations.some(op => op === input.operation)) return refuse("UNSUPPORTED_OPERATION");
  if (!safeInt(input.seed) || input.seed > 0xffffffff || !safeInt(input.frames)) return refuse("FIXTURE_BOUNDS");
  const isVideo = input.operation === "preview" || input.operation === "hero";
  if (isVideo ? input.frames !== 120 : input.frames !== 0) return refuse("FIXTURE_BOUNDS");
  // Fixed serialization order; no arbitrary content is retained.
  return Object.freeze({ schema: "cm.oss.fixture.v1", mode: "simulated", fixtureId: FIXTURE_ID,
    operation: input.operation as FixtureOperation, modelId: model.id, seed: input.seed, frames: input.frames });
}
export function fixtureSpecHash(input: unknown): string { return sha(JSON.stringify(validateFixture(input))); }

export type FixtureResult = Readonly<{ label: "SIMULATED: no model or GPU was used"; simulated: true; live: false; modelId: string; operation: FixtureOperation; specHash: string; outputHash: string; chargeMicros: 0; media: null; review: "unreviewed" }>;
type Entry = { specHash: string; result: FixtureResult };
// Process-local fixture only: cannot be treated as durable, production-safe idempotency.
export class OpenWeightFixture {
  #runs = new Map<string, Entry>();
  get runs() { return this.#runs.size; }
  quote(input: unknown): 0 { validateFixture(input); return 0; }
  submit(dispatchKey: unknown, input: unknown): FixtureResult {
    if (typeof dispatchKey !== "string" || !/^[a-f0-9]{64}$/.test(dispatchKey)) return refuse("DISPATCH_KEY");
    const spec = validateFixture(input);
    const specHash = fixtureSpecHash(spec);
    const previous = this.#runs.get(dispatchKey);
    if (previous) {
      if (previous.specHash !== specHash) return refuse("DISPATCH_CONFLICT");
      return previous.result;
    }
    if (this.#runs.size >= 128) return refuse("FIXTURE_LIMIT");
    const result: FixtureResult = Object.freeze({ label: "SIMULATED: no model or GPU was used", simulated: true, live: false,
      modelId: spec.modelId, operation: spec.operation, specHash, outputHash: sha("cm.oss.fixture.v1:" + specHash),
      chargeMicros: 0, media: null, review: "unreviewed" });
    this.#runs.set(dispatchKey, { specHash, result });
    return result;
  }
}

// Separate hypothetical costing, not a quote or spending authorization. Unknown is null.
// Each input is integer micro-USD or integer seconds; BigInt prevents overflow or rounding down.
export function forecastGpuMicros(input: unknown): number | null {
  if (!plain(input) || Reflect.ownKeys(input).length !== 6 ||
      Object.keys(input).sort().join(",") !== "attempts,bootSeconds,extraMicros,gpuCount,maxRunSeconds,rateMicrosPerHour") return null;
  const { attempts, bootSeconds, extraMicros, gpuCount, maxRunSeconds, rateMicrosPerHour } = input;
  if (!safeInt(attempts) || attempts < 1 || attempts > 3 || !safeInt(bootSeconds) ||
      !safeInt(extraMicros) || !safeInt(gpuCount) || gpuCount < 1 || !safeInt(maxRunSeconds) ||
      maxRunSeconds < 1 || !safeInt(rateMicrosPerHour) || rateMicrosPerHour < 1) return null;
  // Reserve boot for each attempt; fixed overhead is total, not per attempt.
  const numerator = BigInt(rateMicrosPerHour) * BigInt(gpuCount) * BigInt(attempts) *
    (BigInt(bootSeconds) + BigInt(maxRunSeconds));
  const total = (numerator + 3599n) / 3600n + BigInt(extraMicros);
  return total <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(total) : null;
}
