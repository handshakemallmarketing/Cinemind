import type { Pool } from "pg";
import { assertUsable, ModelRefused, type RegistryModel, type Role as MRole, type Use } from "../../../../packages/domain/src/model-selection";
import { withTenant } from "../../../../packages/db/src/withTenant";
import { submit, estimateMicros, GatewayRefused, type Kind, type Role, type Submission, type Accepted } from "./gateway";

// Capability-based routing. These family preferences are PROPOSED assignments from the open-weight plan, not measured quality or a
// license endorsement. The router only ever chooses among checkpoints the registry already allows: it filters first, then ranks, and
// when nothing is left it says so. It never tries an unapproved model "instead", and the gateway and database check again.
export const PREFERENCE: Record<Role, readonly string[]> = {
  draft: ["qwen"], suggest: ["qwen"], critique: ["deepseek", "qwen"], image: ["qwen_image"], image_edit: ["qwen_image"],
  preview: ["wan", "skyreels", "hunyuan"], hero: ["hunyuan", "wan", "skyreels"], extend: ["skyreels", "wan"],
};
const ROLE_FOR: Record<Kind, readonly Role[]> = { text: ["draft"], image: ["image"], image_edit: ["image_edit"], text_to_video: ["preview", "hero"], image_to_video: ["preview", "hero"], video_extension: ["extend"] };

export type Want = Readonly<{ kind: Kind; role?: "draft" | "suggest" | "critique"; quality?: "preview" | "cinematic"; seconds?: number; territory: string; use: Use; availableVramGb: number; availableCheckpointIds?: readonly string[] }>;
export type Considered = { checkpointId: string; publisherId: string; family: string; verdict: "chosen" | "rejected"; reason?: string };
export type Decision = { chosen: { checkpointId: string; manifestSha256: string; role: Role; family: string; estimateMicros: number }; considered: Considered[] };
export class NoRoute extends Error { constructor(readonly considered: Considered[]) { super("NO_MODEL_AVAILABLE"); } }

type Row = RegistryModel & { family: string; modes: string[]; maxSeconds: number | null; minVramGb: number | null };

export async function loadRegistry(pool: Pool, tenantId: string): Promise<Row[]> {
  const r = await withTenant(pool, tenantId, (c) => c.query(`SELECT id, publisher_id, family, role, also_roles, lifecycle, commercial_use, rules_status, excluded_territories, permitted_uses, prohibited_uses,
      artifact_revision, artifact_checksum, version, modes, max_seconds, min_vram_gb, (SELECT is_synthetic FROM models m WHERE m.id = model_id) AS synthetic FROM model_checkpoints`));
  return r.rows.map((x) => ({ checkpointId: x.id, publisherId: x.publisher_id, family: x.family, role: x.role, alsoRoles: x.also_roles ?? [], lifecycle: x.lifecycle, commercialUse: x.commercial_use,
    rulesStatus: x.rules_status, excludedTerritories: x.excluded_territories, permittedUses: x.permitted_uses, prohibitedUses: x.prohibited_uses, artifactRevision: x.artifact_revision,
    manifestSha256: x.artifact_checksum, isSynthetic: !!x.synthetic, version: Number(x.version), modes: x.modes, maxSeconds: x.max_seconds, minVramGb: x.min_vram_gb }));
}

