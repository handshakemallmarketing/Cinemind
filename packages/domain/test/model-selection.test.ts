import { describe, it, expect } from "vitest";
import { assertUsable, usableModels, ModelRefused, type RegistryModel, type Need } from "../src/model-selection";

const REV = "a".repeat(40), SUM = "b".repeat(64);
const m = (o: Partial<RegistryModel> = {}): RegistryModel => ({ checkpointId: "c1", publisherId: "x/y", role: "preview", alsoRoles: [], lifecycle: "simulation_approved", commercialUse: "allowed",
  rulesStatus: "structured", excludedTerritories: [], permittedUses: ["internal_testing"], prohibitedUses: [], artifactRevision: REV, manifestSha256: SUM, isSynthetic: true, version: 1, ...o });
const NEED: Need = { role: "preview", mode: "simulation", territory: "GH", use: "internal_testing" };
const code = (f: () => unknown) => { try { f(); } catch (e) { return (e as ModelRefused).code; } return "no refusal"; };

describe("which registered checkpoint may be used", () => {
  it("CM-OSS-T01: a checkpoint that is not approved for simulation is refused, at every earlier step", () => {
    for (const lifecycle of ["discovered", "license_review", "technical_review", "suspended", "retired"] as const)
      expect(code(() => assertUsable(m({ lifecycle }), NEED)), lifecycle).toBe("MODEL_NOT_APPROVED");
    expect(code(() => assertUsable(undefined, NEED))).toBe("MODEL_UNKNOWN");
  });
  it("CM-OSS-T02: a restricted, forbidden, unverified or ambiguous license keeps a checkpoint disabled whatever step it is at", () => {
    for (const commercialUse of ["restricted", "forbidden", "unverified"] as const)
      expect(code(() => assertUsable(m({ commercialUse, lifecycle: "production_approved" }), NEED)), commercialUse).toBe("MODEL_LICENSE_HELD");
    for (const rulesStatus of ["ambiguous", "unreviewed"] as const) expect(code(() => assertUsable(m({ rulesStatus }), NEED)), rulesStatus).toBe("MODEL_LICENSE_HELD");
  });
  it("a territory that is excluded, or is not a country code at all, is refused", () => {
    expect(code(() => assertUsable(m({ excludedTerritories: ["GH"] }), NEED))).toBe("MODEL_TERRITORY");
    for (const territory of ["", "gh", "GHA", "Ghana"]) expect(code(() => assertUsable(m(), { ...NEED, territory })), territory).toBe("MODEL_TERRITORY");
  });
  it("a use the rules do not permit, or that they prohibit, is refused", () => {
    expect(code(() => assertUsable(m(), { ...NEED, use: "commercial_film_production" }))).toBe("MODEL_USE");
    expect(code(() => assertUsable(m({ permittedUses: ["internal_testing"], prohibitedUses: ["internal_testing"] }), NEED))).toBe("MODEL_USE");
    expect(code(() => assertUsable(m({ permittedUses: [] }), NEED))).toBe("MODEL_USE");
  });
  it("CM-OSS-T03 and T22: live use is refused for every checkpoint, even a production-approved one", () => {
    expect(code(() => assertUsable(m({ lifecycle: "production_approved" }), { ...NEED, mode: "live" }))).toBe("LIVE_INFERENCE_DISABLED");
    expect(code(() => usableModels([m()], { ...NEED, mode: "live" }))).toBe("LIVE_INFERENCE_DISABLED");
  });
  it("a checkpoint without a well-formed pin, or for another role, is refused; a second role is honoured", () => {
    expect(code(() => assertUsable(m({ artifactRevision: null }), NEED))).toBe("MODEL_NOT_PINNED");
    expect(code(() => assertUsable(m({ artifactRevision: "main" }), NEED))).toBe("MODEL_NOT_PINNED");
    expect(code(() => assertUsable(m({ manifestSha256: "abc" }), NEED))).toBe("MODEL_NOT_PINNED");
    expect(code(() => assertUsable(m(), { ...NEED, role: "hero" }))).toBe("MODEL_ROLE");
    expect(assertUsable(m({ alsoRoles: ["suggest"] }), { ...NEED, role: "suggest" }).publisherId).toBe("x/y");
  });
  it("CM-OSS-T13: with no approved checkpoint there is an error, not a fallback to something else", () => {
    expect(code(() => usableModels([m({ lifecycle: "discovered" }), m({ commercialUse: "restricted" })], NEED))).toBe("NO_MODEL_AVAILABLE");
    expect(usableModels([m({ checkpointId: "ok" }), m({ checkpointId: "held", commercialUse: "restricted" })], NEED).map((x) => x.checkpointId)).toEqual(["ok"]);
  });
});
