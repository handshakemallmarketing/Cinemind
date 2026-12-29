import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { withTenant } from "../../../packages/db/src/withTenant";
import { assetVersion } from "./helpers-cast";
import { manifestOf } from "./dna-fixture";
import { continuityScore, DNA_SCHEMA_V2, identityPart, validateManifest, type DnaManifest } from "../src/dna-schema";

// Character DNA 2.0, with synthetic fictional characters only.
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string;
const PA = "00000000-0000-0000-0000-0000000000a1";
const h = () => ({ authorization: `Bearer test:${A}:${PA}` });
const mkChar = async (project?: string) => {
  const actor = (await srv.inject({ method: "POST", url: "/v1/actors", headers: h(), payload: { identity_type: "synthetic", name: "Synthetic Ines" } })).json().id;
  const p = project ?? (await srv.inject({ method: "POST", url: "/v1/projects", headers: h(), payload: { brief: "p" } })).json().id;
  return { project: p as string, id: (await srv.inject({ method: "POST", url: `/v1/projects/${p}/characters`, headers: h(), payload: { actor_id: actor, role_name: "Ines" } })).json().id as string };
};
const save = (cid: string, base: number, manifest: object, refs: string[]) => srv.inject({ method: "POST", url: `/v1/characters/${cid}/dna-versions`, headers: h(), payload: { base_version: base, manifest, reference_asset_version_ids: refs } });
const v2 = (refs: string[], extra: object = {}) => ({ ...manifestOf(refs, "v2"), schema: DNA_SCHEMA_V2, ...extra });

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner')", [A, PA]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

