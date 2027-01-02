import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { validateManifest, approvalProblems, identityPart, DNA_SCHEMA } from "../src/dna-schema";
import { registerVersion } from "../src/graph";
import { assetVersion } from "./helpers-cast";
import { manifestOf } from "./dna-fixture";

const ID = "11111111-1111-4111-8111-111111111111";
const base = (over: object = {}) => ({ ...manifestOf([ID]), ...over });
const paths = (m: unknown) => { const r = validateManifest(m); return r.ok ? [] : r.problems.map((p) => p.path); };

describe("character manifest schema (CM-D07)", () => {
  it("accepts a full, well-formed manifest", () => {
    const full = base({
      physical: { height_cm: 170, build: "slight", hair: "grey", eyes: "brown", distinguishing_marks: ["scar on left hand"] },
      age_portrayal: { apparent_age_min: 60, apparent_age_max: 70 },
      performance: { movement: "slow", speech_pattern: "measured", mannerisms: ["rubs her thumb"] },
      wardrobe: [{ name: "market", description: "linen dress", makeup: "none" }],
      voice: { description: "low", language: "en-GB", pronunciations: [{ text: "Elmina", respelling: "el-MEE-nah" }] },
      prohibited_changes: ["never younger than 55"],
      provider_bindings: [{ provider: "example-provider", binding_ref: "opaque-123" }],
    });
    expect(validateManifest(full)).toMatchObject({ ok: true });
  });
  it("rejects unknown fields at every level, so nothing is silently dropped", () => {
    expect(paths(base({ mood: "x" }))).toContain("/mood");
    expect(paths(base({ identity: { display_name: "A", nickname: "B" } }))).toContain("/identity/nickname");
    expect(paths(base({ physical: { hair: "x", tattoos: 3 } }))).toContain("/physical/tattoos");
  });
  it("requires the schema marker, a name, references and provenance", () => {
    expect(paths({})).toEqual(expect.arrayContaining(["/schema", "/identity", "/references", "/provenance"]));
    expect(paths(base({ schema: "old" }))).toContain("/schema");
    expect(paths(base({ identity: { display_name: "  " } }))).toContain("/identity/display_name");
  });
  it("checks ranges and types", () => {
    expect(paths(base({ physical: { height_cm: 5000 } }))).toContain("/physical/height_cm");
    expect(paths(base({ physical: { height_cm: 170.5 } }))).toContain("/physical/height_cm");
    expect(paths(base({ age_portrayal: { apparent_age_min: 70, apparent_age_max: 60 } }))).toContain("/age_portrayal");
    expect(paths(base({ age_portrayal: { apparent_age_min: 60 } }))).toContain("/age_portrayal");
    expect(paths(base({ voice: { language: "English please" } }))).toContain("/voice/language");
    expect(paths(base({ prohibited_changes: [1] }))).toContain("/prohibited_changes/0");
    expect(paths(base({ identity: { display_name: "A\u0000B" } }))).toContain("/identity/display_name");
  });
  it("checks reference roles, expressions and duplicates", () => {
    expect(paths(base({ references: [{ asset_version_id: ID, role: "selfie" }] }))).toContain("/references/0/role");
    expect(paths(base({ references: [{ asset_version_id: "nope", role: "front" }] }))).toContain("/references/0/asset_version_id");
    expect(paths(base({ references: [{ asset_version_id: ID, role: "expression" }] }))).toContain("/references/0/expression");
    expect(paths(base({ references: [{ asset_version_id: ID, role: "front", expression: "joy" }] }))).toContain("/references/0/expression");
    expect(paths(base({ references: [{ asset_version_id: ID, role: "front" }, { asset_version_id: ID, role: "profile_left" }] }))).toContain("/references/1/asset_version_id");
    expect(validateManifest(base({ references: [{ asset_version_id: ID, role: "expression", expression: "joy" }] })).ok).toBe(true);
  });
  it("requires an AI-proposed origin to say exactly what the AI proposed", () => {
    expect(paths(base({ provenance: { origin: "ai_proposed" } }))).toContain("/provenance/ai_proposed_paths");
    expect(paths(base({ provenance: { origin: "ai_proposed", ai_proposed_paths: ["hair"] } }))).toContain("/provenance/ai_proposed_paths/0");
    expect(paths(base({ provenance: { origin: "guess" } }))).toContain("/provenance/origin");
  });
  it("refuses non-objects, huge lists and bad binding names", () => {
    expect(validateManifest([]).ok).toBe(false);
    expect(validateManifest(null).ok).toBe(false);
    expect(paths(base({ prohibited_changes: Array(65).fill("x") }))).toContain("/prohibited_changes");
    expect(paths(base({ provider_bindings: [{ provider: "Bad Name", binding_ref: "x" }] }))).toContain("/provider_bindings/0/provider");
  });
  it("holds a character back from approval until a front view exists and AI proposals are confirmed", () => {
    const noFront = validateManifest(base({ references: [{ asset_version_id: ID, role: "profile_left" }] }));
    expect(noFront.ok && approvalProblems(noFront.value).map((p) => p.message).join()).toMatch(/front/);
    const ai = validateManifest(base({ provenance: { origin: "ai_proposed", ai_proposed_paths: ["/physical/hair"] } }));
    expect(ai.ok && approvalProblems(ai.value).length).toBe(1);
    const good = validateManifest(base());
    expect(good.ok && approvalProblems(good.value)).toEqual([]);
  });
  it("PR #4 thread 5026978621: a manifest whose origin is AI-proposed can be approved once a person has confirmed every proposal", () => {
    // Before the fix, the origin required a nonempty list while approval required an empty one, so no such manifest could ever be approved.
    const confirmed = validateManifest(base({ provenance: { origin: "ai_proposed", ai_proposed_paths: [], ai_confirmed: true } }));
    expect(confirmed.ok).toBe(true);
    expect(confirmed.ok && approvalProblems(confirmed.value)).toEqual([]);
    // Confirmation must be explicit: an empty list alone is not a confirmation, and a confirmation with items still listed is contradictory.
    expect(paths(base({ provenance: { origin: "ai_proposed", ai_proposed_paths: [] } }))).toContain("/provenance/ai_proposed_paths");
    expect(paths(base({ provenance: { origin: "ai_proposed", ai_proposed_paths: ["/physical/hair"], ai_confirmed: true } }))).toContain("/provenance/ai_confirmed");
    expect(paths(base({ provenance: { origin: "ai_proposed", ai_proposed_paths: [], ai_confirmed: "yes" } }))).toContain("/provenance/ai_confirmed");
  });
  it("keeps provider bindings out of who the character is", () => {
    const a = validateManifest(base({ provider_bindings: [{ provider: "one", binding_ref: "x" }] }));
    const b = validateManifest(base({ provider_bindings: [{ provider: "two", binding_ref: "y" }] }));
    expect(a.ok && b.ok && JSON.stringify(identityPart(a.value))).toBe(a.ok && b.ok ? JSON.stringify(identityPart(b.value)) : "");
    expect(DNA_SCHEMA).toBe("cm.character-dna.v1");
  });
});

