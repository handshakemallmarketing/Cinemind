// CM-004: versioned ComfyUI workflow contracts. A contract is the reviewed, hashed description of one workflow: its graph, the
// parameters a caller may set, the custom nodes it needs (each pinned to a commit) and the model slots it needs filled from the registry.
// Pure: nothing here starts ComfyUI, loads a model or touches the network. A contract that does not validate cannot be bound or run.
import { createHash } from "node:crypto";
import { assertUsable, ModelRefused, type Need, type RegistryModel, type Role } from "./model-selection";

export type Param = Readonly<{ name: string; type: "string" | "int" | "float" | "bool"; required?: boolean; min?: number; max?: number; maxLength?: number; default?: string | number | boolean }>;
export type Ref = readonly [string, number];                          // [node id, output index]
export type InputValue = string | number | boolean | Ref | { param: string } | { model: string };
export type WorkflowNode = Readonly<{ class_type: string; inputs: Readonly<Record<string, InputValue>> }>;
export type CustomNode = Readonly<{ name: string; repo: string; commit: string; classes: readonly string[] }>;
export type ModelSlot = Readonly<{ slot: string; family: string; role: Role }>;
export type OutputSpec = Readonly<{ node: string; kind: "video" | "image" | "text"; mime: string }>;
export type WorkflowContract = Readonly<{
  schema: "cm.comfy-workflow.v1"; id: string; version: number; description: string;
  graph: Readonly<Record<string, WorkflowNode>>; parameters: readonly Param[]; custom_nodes: readonly CustomNode[]; models: readonly ModelSlot[]; outputs: readonly OutputSpec[];
}>;

export class ContractInvalid extends Error { constructor(readonly problems: readonly string[]) { super(problems.join("; ")); } }

// The nodes that ship with ComfyUI itself and that contracts may use without a custom node. A name not here must come from a pinned custom node.
export const CORE_CLASSES: ReadonlySet<string> = new Set(["CheckpointLoaderSimple", "UNETLoader", "CLIPLoader", "VAELoader", "CLIPTextEncode", "KSampler", "EmptyLatentImage",
  "VAEDecode", "LoadImage", "SaveImage", "SaveAnimatedWEBP", "PreviewImage", "ImageScale", "LatentUpscale"]);
const SLUG = /^[a-z][a-z0-9-]{1,63}$/, NODE_ID = /^[A-Za-z0-9_]{1,32}$/, COMMIT = /^[a-f0-9]{40}$/, HTTPS_REPO = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const isRef = (v: unknown): v is Ref => Array.isArray(v) && v.length === 2 && typeof v[0] === "string" && Number.isInteger(v[1]) && v[1] >= 0;
const isParamRef = (v: unknown): v is { param: string } => !!v && typeof v === "object" && !Array.isArray(v) && "param" in v;
const isModelRef = (v: unknown): v is { model: string } => !!v && typeof v === "object" && !Array.isArray(v) && "model" in v;
// A literal may not smuggle a file path or a network address into the graph: files and models come only from slots and the library.
const badLiteral = (s: string) => /^[a-z][a-z0-9+.-]*:\/\//i.test(s) || s.includes("..") || /^[/\\]/.test(s) || /^[A-Za-z]:[\\/]/.test(s);

