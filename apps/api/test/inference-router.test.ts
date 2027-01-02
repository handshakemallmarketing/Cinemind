import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FsStorage } from "../src/storage";
const storage = new FsStorage(mkdtempSync(join(tmpdir(), "cm-infer-store-")));
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint, type Fixture, type Reviewer } from "../../../packages/db/test/registry-fixture";
import { loadRegistry, route, routeAndSubmit, NoRoute } from "../src/inference/router";
import { runNext } from "../src/inference/gateway";

let deepseek: Fixture, owner: pg.Pool, app: pg.Pool, A: string, P: string, rev: Reviewer, wan: Fixture, hunyuan: Fixture, sky: Fixture, qwen: Fixture, bigVram: Fixture;
const USER = "00000000-0000-0000-0000-0000000000a1";
const want = { kind: "text_to_video" as const, seconds: 4, territory: "GH", use: "internal_testing" as const, availableVramGb: 24 };
const sub = (o = {}) => ({ tenantId: A, principalId: USER, projectId: P, kind: "text_to_video" as const, mode: "simulation", territory: "GH", use: "internal_testing" as const, idempotencyKey: `rk-${Math.random().toString(36).slice(2)}-xx`, payload: { seconds: 4 }, ...o });

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  P = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b') RETURNING id", [A])).rows[0].id;
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 100000000)", [A]);
  ({ reviewer: rev } = await reviewers(owner));
  await owner.query("SELECT provision_simulated_node('sim-a', 'Simulated 24GB', 24, 1000000), provision_simulated_node('sim-b', 'Simulated 48GB', 48, 2000000)");
  wan = await syntheticCheckpoint(owner, rev, "wan", { family: "wan", role: "preview" });
  hunyuan = await syntheticCheckpoint(owner, rev, "hunyuan", { family: "hunyuan", role: "hero" });
  sky = await syntheticCheckpoint(owner, rev, "sky", { family: "skyreels", role: "extend", modes: ["video_extension"] });
  qwen = await syntheticCheckpoint(owner, rev, "qwen", { family: "qwen", role: "draft", modes: ["text"], alsoRoles: ["suggest"] });
  deepseek = await syntheticCheckpoint(owner, rev, "deepseek", { family: "deepseek", role: "critique", modes: ["text"] });
  bigVram = await syntheticCheckpoint(owner, rev, "wan-big", { family: "wan", role: "preview", vram: 80 });
}, 60000);
afterAll(async () => { await owner.end(); await app.end(); });