describe("character manifest through the API", () => {
  let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, cid: string;
  const PA = "00000000-0000-0000-0000-0000000000a1";
  const h = () => ({ authorization: `Bearer test:${A}:${PA}` });
  const post = (url: string, payload: object) => srv.inject({ method: "POST", url, headers: h(), payload });
  const save = (base_version: number, manifest: object, refs: string[]) => post(`/v1/characters/${cid}/dna-versions`, { base_version, manifest, reference_asset_version_ids: refs });
  beforeAll(async () => {
    ({ owner, app } = await freshDb());
    A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
    await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner')", [A, PA]);
    srv = await buildServer({ pool: app, allowTestSessions: true });
    const actor = (await post("/v1/actors", { identity_type: "synthetic", name: "S" })).json().id;
    const p = (await post("/v1/projects", { brief: "p" })).json().id;
    cid = (await post(`/v1/projects/${p}/characters`, { actor_id: actor, role_name: "K" })).json().id;
  });
  afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

  it("answers 422 with every problem listed and saves nothing", async () => {
    const r = await save(0, { schema: "x", mood: 1 }, []);
    expect(r.statusCode).toBe(422);
    expect(r.json().code).toBe("INVALID_MANIFEST");
    expect(r.json().problems.map((p: { path: string }) => p.path)).toEqual(expect.arrayContaining(["/schema", "/mood", "/identity", "/references", "/provenance"]));
    expect((await owner.query("SELECT count(*)::int n FROM identity_versions WHERE character_id=$1", [cid])).rows[0].n).toBe(0);
  });
  it("refuses a request whose file list differs from the manifest's references", async () => {
    const a = await assetVersion(owner, A), b = await assetVersion(owner, A);
    expect((await save(0, manifestOf([a]), [a, b])).statusCode).toBe(422);
    expect((await save(0, manifestOf([a]), [])).statusCode).toBe(422);
  });
  it("refuses a picture role on an audio file and a voice sample on a picture", async () => {
    const pic = await assetVersion(owner, A), snd = await assetVersion(owner, A);
    await owner.query("UPDATE asset_versions SET mime='audio/wav' WHERE id=$1", [snd]);
    const wrong = await save(0, { ...manifestOf([snd]), references: [{ asset_version_id: snd, role: "front" }] }, [snd]);
    expect(wrong.statusCode).toBe(422);
    expect(wrong.json().problems[0].message).toMatch(/must be a picture/);
    const wrong2 = await save(0, { ...manifestOf([pic]), references: [{ asset_version_id: pic, role: "voice_sample" }] }, [pic]);
    expect(wrong2.json().problems[0].message).toMatch(/must be audio/);
    const ok = await save(0, { ...manifestOf([pic]), references: [{ asset_version_id: pic, role: "front" }, { asset_version_id: snd, role: "voice_sample" }] }, [pic, snd]);
    expect(ok.statusCode).toBe(201);
  });
  it("hashes provider bindings out of identity: changing one does not change the character's hash", async () => {
    const r = await assetVersion(owner, A);
    const v1 = (await save(1, { ...manifestOf([r], "same"), provider_bindings: [{ provider: "one", binding_ref: "x" }] }, [r])).json();
    const v2 = (await save(2, { ...manifestOf([r], "same"), provider_bindings: [{ provider: "two", binding_ref: "y" }] }, [r])).json();
    const hashes = (await owner.query("SELECT hash FROM artifact_versions WHERE id = ANY($1)", [[v1.version_id, v2.version_id]])).rows.map((x) => x.hash);
    expect(hashes[0]).toBe(hashes[1]);
    const v3 = (await save(3, manifestOf([r], "different"), [r])).json();
    expect((await owner.query("SELECT hash FROM artifact_versions WHERE id=$1", [v3.version_id])).rows[0].hash).not.toBe(hashes[0]);
  });
  it("blocks approval of a character with no front view, and of unconfirmed AI details; allows a complete one", async () => {
    const r = await assetVersion(owner, A);
    const approve = (v: { version_id: string }) => owner.query("SELECT hash FROM artifact_versions WHERE id=$1", [v.version_id]).then((q) => post("/v1/approvals", { subject_version_id: v.version_id, hash: q.rows[0].hash, decision: "APPROVED" }));
    const grant = await post("/v1/rights", { subject: { kind: "asset_version", id: r }, source: "licence", purposes: ["internal_review", "live_generation"] });
    expect(grant.statusCode).toBe(201);
    const side = (await save(4, { ...manifestOf([r]), references: [{ asset_version_id: r, role: "profile_left" }] }, [r])).json();
    const a1 = await approve(side);
    expect(a1.statusCode).toBe(409); expect(a1.json().code).toBe("DNA_NOT_READY"); expect(a1.json().problems[0].message).toMatch(/front/);
    const ai = (await save(5, { ...manifestOf([r], 9), provenance: { origin: "ai_proposed", ai_proposed_paths: ["/physical/hair"] } }, [r])).json();
    const a2 = await approve(ai);
    expect(a2.statusCode).toBe(409); expect(a2.json().problems[0].message).toMatch(/AI/);
    const good = (await save(6, manifestOf([r], 10), [r])).json();
    expect((await approve(good)).statusCode).toBe(201);
  });
  it("tells the owner when an older, free-form version cannot be approved", async () => {
    // A version written before the schema existed, inserted the way an old row would be.
    const r = await assetVersion(owner, A);
    expect((await post("/v1/rights", { subject: { kind: "asset_version", id: r }, source: "licence", purposes: ["internal_review", "live_generation"] })).statusCode).toBe(201);
    const cur = (await owner.query("SELECT COALESCE(max(version_no),0)::int v FROM identity_versions WHERE character_id=$1", [cid])).rows[0].v;
    const c = await owner.connect();
    let versionId = "", hash = "";
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      const reg = await registerVersion(c, { tenantId: A, principalId: PA, kind: "character_dna", logicalId: cid, versionNo: cur + 1, hash: "legacy-hash" });
      const iv = await c.query("INSERT INTO identity_versions(tenant_id, kind, character_id, version_no, manifest, artifact_version_id, hash, created_by) VALUES ($1,'character_dna',$2,$3,$4,$5,'legacy-hash',$6) RETURNING id", [A, cid, cur + 1, { hair: "short" }, reg.id, PA]);
      await c.query("INSERT INTO identity_version_refs(tenant_id, identity_version_id, asset_version_id) VALUES ($1,$2,$3)", [A, iv.rows[0].id, r]);
      await c.query("COMMIT");
      versionId = reg.id; hash = "legacy-hash";
    } finally { c.release(); }
    const res = await post("/v1/approvals", { subject_version_id: versionId, hash, decision: "APPROVED" });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe("DNA_NOT_READY");
    expect(res.json().problems[0].message).toMatch(/predate/);
  });

  it("does not let an approval from before the schema vouch for a legacy character in a context", async () => {
    const r = await assetVersion(owner, A);
    expect((await post("/v1/rights", { subject: { kind: "asset_version", id: r }, source: "licence", purposes: ["internal_review", "live_generation"] })).statusCode).toBe(201);
    const cur = (await owner.query("SELECT COALESCE(max(version_no),0)::int v FROM identity_versions WHERE character_id=$1", [cid])).rows[0].v;
    const c = await owner.connect();
    let dnaV = "";
    try {
      await c.query("BEGIN");
      await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      const reg = await registerVersion(c, { tenantId: A, principalId: PA, kind: "character_dna", logicalId: cid, versionNo: cur + 1, hash: "legacy-2" });
      const iv = await c.query("INSERT INTO identity_versions(tenant_id, kind, character_id, version_no, manifest, artifact_version_id, hash, created_by) VALUES ($1,'character_dna',$2,$3,$4,$5,'legacy-2',$6) RETURNING id", [A, cid, cur + 1, { hair: "short" }, reg.id, PA]);
      await c.query("INSERT INTO identity_version_refs(tenant_id, identity_version_id, asset_version_id) VALUES ($1,$2,$3)", [A, iv.rows[0].id, r]);
      // An approval granted before the schema existed.
      await c.query("INSERT INTO approvals(tenant_id, subject_version_id, hash, decision, reviewer_id, role) VALUES ($1,$2,'legacy-2','APPROVED',$3,'owner')", [A, reg.id, PA]);
      await c.query("COMMIT");
      dnaV = reg.id;
    } finally { c.release(); }
    const proj = (await owner.query("SELECT project_id FROM characters WHERE id=$1", [cid])).rows[0].project_id as string;
    await post(`/v1/projects/${proj}/scripts`, { content: "words", base_revision: 0 });
    const sc = (await post(`/v1/projects/${proj}/scenes`, { position: 1 })).json().id as string;
    const shot = (await post(`/v1/scenes/${sc}/shots`, { duration_frames: 24 })).json().shot_id as string;
    const shotV = (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1 AND version_no=1", [shot])).rows[0].id as string;
    const ctx = await post(`/v1/shots/${shot}/production-contexts`, { shot_version_id: shotV, input_version_ids: [dnaV], base_revision: 0 });
    expect(ctx.statusCode).toBe(201);
    const ready = (await srv.inject({ method: "GET", url: `/v1/production-contexts/${ctx.json().id}/readiness`, headers: h() })).json();
    const codes = ready.creative_review.blockers.map((b: { code: string }) => b.code);
    expect(codes).toContain("INPUT_NOT_READY");
    expect(codes).not.toContain("INPUT_NOT_APPROVED"); // the old approval is still there; it just no longer counts for this
    expect(ready.creative_review.ready).toBe(false);
  });
});
