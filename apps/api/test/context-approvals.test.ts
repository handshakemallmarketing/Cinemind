import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { manifestOf } from "./dna-fixture";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const P = "00000000-0000-0000-0000-0000000000a1", E = "00000000-0000-0000-0000-0000000000a2", Q = "00000000-0000-0000-0000-0000000000b1";
const h = (t = A, p = P) => ({ authorization: `Bearer test:${t}:${p}` });
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner'),($1,$3,'editor'),($4,$5,'owner')", [A, P, E, B, Q]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });
const post = (url: string, payload: object, headers = h()) => srv.inject({ method: "POST", url, payload, headers });
const get = (url: string, headers = h()) => srv.inject({ method: "GET", url, headers });
const version = async (lid: string, n: number) => (await owner.query("SELECT id,hash FROM artifact_versions WHERE logical_id=$1 AND version_no=$2", [lid, n])).rows[0];

async function fixture() {
  const project = (await post("/v1/projects", { brief: "p" })).json().id;
  await post(`/v1/projects/${project}/scripts`, { content: "dialogue one", base_revision: 0 });
  const script = (await owner.query("SELECT id FROM scripts WHERE project_id=$1", [project])).rows[0].id;
  const scene = (await post(`/v1/projects/${project}/scenes`, { position: 1 })).json().id;
  const shot = (await post(`/v1/scenes/${scene}/shots`, { duration_frames: 24 })).json().shot_id;
  return { project, script, shot, shotV: await version(shot, 1), scriptV: await version(script, 1) };
}
const approveVersion = (v: { id: string; hash: string }) => post("/v1/approvals", { subject_version_id: v.id, hash: v.hash, decision: "APPROVED" });
const saveCtx = async (f: Awaited<ReturnType<typeof fixture>>, ids: string[], base = 0) =>
  (await post(`/v1/shots/${f.shot}/production-contexts`, { shot_version_id: f.shotV.id, input_version_ids: ids, base_revision: base })).json();
const decide = (ctxRow: { id: string; context_hash: string }, scope: string, decision = "APPROVED", headers = h(), extra: object = {}) =>
  post(`/v1/production-contexts/${ctxRow.id}/approvals`, { scope, decision, context_hash: ctxRow.context_hash, ...extra }, headers);