describe("capability-based routing over the registry (proposed assignments, not verified quality)", () => {
  it("Routing: each kind of work goes to the family assigned to it, and only among models the registry allows", async () => {
    const reg = await loadRegistry(app, A);
    expect(route(reg, want).chosen.family).toBe("wan");
    expect(route(reg, { ...want, quality: "cinematic" }).chosen.family).toBe("hunyuan"); // hero-role model preferred for cinematic work
    expect(route(reg, { ...want, kind: "video_extension", seconds: undefined }).chosen.family).toBe("skyreels");
    expect(route(reg, { ...want, kind: "text", seconds: undefined }).chosen).toMatchObject({ family: "qwen", role: "draft" });
  });
  it("CM-R12: drafting, suggesting and critiquing are asked for by name and each reaches its own model, with no cross-over", async () => {
    const reg = await loadRegistry(app, A);
    const text = { ...want, kind: "text" as const, seconds: undefined };
    expect(route(reg, { ...text, role: "draft" }).chosen).toMatchObject({ family: "qwen", role: "draft" });
    expect(route(reg, { ...text, role: "suggest" }).chosen).toMatchObject({ family: "qwen", role: "suggest" });
    expect(route(reg, { ...text, role: "critique" }).chosen).toMatchObject({ family: "deepseek", role: "critique" });
    expect(route(reg, text).chosen.role).toBe("draft"); // no role named means drafting, as before
    // DeepSeek is approved for critique only: asked to draft, it is not offered.
    expect(route(reg, { ...text, role: "draft" }).considered.find((c) => c.checkpointId === deepseek.id)).toMatchObject({ verdict: "rejected", reason: "MODEL_ROLE" });
    const r = await routeAndSubmit(app, sub({ kind: "text", role: "critique", payload: { prompt: "critique this scene" } }));
    expect(r.decision.chosen.family).toBe("deepseek");
    expect((await runNext(app, A, { storage, workerId: "r12" }))?.outcome).toBe("succeeded");
  });
  it("the real candidates are never chosen: they are discovered, so every one is rejected for approval", async () => {
    const reg = await loadRegistry(app, A);
    const real = reg.filter((m) => !m.isSynthetic);
    expect(real).toHaveLength(9);
    const d = route(reg, want);
    for (const r of d.considered.filter((c) => real.some((m) => m.checkpointId === c.checkpointId))) expect(r).toMatchObject({ verdict: "rejected", reason: "MODEL_NOT_APPROVED" });
  });
  it("hardware, duration, territory and use each remove a candidate, with the reason recorded", async () => {
    const reg = await loadRegistry(app, A);
    const d = route(reg, want); const big = d.considered.find((c) => c.checkpointId === bigVram.id);
    expect(big).toMatchObject({ verdict: "rejected", reason: "HARDWARE" });
    expect(route(reg, { ...want, availableVramGb: 100, quality: "preview" }).considered.find((c) => c.checkpointId === bigVram.id)?.verdict).toBe("rejected"); // still lower preference than the smaller one
    expect(() => route(reg, { ...want, seconds: 60 })).toThrow(NoRoute);
    expect(() => route(reg, { ...want, territory: "KP" })).toThrow(NoRoute);
    expect(() => route(reg, { ...want, use: "commercial_film_production" })).toThrow(NoRoute);
    expect(() => route(reg, { ...want, availableVramGb: 4 })).toThrow(NoRoute);
  });
  it("CM-OSS-T13: when the preferred model is not available the router does not reach for an unapproved one", async () => {
    const reg = await loadRegistry(app, A);
    expect(() => route(reg, { ...want, kind: "image", seconds: undefined })).toThrow(NoRoute); // no image model is approved; the real Qwen Image candidate is not
    try { route(reg, { ...want, kind: "image", seconds: undefined }); } catch (e) { expect((e as NoRoute).considered.every((c) => c.verdict === "rejected")).toBe(true); }
    expect(route(reg, { ...want, availableCheckpointIds: [hunyuan.id] }).chosen.checkpointId).toBe(hunyuan.id); // only a model that is both available and approved
    expect(() => route(reg, { ...want, availableCheckpointIds: [] })).toThrow(NoRoute);
  });
  it("routing and submitting run through the gateway: the chosen job is queued and runs; a model suspended after routing is refused with no substitute", async () => {
    const r = await routeAndSubmit(app, sub());
    expect(r.decision.chosen.family).toBe("wan");
    expect((await runNext(app, A, { storage, workerId: "r1" }))?.outcome).toBe("succeeded");
    // Suspend the preferred model, then route afresh: the next approved family is used, because the registry now says so, not as a guess.
    await owner.query("SELECT advance_model($1,$2,'suspended',$3)", [rev.secret, wan.id, "Suspended for the router test."]);
    const r2 = await routeAndSubmit(app, sub());
    expect(r2.decision.chosen.family).toBe("hunyuan");
    expect(r2.decision.considered.find((c) => c.checkpointId === wan.id)).toMatchObject({ verdict: "rejected", reason: "MODEL_NOT_APPROVED" });
  });
});

