// CM-OSS-003: which registered checkpoint may be used, and for what. Pure: no database, no network, no model is loaded.
// This is the router's first filter. It is NOT the authority: a copy of the registry can be stale, so work is only accepted or
// dispatched after assert_checkpoint_usable() (migration 0038) has re-checked the same rules inside the transaction.
export type Lifecycle = "discovered" | "license_review" | "technical_review" | "simulation_approved" | "benchmark_approved" | "qualified" | "production_approved" | "suspended" | "retired";
export type Role = "draft" | "suggest" | "critique" | "image" | "image_edit" | "preview" | "hero" | "extend";
export type Use = "commercial_film_production" | "internal_testing" | "research";
export type RegistryModel = Readonly<{
  checkpointId: string; publisherId: string; role: Role; alsoRoles: readonly Role[]; lifecycle: Lifecycle; commercialUse: "unverified" | "allowed" | "restricted" | "forbidden";
  rulesStatus: "unreviewed" | "structured" | "ambiguous"; excludedTerritories: readonly string[]; permittedUses: readonly Use[]; prohibitedUses: readonly Use[];
  artifactRevision: string | null; manifestSha256: string | null; isSynthetic: boolean; version: number }>;
export type UseMode = "simulation" | "live";
export type Need = Readonly<{ role: Role; mode: UseMode; territory: string; use: Use }>;

export type RefusalCode = "MODEL_UNKNOWN" | "MODEL_NOT_APPROVED" | "MODEL_LICENSE_HELD" | "MODEL_TERRITORY" | "MODEL_USE" | "MODEL_ROLE" | "MODEL_NOT_PINNED" | "MODEL_MANIFEST_CHANGED" | "LIVE_INFERENCE_DISABLED" | "NO_MODEL_AVAILABLE";
export class ModelRefused extends Error {
  readonly code: RefusalCode;
  constructor(code: RefusalCode) { super(code); this.code = code; }
}
const SIM_OK: readonly Lifecycle[] = ["simulation_approved", "benchmark_approved", "qualified", "production_approved"];
const refuse = (c: RefusalCode): never => { throw new ModelRefused(c); };

// Throws the first reason this checkpoint may not be used for this need. Live use is refused for every checkpoint: the switch is off
// and nothing here can turn it on. A territory or use the rules do not name is refused, not assumed allowed.
export function assertUsable(model: RegistryModel | undefined, need: Need): RegistryModel {
  if (need.mode === "live") return refuse("LIVE_INFERENCE_DISABLED");
  if (!model) return refuse("MODEL_UNKNOWN");
  if (!SIM_OK.includes(model.lifecycle)) return refuse("MODEL_NOT_APPROVED");
  if (model.commercialUse !== "allowed" || model.rulesStatus !== "structured") return refuse("MODEL_LICENSE_HELD");
  if (!/^[A-Z]{2}$/.test(need.territory) || model.excludedTerritories.includes(need.territory)) return refuse("MODEL_TERRITORY");
  if (!model.permittedUses.includes(need.use) || model.prohibitedUses.includes(need.use)) return refuse("MODEL_USE");
  // A pinned revision is a 40-character commit id and the manifest hash is 64 hex characters; anything else is not a pin.
  if (!model.artifactRevision || !/^[a-f0-9]{40}$/.test(model.artifactRevision) || !model.manifestSha256 || !/^[a-f0-9]{64}$/.test(model.manifestSha256)) return refuse("MODEL_NOT_PINNED");
  if (model.role !== need.role && !model.alsoRoles.includes(need.role)) return refuse("MODEL_ROLE");
  return model;
}
// The usable checkpoints for a need. Never picks one for being newer or larger, and never falls back to one that is not approved:
// an empty answer is an error, not a reason to try another provider.
export function usableModels(registry: readonly RegistryModel[], need: Need): RegistryModel[] {
  if (need.mode === "live") return refuse("LIVE_INFERENCE_DISABLED");
  const found = registry.filter((m) => { try { assertUsable(m, need); return true; } catch { return false; } });
  if (found.length === 0) return refuse("NO_MODEL_AVAILABLE");
  return found;
}