describe("Character DNA 2.0", () => {
  it("keeps version 1 characters valid and refuses version 2 fields on them", () => {
    expect(validateManifest(manifestOf([])).ok).toBe(true);
    const r = validateManifest({ ...manifestOf([]), facial_structure: { jaw: "square" } });
    expect(r.ok).toBe(false); if (!r.ok) expect(r.problems[0]).toMatchObject({ path: "/facial_structure" });
  });
  it("carries face, body, age variations, accessories, expressions, heritage and model conditioning, and validates each", async () => {
    const a = await assetVersion(owner, A), b = await assetVersion(owner, A), lora = await assetVersion(owner, A);
    const { id } = await mkChar();
    const m = v2([a, b], {
      facial_structure: { face_shape: "oval", jaw: "soft" }, body_proportions: { build: "slight", posture: "upright" },
      age_variations: [{ label: "young", apparent_age: 19, description: "Same face, rounder cheeks", approved: true }], accessories: [{ name: "brass compass", description: "worn on a chain" }],
      expressions: [{ name: "wary", reference_asset_version_id: b }], heritage: { historical_period: "1890s harbour town", cultural_attributes: ["fisher family"] },
      model_conditioning: [{ family: "wan", asset_version_id: lora, kind: "lora", approved: true }], continuity_contract: { required_attributes: ["hair", "eyes"], min_score: 1 },
      physical: { hair: "black, braided", eyes: "grey" },
    });
    const ok = await save(id, 0, m, [a, b]); expect(ok.statusCode, JSON.stringify(ok.json())).toBe(201);
    const bad = validateManifest({ ...m, model_conditioning: [{ family: "nonsense", asset_version_id: "x", kind: "lora", approved: "yes" }], continuity_contract: { required_attributes: [], min_score: 2 } });
    expect(bad.ok).toBe(false); if (!bad.ok) expect(bad.problems.map((p) => p.path)).toEqual(expect.arrayContaining(["/model_conditioning/0/family", "/model_conditioning/0/asset_version_id", "/model_conditioning/0/approved", "/continuity_contract/required_attributes", "/continuity_contract/min_score"]));
  });
  it("identity survives switching model family: changing only the model conditioning does not change who the character is", async () => {
    const a = await assetVersion(owner, A), lora = await assetVersion(owner, A), lora2 = await assetVersion(owner, A);
    const base = v2([a], { model_conditioning: [{ family: "wan", asset_version_id: lora, kind: "lora", approved: true }] }) as unknown as DnaManifest;
    const other = { ...base, model_conditioning: [{ family: "hunyuan", asset_version_id: lora2, kind: "embedding", approved: true }] } as DnaManifest;
    expect(identityPart(base)).toEqual(identityPart(other));
    const { id } = await mkChar();
    const one = await save(id, 0, base, [a]), two = await save(id, 1, other, [a]);
    const hashes = (await owner.query("SELECT hash FROM identity_versions WHERE character_id=$1 ORDER BY version_no", [id])).rows.map((r) => r.hash);
    expect(one.statusCode).toBe(201); expect(two.statusCode).toBe(201); expect(hashes[0]).toBe(hashes[1]);
  });
  it("a reference already used by a character in another project is refused, and reuse inside the same project is allowed", async () => {
    const shared = await assetVersion(owner, A);
    const first = await mkChar(); expect((await save(first.id, 0, manifestOf([shared], "p1"), [shared])).statusCode).toBe(201);
    const sameProject = await mkChar(first.project); expect((await save(sameProject.id, 0, manifestOf([shared], "p1b"), [shared])).statusCode).toBe(201);
    const other = await mkChar(); const r = await save(other.id, 0, manifestOf([shared], "p2"), [shared]);
    expect(r.statusCode).toBe(422); expect(r.json().code).toBe("REFERENCE_LEAK");
    expect((await owner.query("SELECT count(*)::int AS n FROM identity_versions WHERE character_id=$1", [other.id])).rows[0].n).toBe(0);
  });
  // CM-009A review round 2 (Codex, reviewing 4e7aa29): the picture an expression points at is held to the same cross-project rule as every other reference.
  it("a picture used by a character in another project is refused when it is named only by an expression, and the same picture is fine inside its own project", async () => {
    const shared = await assetVersion(owner, A), mine = await assetVersion(owner, A);
    const first = await mkChar(); expect((await save(first.id, 0, manifestOf([shared], "x1"), [shared])).statusCode).toBe(201);
    const other = await mkChar();
    const leak = await save(other.id, 0, v2([mine], { expressions: [{ name: "wary", reference_asset_version_id: shared }] }), [mine]);
    expect(leak.statusCode).toBe(422); expect(leak.json().code).toBe("REFERENCE_LEAK");
    expect(JSON.stringify(leak.json().problems)).toContain("/expressions/0/reference_asset_version_id");
    expect((await owner.query("SELECT count(*)::int AS n FROM identity_versions WHERE character_id=$1", [other.id])).rows[0].n).toBe(0);
    const sameProject = await mkChar(first.project);
    expect((await save(sameProject.id, 0, v2([mine], { expressions: [{ name: "wary", reference_asset_version_id: shared }] }), [mine])).statusCode).toBe(201);
  });
  it("a character cannot be approved while its model conditioning is unapproved", async () => {
    const a = await assetVersion(owner, A), lora = await assetVersion(owner, A);
    const { id } = await mkChar(); expect((await save(id, 0, v2([a], { model_conditioning: [{ family: "wan", asset_version_id: lora, kind: "lora", approved: false }] }), [a])).statusCode).toBe(201);
    const ver = (await owner.query("SELECT artifact_version_id FROM identity_versions WHERE character_id=$1", [id])).rows[0].artifact_version_id;
    const { dnaApprovalBlockers } = await import("../src/dna-checks");
    const blockers = await withTenant(app, A, (c) => dnaApprovalBlockers(c, ver));
    expect(blockers.map((x) => x.path)).toContain("/model_conditioning/0");
  });
  it("scores continuity against the contract and never passes a shot with a missing or contradicting attribute", () => {
    const m = v2([], { physical: { hair: "black, braided", eyes: "grey" }, continuity_contract: { required_attributes: ["hair", "eyes"], min_score: 1 } }) as unknown as DnaManifest;
    expect(continuityScore(m, { hair: "Black, braided", eyes: "grey" })).toMatchObject({ score: 1, pass: true });
    expect(continuityScore(m, { hair: "blond", eyes: "grey" })).toMatchObject({ score: 0.5, pass: false, mismatched: ["hair"] });
    expect(continuityScore(m, { eyes: "grey" })).toMatchObject({ pass: false, missing: ["hair"] });
    expect(continuityScore(manifestOf([]) as unknown as DnaManifest, {}).pass).toBe(false);
  });
});