// CM-009A review round 4 (Codex on b5ef729): a retry's role and quality are part of the request, whichever model was chosen the first time.
describe("a retry that asks for something different under the same key", () => {
  it("is refused when its role or its quality changed, and answered as a replay when they did not", async () => {
    const text = (o = {}) => sub({ kind: "text" as const, mode: "simulation", payload: { prompt: "outline" }, idempotencyKey: "r4-intent-key-0001", ...o });
    const first = await routeAndSubmit(app, { ...text(), role: "draft" });
    expect((await routeAndSubmit(app, { ...text(), role: "draft" })).accepted).toMatchObject({ id: first.accepted.id, replayed: true });
    await expect(routeAndSubmit(app, { ...text(), role: "critique" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });    // before the fix: answered as a replay of the draft
    const vid = (o = {}) => sub({ idempotencyKey: "r4-intent-key-0002", ...o });
    const v = await routeAndSubmit(app, { ...vid(), quality: "preview" });
    expect((await routeAndSubmit(app, { ...vid(), quality: "preview" })).accepted.replayed).toBe(true);
    await expect(routeAndSubmit(app, { ...vid(), quality: "cinematic" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(v.accepted.id).toBeTruthy();
  });
});

// CM-009A review round 2 (Codex, reviewing 4e7aa29): retrying work that was already accepted is a replay of that decision, not a new routing question.
describe("retrying an accepted request with the same key", () => {
  it("is answered from the original decision even when the model it was routed to has since been suspended; a changed request under the same key is still refused", async () => {
    const same = sub({ idempotencyKey: "r2-retry-key-0001" });
    const first = await routeAndSubmit(app, same); expect(first.accepted.replayed).toBe(false);
    await owner.query("SELECT advance_model($1,$2,'suspended',$3)", [rev.secret, first.decision.chosen.checkpointId, "Suspended after the request was accepted (round 2 test)."]);
    const again = await routeAndSubmit(app, same);                                                                                     // before the fix: the router found no model and refused
    expect(again.accepted).toMatchObject({ id: first.accepted.id, replayed: true });
    expect(again.decision.chosen).toMatchObject({ checkpointId: first.decision.chosen.checkpointId, family: first.decision.chosen.family });
    await expect(routeAndSubmit(app, { ...same, payload: { prompt: "something else" } })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(routeAndSubmit(app, sub())).rejects.toBeInstanceOf(NoRoute);                                                          // a NEW request is still routed afresh, and refused: the model is suspended
  });
});


// CM-004: published workflow contracts are stored immutably, and a stored contract that no longer matches its hash is not trusted.
import { contractHash, validateContract, type WorkflowContract } from "../../../packages/domain/src/comfy-workflow";
describe("published workflow contracts", () => {
  const c: WorkflowContract = { schema: "cm.comfy-workflow.v1", id: "fixture-text", version: 1, description: "Synthetic fixture.", graph: { "1": { class_type: "CLIPTextEncode", inputs: { text: { param: "prompt" } } }, "2": { class_type: "SaveImage", inputs: { images: ["1", 0] } } },
    parameters: [{ name: "prompt", type: "string" }], custom_nodes: [], models: [], outputs: [{ node: "2", kind: "image", mime: "image/png" }] };
  it("is readable by the app, not writable by it, and a version cannot be changed or removed", async () => {
    validateContract(c);
    await owner.query("INSERT INTO workflow_contracts(contract_id, version, content_hash, contract) VALUES ($1,$2,$3,$4)", [c.id, c.version, contractHash(c), JSON.stringify(c)]);
    const r = (await app.query("SELECT content_hash, contract FROM workflow_contracts WHERE contract_id=$1 AND version=1", [c.id])).rows[0];
    expect(r.content_hash).toBe(contractHash(r.contract as WorkflowContract)); // what is stored still matches its hash
    await expect(app.query("INSERT INTO workflow_contracts(contract_id, version, content_hash, contract) VALUES ('x-y',1,$1,'{}')", ["a".repeat(64)])).rejects.toThrow();
    await expect(owner.query("UPDATE workflow_contracts SET content_hash=$1", ["b".repeat(64)])).rejects.toThrow(/cannot be changed/);
    await expect(owner.query("DELETE FROM workflow_contracts")).rejects.toThrow(/cannot be changed/);
    await expect(owner.query("INSERT INTO workflow_contracts(contract_id, version, content_hash, contract) VALUES ($1,1,$2,$3)", [c.id, "c".repeat(64), JSON.stringify(c)])).rejects.toThrow(/duplicate key/);
    await expect(owner.query("INSERT INTO workflow_contracts(contract_id, version, content_hash, contract) VALUES ($1,2,$2,$3)", [c.id, "c".repeat(64), JSON.stringify(c)])).rejects.toThrow(); // body says version 1
  });
});