describe("CM-D04/D03: approvals bound to an exact production context", () => {
  it("approves creative review once the screenplay input is approved, and records the exact hash and approver", async () => {
    const f = await fixture(); const c = await saveCtx(f, [f.scriptV.id]);
    const r0 = (await get(`/v1/production-contexts/${c.id}/readiness`)).json();
    expect(r0.creative_review.ready).toBe(false);
    expect(r0.creative_review.blockers.map((b: { code: string }) => b.code)).toEqual(["INPUT_NOT_APPROVED"]);
    expect((await decide(c, "creative_review")).statusCode).toBe(409);
    expect((await approveVersion(f.scriptV)).statusCode).toBe(201);
    expect((await get(`/v1/production-contexts/${c.id}/readiness`)).json().creative_review.ready).toBe(true);
    const ok = await decide(c, "creative_review", "APPROVED", h(), { expires_at: new Date(Date.now() + 3600e3).toISOString() });
    expect(ok.statusCode).toBe(201);
    const list = (await get(`/v1/production-contexts/${c.id}/approvals`)).json();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ scope: "creative_review", decision: "APPROVED", approver_id: P, role: "owner", context_hash: c.context_hash, current: true });
  });

  it("stops counting an approval when a frozen input is replaced, with the reason in plain words", async () => {
    const f = await fixture(); await approveVersion(f.scriptV);
    const c = await saveCtx(f, [f.scriptV.id]); expect((await decide(c, "creative_review")).statusCode).toBe(201);
    await post(`/v1/projects/${f.project}/scripts`, { content: "changed dialogue", base_revision: 1 });
    const list = (await get(`/v1/production-contexts/${c.id}/approvals`)).json();
    expect(list[0].current).toBe(false);
    expect(list[0].not_current_because).toContain("inputs or rights changed");
    // The old manifest and the old approval are unchanged; a new decision needs a new context.
    expect((await get(`/v1/production-contexts/${c.id}`)).json().context_hash).toBe(c.context_hash);
    const r = (await get(`/v1/production-contexts/${c.id}/readiness`)).json();
    expect(r.creative_review.blockers.map((b: { code: string }) => b.code)).toContain("INPUT_REPLACED");
    expect((await decide(c, "creative_review")).statusCode).toBe(409);
  });

  it("refuses a decision on a superseded context and on a hash that is not the context's", async () => {
    const f = await fixture(); await approveVersion(f.scriptV);
    const c1 = await saveCtx(f, [f.scriptV.id]); const c2 = await saveCtx(f, [f.scriptV.id, (await version(f.project, 1)).id], 1);
    const old = await decide(c1, "creative_review");
    expect(old.statusCode).toBe(409); expect(old.json().blockers.map((b: { code: string }) => b.code)).toContain("CONTEXT_SUPERSEDED");
    const wrong = await post(`/v1/production-contexts/${c2.id}/approvals`, { scope: "creative_review", decision: "APPROVED", context_hash: "0".repeat(64) });
    expect(wrong.statusCode).toBe(409); expect(wrong.json().code).toBe("HASH_MISMATCH");
    await expect(owner.query("INSERT INTO context_approvals(tenant_id,shot_id,context_id,context_hash,scope,decision,approver_id,role,created_at) VALUES ($1,$2,$3,$4,'creative_review','APPROVED',$5,'owner',now())", [A, f.shot, c2.id, "1".repeat(64), P])).rejects.toThrow(/does not match/);
  });

  it("never grants generation authorization while storyboard, continuity and provider checks are unbuilt", async () => {
    const f = await fixture(); await approveVersion(f.scriptV);
    const c = await saveCtx(f, [f.scriptV.id]); await decide(c, "creative_review");
    const g = await decide(c, "generation_authorization");
    expect(g.statusCode).toBe(409);
    const codes = g.json().blockers.map((b: { code: string }) => b.code);
    expect(codes).toEqual(expect.arrayContaining(["STORYBOARD_MISSING", "CONTINUITY_SNAPSHOT_MISSING", "PROVIDER_CAPABILITY_UNAVAILABLE"]));
    expect(codes).not.toContain("CREATIVE_REVIEW_MISSING");
    expect((await get(`/v1/production-contexts/${c.id}/readiness`)).json().generation_authorization.ready).toBe(false);
    const take = await decide(c, "take_selection"); expect(take.statusCode).toBe(409);
    expect(take.json().blockers[0].code).toBe("SCOPE_UNAVAILABLE");
    expect((await decide(c, "final_export")).statusCode).toBe(409);
  });

  it("requires a creative review before generation is even considered", async () => {
    const f = await fixture(); await approveVersion(f.scriptV);
    const c = await saveCtx(f, [f.scriptV.id]);
    const g = await decide(c, "generation_authorization");
    expect(g.json().blockers.map((b: { code: string }) => b.code)).toContain("CREATIVE_REVIEW_MISSING");
  });

  it("blocks a character input that has no current approval", async () => {
    const f = await fixture(); await approveVersion(f.scriptV);
    const actor = (await post("/v1/actors", { identity_type: "synthetic", name: "S" })).json().id;
    const ch = (await post(`/v1/projects/${f.project}/characters`, { actor_id: actor, role_name: "Keeper" })).json().id;
    // No references: DNA with nothing behind it cannot be approved, so the context cannot be either.
    const dna = (await post(`/v1/characters/${ch}/dna-versions`, { base_version: 0, manifest: manifestOf([]), reference_asset_version_ids: [] })).json();
    const c = await saveCtx(f, [f.scriptV.id, dna.version_id]);
    const codes = (await get(`/v1/production-contexts/${c.id}/readiness`)).json().creative_review.blockers.map((b: { code: string }) => b.code);
    expect(codes).toEqual(expect.arrayContaining(["INPUT_NOT_APPROVED", "RIGHTS_NOT_CLEARED"]));
    expect((await decide(c, "creative_review")).statusCode).toBe(409);
  });

  it("lets only an owner or director decide, and revokes or overrides earlier approvals", async () => {
    const f = await fixture(); await approveVersion(f.scriptV);
    const c = await saveCtx(f, [f.scriptV.id]);
    expect((await decide(c, "creative_review", "APPROVED", h(A, E))).statusCode).toBe(403);
    const a1 = (await decide(c, "creative_review")).json().id;
    expect((await post(`/v1/context-approvals/${a1}/revoke`, { reason: "changed my mind" })).statusCode).toBe(200);
    expect((await post(`/v1/context-approvals/${a1}/revoke`, { reason: "again" })).statusCode).toBe(409);
    const a2 = (await decide(c, "creative_review")).json().id;
    expect((await decide(c, "creative_review", "REJECTED")).statusCode).toBe(201);
    const list = (await get(`/v1/production-contexts/${c.id}/approvals`)).json();
    expect(list.find((x: { id: string }) => x.id === a2).current).toBe(false);
    expect(list.find((x: { id: string }) => x.id === a2).not_current_because).toContain("revoked");
  });

  it("keeps contexts and approvals invisible to another company", async () => {
    const f = await fixture(); await approveVersion(f.scriptV);
    const c = await saveCtx(f, [f.scriptV.id]); const a = (await decide(c, "creative_review")).json().id;
    expect((await get(`/v1/production-contexts/${c.id}/readiness`, h(B, Q))).statusCode).toBe(404);
    expect((await get(`/v1/production-contexts/${c.id}/approvals`, h(B, Q))).statusCode).toBe(404);
    expect((await decide(c, "creative_review", "APPROVED", h(B, Q))).statusCode).toBe(404);
    expect((await post(`/v1/context-approvals/${a}/revoke`, { reason: "x" }, h(B, Q))).statusCode).toBe(404);
  });

  it("rejects an expiry in the past and a malformed request", async () => {
    const f = await fixture(); await approveVersion(f.scriptV); const c = await saveCtx(f, [f.scriptV.id]);
    expect((await decide(c, "creative_review", "APPROVED", h(), { expires_at: "2020-01-01T00:00:00Z" })).statusCode).toBe(422);
    expect((await decide(c, "nonsense")).statusCode).toBe(422);
  });
});