export function validateContract(c: WorkflowContract): void {
  const p: string[] = [];
  if (c.schema !== "cm.comfy-workflow.v1") p.push("Unknown contract schema.");
  if (!SLUG.test(c.id ?? "")) p.push("The contract id must be a lowercase slug.");
  if (!Number.isInteger(c.version) || c.version < 1) p.push("The version must be a whole number from 1.");
  const ids = Object.keys(c.graph ?? {});
  if (ids.length === 0 || ids.length > 200) p.push("A workflow has between 1 and 200 nodes.");
  const classes = new Set(CORE_CLASSES); const nodesSeen = new Set<string>();
  for (const n of c.custom_nodes ?? []) {
    if (!HTTPS_REPO.test(n.repo)) p.push(`Custom node ${n.name}: the source must be an https GitHub repository.`);
    if (!COMMIT.test(n.commit)) p.push(`Custom node ${n.name} must be pinned to a 40-character commit, not a branch or tag.`);
    if (nodesSeen.has(n.name)) p.push(`Custom node ${n.name} is listed twice.`); nodesSeen.add(n.name);
    if (!n.classes.length) p.push(`Custom node ${n.name} must list the classes it provides.`);
    for (const k of n.classes) classes.add(k);
  }
  const pnames = new Set<string>(); for (const q of c.parameters ?? []) { if (pnames.has(q.name)) p.push(`Parameter ${q.name} is declared twice.`); pnames.add(q.name); if (!/^[a-z][a-z0-9_]{0,40}$/.test(q.name)) p.push(`Parameter name ${q.name} is not allowed.`); }
  const slots = new Set<string>(); for (const m of c.models ?? []) { if (slots.has(m.slot)) p.push(`Model slot ${m.slot} is declared twice.`); slots.add(m.slot); }
  const usedParams = new Set<string>(), usedSlots = new Set<string>(), usedClasses = new Set<string>();
  for (const id of ids) {
    const n = c.graph[id]!;
    if (!NODE_ID.test(id)) p.push(`Node id ${id} is not allowed.`);
    if (!classes.has(n.class_type)) p.push(`Node ${id} uses ${n.class_type}, which is neither a core node nor from a pinned custom node.`); usedClasses.add(n.class_type);
    for (const [k, v] of Object.entries(n.inputs)) {
      if (isRef(v)) { if (!c.graph[v[0]]) p.push(`Node ${id} input ${k} points at missing node ${v[0]}.`); else if (v[0] === id) p.push(`Node ${id} feeds itself.`); }
      else if (isParamRef(v)) { if (!pnames.has(v.param)) p.push(`Node ${id} input ${k} uses undeclared parameter ${v.param}.`); usedParams.add(v.param); }
      else if (isModelRef(v)) { if (!slots.has(v.model)) p.push(`Node ${id} input ${k} uses undeclared model slot ${v.model}.`); usedSlots.add(v.model); }
      else if (typeof v === "string" && badLiteral(v)) p.push(`Node ${id} input ${k} contains a path or address; files and models come only from slots.`);
      else if (typeof v === "number" && !Number.isFinite(v)) p.push(`Node ${id} input ${k} is not a finite number.`);
    }
  }
  for (const q of pnames) if (!usedParams.has(q)) p.push(`Parameter ${q} is declared but no node uses it.`);
  for (const s of slots) if (!usedSlots.has(s)) p.push(`Model slot ${s} is declared but no node uses it.`);
  for (const n of c.custom_nodes ?? []) if (!n.classes.some((k) => usedClasses.has(k))) p.push(`Custom node ${n.name} is listed but no node uses it.`);
  // No cycles: depth-first over the references.
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => { if (state.get(id) === 2) return false; if (state.get(id) === 1) return true; state.set(id, 1);
    for (const v of Object.values(c.graph[id]?.inputs ?? {})) if (isRef(v) && c.graph[v[0]] && visit(v[0])) return true; state.set(id, 2); return false; };
  if (ids.some((id) => visit(id))) p.push("The graph contains a cycle.");
  if (!c.outputs?.length) p.push("A workflow must name at least one output.");
  for (const o of c.outputs ?? []) if (!c.graph[o.node]) p.push(`Output node ${o.node} does not exist.`);
  if (p.length) throw new ContractInvalid(p);
}

const canon = (v: unknown): unknown => Array.isArray(v) ? v.map(canon) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v;
// The hash identifies exactly this version's content. Two versions with the same id and version number but different content have different hashes.
export function contractHash(c: WorkflowContract): string { validateContract(c); return createHash("sha256").update(JSON.stringify(canon(c)), "utf8").digest("hex"); }

export type Approved = ReadonlyMap<string, string>; // repo -> the one commit the project has reviewed
export type SlotBinding = Readonly<{ slot: string; checkpointId: string; revision: string; manifestSha256: string }>;
export type DependencyProblem = Readonly<{ kind: "custom_node_not_approved" | "custom_node_commit_differs" | "model_unavailable" | "model_refused"; subject: string; detail: string }>;
export class DependenciesUnmet extends Error { constructor(readonly problems: readonly DependencyProblem[]) { super(problems.map((x) => x.detail).join("; ")); } }

