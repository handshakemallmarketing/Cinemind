import { describe, it, expect } from "vitest";
import { assertUsable, usableModels, ModelRefused, type RegistryModel } from "../src/model-selection";

const REV = "a".repeat(40), SUM = "b".repeat(64);
const m = (o: Partial<RegistryModel> = {}): RegistryModel => ({ publisherId: "x/y", role: "preview", alsoRoles: [], lifecycle: "simulation_approved", commercialUse: "allowed", artifactRevision: REV, artifactChecksum: SUM, ...o });
const code = (f: () => unknown) => { try { f(); } catch (e) { return (e as ModelRefused).code; } return "no refusal"; };

describe("which registered model may be used", () => {
  it("CM-OSS-T01: a model that is not approved for simulation is refused, at every earlier step", () => {
    for (const lifecycle of ["discovered", "license_review", "technical_review", "suspended", "retired"] as const)
      expect(code(() => assertUsable(m({ lifecycle }), "preview", "simulation")), lifecycle).toBe("MODEL_NOT_APPROVED");
    expect(code(() => assertUsable(undefined, "preview", "simulation"))).toBe("MODEL_UNKNOWN");
  });
  it("CM-OSS-T02: a restricted, forbidden or unverified license keeps a model disabled whatever step it is at", () => {
    for (const commercialUse of ["restricted", "forbidden", "unverified"] as const)
      expect(code(() => assertUsable(m({ commercialUse, lifecycle: "production_approved" }), "preview", "simulation")), commercialUse).toBe("MODEL_LICENSE_HELD");
  });
  it("CM-OSS-T03 and T22: live use is refused for every model, even a production-approved one", () => {
    expect(code(() => assertUsable(m({ lifecycle: "production_approved" }), "preview", "live"))).toBe("LIVE_INFERENCE_DISABLED");
    expect(code(() => usableModels([m()], "preview", "live"))).toBe("LIVE_INFERENCE_DISABLED");
  });
  it("a model without a pinned revision and checksum, or for another role, is refused", () => {
    expect(code(() => assertUsable(m({ artifactRevision: null }), "preview", "simulation"))).toBe("MODEL_NOT_PINNED");
    expect(code(() => assertUsable(m({ artifactChecksum: null }), "preview", "simulation"))).toBe("MODEL_NOT_PINNED");
    expect(code(() => assertUsable(m(), "hero", "simulation"))).toBe("MODEL_ROLE");
  });
  it("a model that serves a second role can be used for it, and a malformed pin is not a pin", () => {
    expect(assertUsable(m({ alsoRoles: ["suggest"] }), "suggest", "simulation").publisherId).toBe("x/y");
    expect(code(() => assertUsable(m({ artifactRevision: "main" }), "preview", "simulation"))).toBe("MODEL_NOT_PINNED");
    expect(code(() => assertUsable(m({ artifactChecksum: "abc" }), "preview", "simulation"))).toBe("MODEL_NOT_PINNED");
  });
  it("CM-OSS-T13: with no approved model there is an error, not a fallback to something else", () => {
    expect(code(() => usableModels([m({ lifecycle: "discovered" }), m({ commercialUse: "restricted" })], "preview", "simulation"))).toBe("NO_MODEL_AVAILABLE");
    expect(usableModels([m({ publisherId: "a/ok" }), m({ publisherId: "b/held", commercialUse: "restricted" })], "preview", "simulation").map((x) => x.publisherId)).toEqual(["a/ok"]);
  });
});
