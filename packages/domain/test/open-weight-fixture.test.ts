import { describe, it, expect } from "vitest";
import { OSS_CANDIDATES, OpenWeightFixture, validateFixture, fixtureSpecHash, forecastGpuMicros } from "../src/open-weight-fixture";

const request = { schema: "cm.oss.fixture.v1", mode: "simulated", fixtureId: "cm-oss-synthetic-room-v1",
  operation: "preview", modelId: "Wan-AI/Wan2.2-TI2V-5B", seed: 42, frames: 120 };
const key = "a".repeat(64);
const forecast = { rateMicrosPerHour: 890000, gpuCount: 1, bootSeconds: 60, maxRunSeconds: 240, attempts: 2, extraMicros: 50000 };

describe("CM-OSS-001 disconnected fixture", () => {
  it("lists disabled candidates and license-held alternatives", () => {
    expect(OSS_CANDIDATES.every(m => !m.live)).toBe(true);
    expect(OSS_CANDIDATES.filter(m => m.admission === "license_hold")).toHaveLength(3);
    expect(Object.isFrozen(OSS_CANDIDATES)).toBe(true);
    expect(Object.isFrozen(OSS_CANDIDATES[0]!.operations)).toBe(true);
  });
  it("returns a zero-cost simulated descriptor, never media or approval", () => {
    const adapter = new OpenWeightFixture();
    expect(adapter.quote(request)).toBe(0);
    expect(adapter.submit(key, request)).toMatchObject({ simulated: true, live: false, chargeMicros: 0, media: null, review: "unreviewed" });
  });
  it("refuses real modes, non-fixture data and arbitrary fields", () => {
    for (const bad of [{ ...request, mode: "live" }, { ...request, fixtureId: "elmina" }, { ...request, prompt: "text" }, { ...request, url: "https://example.invalid" }])
      expect(() => validateFixture(bad)).toThrow();
  });
  it("accepts explicit candidate/operation combinations without fallback", () => {
    expect(validateFixture({ ...request, operation: "draft", modelId: "Qwen/Qwen3.5-9B", frames: 0 }).operation).toBe("draft");
    expect(validateFixture({ ...request, operation: "critique", modelId: "deepseek-ai/DeepSeek-R1-Distill-Qwen-14B", frames: 0 }).operation).toBe("critique");
    expect(() => validateFixture({ ...request, modelId: "Qwen/Qwen3.5-9B" })).toThrow("UNSUPPORTED_OPERATION");
    expect(() => validateFixture({ ...request, modelId: "unknown" })).toThrow("MODEL_HELD");
  });
  it("holds custom-license challengers even in this fixture", () => {
    for (const model of OSS_CANDIDATES.filter(m => m.admission === "license_hold"))
      expect(() => validateFixture({ ...request, operation: "hero", modelId: model.id })).toThrow("MODEL_HELD");
  });
  it("rejects invalid frame and seed values", () => {
    for (const seed of [-1, NaN, Infinity, 0.1, 2**32]) expect(() => validateFixture({ ...request, seed })).toThrow("FIXTURE_BOUNDS");
    for (const frames of [0, 121, 999999]) expect(() => validateFixture({ ...request, frames })).toThrow("FIXTURE_BOUNDS");
  });
  it("replays same dispatch/spec and refuses changed specs", () => {
    const adapter = new OpenWeightFixture();
    const first = adapter.submit(key, request);
    expect(adapter.submit(key, { ...request })).toBe(first);
    expect(adapter.runs).toBe(1);
    expect(() => adapter.submit(key, { ...request, seed: 1 })).toThrow("DISPATCH_CONFLICT");
    expect(adapter.runs).toBe(1);
  });
  it("rejects malformed keys, bounds state and hashes canonical fields", () => {
    const adapter = new OpenWeightFixture();
    expect(() => adapter.submit("bad", request)).toThrow("DISPATCH_KEY");
    expect(fixtureSpecHash(request)).toBe(fixtureSpecHash(Object.fromEntries(Object.entries(request).reverse())));
    for (let i=0;i<128;i++) adapter.submit(i.toString(16).padStart(64, "0"), request);
    expect(() => adapter.submit("f".repeat(64), request)).toThrow("FIXTURE_LIMIT");
  });
  it("calculates hypothetical cost conservatively in integer micros", () => {
    expect(forecastGpuMicros(forecast)).toBe(198334);
    expect(forecastGpuMicros({ ...forecast, rateMicrosPerHour: 1, bootSeconds: 0, maxRunSeconds: 1, attempts: 1, extraMicros: 0 })).toBe(1);
  });
  it("rejects unknown prices, overflow, malformed numbers and unbounded retries", () => {
    for (const bad of [{ ...forecast, rateMicrosPerHour: null }, { ...forecast, rateMicrosPerHour: 0 }, { ...forecast, extraMicros: -1 },
      { ...forecast, gpuCount: NaN }, { ...forecast, attempts: 4 }, { ...forecast, maxRunSeconds: 0.5 },
      { ...forecast, rateMicrosPerHour: Number.MAX_SAFE_INTEGER, gpuCount: Number.MAX_SAFE_INTEGER }]) expect(forecastGpuMicros(bad)).toBeNull();
  });
});
