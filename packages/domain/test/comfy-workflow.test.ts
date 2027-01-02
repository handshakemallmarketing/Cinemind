import { describe, it, expect } from "vitest";
import { validateContract, contractHash, resolveDependencies, bindParameters, ContractInvalid, DependenciesUnmet, type WorkflowContract } from "../src/comfy-workflow";
import type { RegistryModel } from "../src/model-selection";

const REV = "a".repeat(40), SUM = "b".repeat(64), COMMIT = "c".repeat(40), REPO = "https://github.com/example-org/video-helper";
const good = (): WorkflowContract => ({ schema: "cm.comfy-workflow.v1", id: "preview-text-to-video", version: 1, description: "Synthetic fixture contract, not a real workflow.",
  graph: {
    "1": { class_type: "UNETLoader", inputs: { unet_name: { model: "video" } } },
    "2": { class_type: "CLIPTextEncode", inputs: { text: { param: "prompt" } } },
    "3": { class_type: "KSampler", inputs: { model: ["1", 0], positive: ["2", 0], seed: { param: "seed" }, steps: 20 } },
    "4": { class_type: "HelperSave", inputs: { images: ["3", 0] } },
  },
  parameters: [{ name: "prompt", type: "string", maxLength: 500 }, { name: "seed", type: "int", min: 0, max: 4294967295, default: 1 }],
  custom_nodes: [{ name: "video-helper", repo: REPO, commit: COMMIT, classes: ["HelperSave"] }],
  models: [{ slot: "video", family: "wan", role: "preview" }], outputs: [{ node: "4", kind: "video", mime: "video/mp4" }] });
const model = (o: Partial<RegistryModel & { family: string }> = {}) => ({ checkpointId: "ck1", family: "wan", publisherId: "x/y", role: "preview", alsoRoles: [], lifecycle: "simulation_approved", commercialUse: "allowed", rulesStatus: "structured",
  excludedTerritories: [], permittedUses: ["internal_testing"], prohibitedUses: [], artifactRevision: REV, manifestSha256: SUM, isSynthetic: true, version: 1, ...o }) as RegistryModel & { family: string };
const NEED = { mode: "simulation" as const, territory: "GH", use: "internal_testing" as const };
const approved = new Map([[REPO, COMMIT]]);
const problems = (f: () => unknown) => { try { f(); return []; } catch (e) { return (e as ContractInvalid).problems ?? [String(e)]; } };
const mut = (f: (c: any) => void) => { const c = structuredClone(good()) as any; f(c); return c as WorkflowContract; };