export function route(registry: readonly Row[], w: Want): Decision {
  if (w.role && w.kind !== "text") throw new GatewayRefused("BAD_REQUEST", "Only text work names a role; other work is routed by its kind.");
  const wanted = w.kind === "text" ? [w.role ?? "draft"] as Role[] : (w.kind === "text_to_video" || w.kind === "image_to_video") ? (w.quality === "cinematic" ? ["hero", "preview"] as Role[] : ["preview", "hero"] as Role[]) : [...ROLE_FOR[w.kind]];
  const considered: Considered[] = [];
  const ok: { m: Row; role: Role; rank: number }[] = [];
  for (const m of registry) {
    const no = (reason: string) => considered.push({ checkpointId: m.checkpointId, publisherId: m.publisherId, family: m.family, verdict: "rejected", reason });
    let role: Role | undefined, why = "MODEL_ROLE";
    for (const r of wanted) { try { assertUsable(m, { role: r as MRole, mode: "simulation", territory: w.territory, use: w.use }); role = r; break; } catch (e) { why = e instanceof ModelRefused ? e.code : "ERROR"; } }
    if (!role) { no(why); continue; }
    if (!m.modes.includes(w.kind)) { no("MODEL_CAPABILITY"); continue; }
    if (w.seconds && m.maxSeconds != null && w.seconds > m.maxSeconds) { no("MODEL_DURATION"); continue; }
    if (m.minVramGb != null && m.minVramGb > w.availableVramGb) { no("HARDWARE"); continue; }
    if (w.availableCheckpointIds && !w.availableCheckpointIds.includes(m.checkpointId)) { no("NOT_AVAILABLE"); continue; }
    const pref = PREFERENCE[role].indexOf(m.family);
    if (pref < 0) { no("FAMILY_NOT_ASSIGNED"); continue; }
    ok.push({ m, role, rank: wanted.indexOf(role) * 100 + pref });
  }
  ok.sort((a, b) => a.rank - b.rank || a.m.publisherId.localeCompare(b.m.publisherId));
  if (!ok.length) throw new NoRoute(considered);
  const best = ok[0]!;
  for (const o of ok) considered.push({ checkpointId: o.m.checkpointId, publisherId: o.m.publisherId, family: o.m.family, verdict: o === best ? "chosen" : "rejected", reason: o === best ? undefined : "LOWER_PREFERENCE" });
  return { chosen: { checkpointId: best.m.checkpointId, manifestSha256: best.m.manifestSha256!, role: best.role, family: best.m.family, estimateMicros: estimateMicros(w.kind, { seconds: w.seconds ?? 1 }) }, considered };
}

// Route, then hand to the gateway. The gateway repeats every check against the live registry inside its own transaction, so a model
// suspended between routing and submitting is refused there and no other model is tried.
// The most free memory on any one node right now. Hardware is whatever the fleet says is there and unreserved, never what a caller claims.
export async function fleetFreeVram(pool: Pool, tenantId: string): Promise<number> {
  const r = await withTenant(pool, tenantId, (c) => c.query("SELECT coalesce(max(free_vram_gb), 0)::int AS v FROM fleet_free()"));
  return r.rows[0].v as number;
}

export async function routeAndSubmit(pool: Pool, s: Omit<Submission, "checkpointId" | "manifestSha256" | "role" | "kind"> & { kind: Kind; role?: "draft" | "suggest" | "critique"; quality?: "preview" | "cinematic"; shotId?: string }): Promise<{ decision: Decision; accepted: Accepted }> {
  // A retry of work that was already accepted is a replay of that decision, not a new routing question: asking the router again would depend on how much
  // capacity is free and which models are approved right now, and could refuse the retry or send it to a different model (which then looks like a different request).
  const prior = await withTenant(pool, s.tenantId, async (c) => (await c.query(
    "SELECT i.checkpoint_id, i.manifest_sha256, i.role, i.estimate_micros, i.routing_intent, m.family FROM inference_requests i JOIN model_checkpoints m ON m.id = i.checkpoint_id WHERE i.idempotency_key = $1", [s.idempotencyKey])).rows[0]);
  const intent = { role: s.role ?? null, quality: s.quality ?? null, shot: s.shotId ?? null };
  if (prior) {
    // What the caller asked the router for is part of the request: the same key with a different role or quality is a different request, whichever model was chosen.
    if (prior.routing_intent && (prior.routing_intent.role !== intent.role || prior.routing_intent.quality !== intent.quality || (prior.routing_intent.shot ?? null) !== intent.shot)) throw new GatewayRefused("IDEMPOTENCY_CONFLICT", "That idempotency key was used for a different request.");
    const accepted = await submit(pool, { ...s, checkpointId: prior.checkpoint_id, manifestSha256: prior.manifest_sha256, role: prior.role, routingIntent: intent });   // the gateway still refuses a key reused for a different request
    return { decision: { chosen: { checkpointId: prior.checkpoint_id, manifestSha256: prior.manifest_sha256, role: prior.role, family: prior.family, estimateMicros: Number(prior.estimate_micros) }, considered: [] }, accepted };
  }
  const registry = await loadRegistry(pool, s.tenantId);
  const decision = route(registry, { kind: s.kind, role: s.role, quality: s.quality, seconds: Number(s.payload.seconds ?? 0) || undefined, territory: s.territory, use: s.use, availableVramGb: await fleetFreeVram(pool, s.tenantId) });
  const accepted = await submit(pool, { ...s, checkpointId: decision.chosen.checkpointId, manifestSha256: decision.chosen.manifestSha256, role: decision.chosen.role, routingIntent: intent });
  return { decision, accepted };
}
export { GatewayRefused };
