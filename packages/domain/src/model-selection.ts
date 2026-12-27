// CM-OSS-002 phase B: which registered model may be used, and for what. Pure: no database, no network, no model is loaded.
// The rules mirror the database's own (migration 0036) so a stale copy of the registry still cannot approve itself.
export type Lifecycle = "discovered" | "license_review" | "technical_review" | "simulation_approved" | "benchmark_approved" | "qualified" | "production_approved" | "suspended" | "retired";
export type Role = "draft" | "suggest" | "critique" | "image" | "image_edit" | "preview" | "hero" | "extend";
export type RegistryModel = Readonly<{ publisherId: string; role: Role; alsoRoles: readonly Role[]; lifecycle: Lifecycle; commercialUse: "unverified" | "allowed" | "restricted" | "forbidden";
  artifactRevision: string | null; artifactChecksum: string | null }>;
export type UseMode = "simulation" | "live";

export class ModelRefused extends Error {
  readonly code: "MODEL_UNKNOWN" | "MODEL_NOT_APPROVED" | "MODEL_LICENSE_HELD" | "MODEL_ROLE" | "MODEL_NOT_PINNED" | "LIVE_INFERENCE_DISABLED" | "NO_MODEL_AVAILABLE";
  constructor(code: ModelRefused["code"]) { super(code); this.code = code; }
}
const SIM_OK: readonly Lifecycle[] = ["simulation_approved", "benchmark_approved", "qualified", "production_approved"];
const refuse = (c: ModelRefused["code"]): never => { throw new ModelRefused(c); };

// Throws the first reason a model may not be used. Live use is refused for every model: the switch is off and nothing here can turn it on.
export function assertUsable(model: RegistryModel | undefined, role: Role, mode: UseMode): RegistryModel {
  if (mode === "live") return refuse("LIVE_INFERENCE_DISABLED");
  if (!model) return refuse("MODEL_UNKNOWN");
  if (model.commercialUse !== "allowed") return refuse("MODEL_LICENSE_HELD");
  if (!SIM_OK.includes(model.lifecycle)) return refuse("MODEL_NOT_APPROVED");
  // A pinned revision is a 40-character commit id and a checksum is 64 hex characters; anything else is not a pin.
  if (!model.artifactRevision || !/^[a-f0-9]{40}$/.test(model.artifactRevision) || !model.artifactChecksum || !/^[a-f0-9]{64}$/.test(model.artifactChecksum)) return refuse("MODEL_NOT_PINNED");
  if (model.role !== role && !model.alsoRoles.includes(role)) return refuse("MODEL_ROLE");
  return model;
}
// The usable models for a role, in the registry's order. Never picks a model for being newer or larger, and never falls back to one
// that is not approved: an empty answer is an error, not a reason to try another provider.
export function usableModels(registry: readonly RegistryModel[], role: Role, mode: UseMode): RegistryModel[] {
  if (mode === "live") return refuse("LIVE_INFERENCE_DISABLED");
  const found = registry.filter((m) => { try { assertUsable(m, role, mode); return true; } catch { return false; } });
  if (found.length === 0) return refuse("NO_MODEL_AVAILABLE");
  return found;
}