describe("ComfyUI workflow contracts", () => {
  it("a well-formed contract validates and has a stable hash that changes when anything changes", () => {
    validateContract(good()); const h = contractHash(good());
    expect(h).toMatch(/^[0-9a-f]{64}$/); expect(contractHash(good())).toBe(h);
    expect(contractHash(mut((c) => { c.graph["3"].inputs.steps = 21; }))).not.toBe(h);
    expect(contractHash(mut((c) => { c.version = 2; }))).not.toBe(h);
    const reordered = { ...good(), graph: Object.fromEntries(Object.entries(good().graph).reverse()) } as WorkflowContract; expect(contractHash(reordered)).toBe(h); // key order is not content
  });
  it("refuses structural faults: unknown class, missing node, cycle, self-feed, unused or undeclared things, no output", () => {
    const cases: [string, (c: any) => void, RegExp][] = [
      ["unknown class", (c) => { c.graph["2"].class_type = "ExecuteShell"; }, /neither a core node/],
      ["missing node", (c) => { c.graph["3"].inputs.model = ["9", 0]; }, /missing node 9/],
      ["cycle", (c) => { c.graph["1"].inputs.extra = ["3", 0]; }, /cycle/],
      ["self feed", (c) => { c.graph["2"].inputs.x = ["2", 0]; }, /feeds itself/],
      ["undeclared param", (c) => { c.graph["2"].inputs.text = { param: "nope" }; }, /undeclared parameter/],
      ["unused param", (c) => { c.parameters.push({ name: "spare", type: "int" }); }, /declared but no node uses it/],
      ["undeclared slot", (c) => { c.graph["1"].inputs.unet_name = { model: "other" }; }, /undeclared model slot/],
      ["unused slot", (c) => { c.models.push({ slot: "extra", family: "qwen", role: "draft" }); }, /Model slot extra is declared but no node uses it/],
      ["unused custom node", (c) => { c.graph["4"].class_type = "SaveImage"; }, /listed but no node uses it/],
      ["no output", (c) => { c.outputs = []; }, /at least one output/],
      ["bad output node", (c) => { c.outputs[0].node = "77"; }, /Output node 77/],
      ["bad schema", (c) => { c.schema = "v0"; }, /Unknown contract schema/],
    ];
    for (const [name, f, re] of cases) expect(problems(() => validateContract(mut(f))).join(" | "), name).toMatch(re);
  });
  it("refuses unsafe literals and unpinned or foreign custom nodes", () => {
    for (const lit of ["https://evil.example/x.safetensors", "../../etc/passwd", "/etc/passwd", "C:\\Windows\\x", "file://x"])
      expect(problems(() => validateContract(mut((c) => { c.graph["3"].inputs.note = lit; }))).join(), lit).toMatch(/path or address/);
    expect(problems(() => validateContract(mut((c) => { c.custom_nodes[0].commit = "main"; }))).join()).toMatch(/40-character commit/);
    expect(problems(() => validateContract(mut((c) => { c.custom_nodes[0].commit = "v1.2.3"; }))).join()).toMatch(/40-character commit/);
    expect(problems(() => validateContract(mut((c) => { c.custom_nodes[0].repo = "http://example.com/x"; }))).join()).toMatch(/https GitHub/);
  });
  it("dependencies resolve to the registry checkpoint, and every way of not being allowed is reported, not skipped", () => {
    const b = resolveDependencies(good(), [model()], approved, NEED);
    expect(b).toEqual([{ slot: "video", checkpointId: "ck1", revision: REV, manifestSha256: SUM }]);
    const fail = (reg: ReturnType<typeof model>[], appr = approved, need = NEED) => { try { resolveDependencies(good(), reg, appr, need); return []; } catch (e) { return (e as DependenciesUnmet).problems.map((x) => x.kind); } };
    expect(fail([model({ lifecycle: "discovered" })])).toEqual(["model_refused"]);
    expect(fail([model({ commercialUse: "unverified" })])).toEqual(["model_refused"]);
    expect(fail([model({ family: "hunyuan" })])).toEqual(["model_unavailable"]);                    // another family is never substituted
    expect(fail([], approved)).toEqual(["model_unavailable"]);
    expect(fail([model({ artifactRevision: null })])).toEqual(["model_refused"]);
    expect(fail([model()], new Map())).toEqual(["custom_node_not_approved"]);
    expect(fail([model()], new Map([[REPO, "d".repeat(40)]]))).toEqual(["custom_node_commit_differs"]);
    expect(fail([model({ excludedTerritories: ["KP"] })], approved, { ...NEED, territory: "KP" } as typeof NEED)).toEqual(["model_refused"]);
    expect(fail([model()], new Map(), NEED).length + fail([model({ lifecycle: "suspended" })], new Map()).length).toBe(3); // node and model problems are both listed
    expect(() => resolveDependencies(good(), [model()], approved, { ...NEED, mode: "live" as never })).toThrow(); // live is never available
    // the first usable checkpoint wins; an unusable earlier one does not hide a usable later one
    expect(resolveDependencies(good(), [model({ checkpointId: "bad", lifecycle: "suspended" }), model({ checkpointId: "ok" })], approved, NEED)[0]!.checkpointId).toBe("ok");
  });
  it("binding fills parameters and models, and refuses missing, unknown, mistyped, out-of-range and path-like values", () => {
    const b = resolveDependencies(good(), [model()], approved, NEED);
    const g = bindParameters(good(), { prompt: "a lantern on a table" }, b);
    expect(g["2"]!.inputs.text).toBe("a lantern on a table"); expect(g["3"]!.inputs.seed).toBe(1); expect(g["1"]!.inputs.unet_name).toBe(`registry:ck1@${REV.slice(0, 12)}`);
    const bad = (v: Record<string, unknown>) => problems(() => bindParameters(good(), v, b)).join(" | ");
    expect(bad({})).toMatch(/prompt is required/);
    expect(bad({ prompt: "x", extra: 1 })).toMatch(/Unknown parameter extra/);
    expect(bad({ prompt: 5 })).toMatch(/must be text/);
    expect(bad({ prompt: "x".repeat(501) })).toMatch(/at most 500/);
    expect(bad({ prompt: "https://x.example/a" })).toMatch(/no path or address/);
    expect(bad({ prompt: "x", seed: -1 })).toMatch(/seed must be/);
    expect(bad({ prompt: "x", seed: 1.5 })).toMatch(/whole number/);
    expect(bad({ prompt: "x", seed: Number.NaN })).toMatch(/seed must be/);
    expect(problems(() => bindParameters(good(), { prompt: "x" }, [])).join()).toMatch(/no resolved checkpoint/);
  });
});