// Checks that everything the workflow needs exists and is allowed *now*: each custom node is on the approved list at exactly its pinned
// commit, and each model slot has a registry checkpoint of the right family that passes assertUsable for the need. Picks the first usable,
// in the order given, and never substitutes a checkpoint of another family.
export function resolveDependencies(c: WorkflowContract, registry: readonly (RegistryModel & { family: string })[], approved: Approved, need: Omit<Need, "role">): SlotBinding[] {
  validateContract(c);
  const problems: DependencyProblem[] = [], out: SlotBinding[] = [];
  for (const n of c.custom_nodes) {
    const have = approved.get(n.repo);
    if (!have) problems.push({ kind: "custom_node_not_approved", subject: n.name, detail: `Custom node ${n.name} (${n.repo}) is not on the approved list.` });
    else if (have !== n.commit) problems.push({ kind: "custom_node_commit_differs", subject: n.name, detail: `Custom node ${n.name} is pinned to ${n.commit.slice(0, 8)}, but ${have.slice(0, 8)} is the reviewed one.` });
  }
  for (const m of c.models) {
    const cands = registry.filter((r) => r.family === m.family); let refused: string | null = null, bound: SlotBinding | null = null;
    for (const r of cands) {
      try { const ok = assertUsable(r, { ...need, role: m.role }); bound = { slot: m.slot, checkpointId: ok.checkpointId, revision: ok.artifactRevision!, manifestSha256: ok.manifestSha256! }; break; }
      catch (e) { if (!(e instanceof ModelRefused)) throw e; refused ??= e.code; }
    }
    if (bound) out.push(bound);
    else problems.push(cands.length ? { kind: "model_refused", subject: m.slot, detail: `No ${m.family} checkpoint can be used for ${m.slot}: ${refused}.` } : { kind: "model_unavailable", subject: m.slot, detail: `No ${m.family} checkpoint is registered for ${m.slot}.` });
  }
  if (problems.length) throw new DependenciesUnmet(problems);
  return out;
}

// Fills in the caller's values and the resolved models, producing the graph a runner would receive. Unknown, missing, mistyped or
// out-of-range values are refused, never coerced.
export function bindParameters(c: WorkflowContract, values: Readonly<Record<string, unknown>>, bindings: readonly SlotBinding[]): Record<string, WorkflowNode> {
  validateContract(c);
  const p: string[] = [], got = new Map<string, string | number | boolean>();
  for (const k of Object.keys(values)) if (!c.parameters.some((q) => q.name === k)) p.push(`Unknown parameter ${k}.`);
  for (const q of c.parameters) {
    const v = values[q.name] ?? q.default;
    if (v === undefined) { if (q.required !== false) p.push(`Parameter ${q.name} is required.`); continue; }
    if (q.type === "string") { if (typeof v !== "string" || v.length > (q.maxLength ?? 2000) || badLiteral(v)) { p.push(`Parameter ${q.name} must be text of at most ${q.maxLength ?? 2000} characters, with no path or address.`); continue; } }
    else if (q.type === "bool") { if (typeof v !== "boolean") { p.push(`Parameter ${q.name} must be true or false.`); continue; } }
    else { if (typeof v !== "number" || !Number.isFinite(v) || (q.type === "int" && !Number.isInteger(v)) || (q.min !== undefined && v < q.min) || (q.max !== undefined && v > q.max)) { p.push(`Parameter ${q.name} must be a ${q.type === "int" ? "whole " : ""}number between ${q.min ?? "-inf"} and ${q.max ?? "inf"}.`); continue; } }
    got.set(q.name, v);
  }
  for (const m of c.models) if (!bindings.some((b) => b.slot === m.slot)) p.push(`Model slot ${m.slot} has no resolved checkpoint.`);
  if (p.length) throw new ContractInvalid(p);
  const by = new Map(bindings.map((b) => [b.slot, b]));
  return Object.fromEntries(Object.entries(c.graph).map(([id, n]) => [id, { class_type: n.class_type, inputs: Object.fromEntries(Object.entries(n.inputs).map(([k, v]) =>
    [k, isParamRef(v) ? got.get(v.param)! : isModelRef(v) ? `registry:${by.get(v.model)!.checkpointId}@${by.get(v.model)!.revision.slice(0, 12)}` : v])) }]));
}
