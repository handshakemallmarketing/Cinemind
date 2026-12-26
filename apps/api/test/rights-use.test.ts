import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { withTenant } from "../../../packages/db/src/withTenant";
import { buildServer } from "../src/server";
import { scopeBlockers, useBlockers } from "../src/context-readiness";
import { assetVersion } from "./helpers-cast";
import { manifestOf } from "./dna-fixture";

// Rights say what they allow and where. A grant for one use or one place is not a grant for every use and every place.
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const PD = "00000000-0000-0000-0000-0000000000a3";
const PA = "00000000-0000-0000-0000-0000000000a1", PE = "00000000-0000-0000-0000-0000000000a2", PB = "00000000-0000-0000-0000-0000000000b1";
const call = (method: "GET" | "POST", url: string, payload?: object, who = PA, t = () => A) => srv.inject({ method, url, headers: { authorization: `Bearer test:${t()}:${who}` }, payload });
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner'),($1,$3,'editor'),($4,$5,'owner'),($1,$6,'director')", [A, PA, PE, B, PB, PD]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

// This file is about purposes and places, so a record that names a use that leaves the building has its consent proved and checked
// by a second person, as it would have to be. rights-consent.test.ts is about that step itself.
const grant = async (av: string, extra: object = {}) => {
  const r = await call("POST", "/v1/rights", { subject: { kind: "asset_version", id: av }, source: "licence", ...extra });
  const purposes = ((extra as { purposes?: string[] }).purposes ?? []);
  if (r.statusCode === 201 && purposes.some((p) => p !== "internal_review")) {
    const id = r.json().id as string;
    await call("POST", `/v1/rights/${id}/evidence`, { kind: "licence_agreement", document_sha256: "a".repeat(64), signatory: "Licensor", signed_on: "2026-01-01" });
    await call("POST", `/v1/rights/${id}/verifications`, { decision: "VERIFIED" }, PD);
  }
  return r;
};

// A character whose one reference picture is covered by whatever records the test adds, a shot, and a frozen context using them.
async function film() {
  const actor = (await call("POST", "/v1/actors", { identity_type: "synthetic", name: "S" })).json().id;
  const project = (await call("POST", "/v1/projects", { brief: "p" })).json().id as string;
  const scene = (await call("POST", `/v1/projects/${project}/scenes`, { position: 1 })).json().id;
  const character = (await call("POST", `/v1/projects/${project}/characters`, { actor_id: actor, role_name: "K" })).json().id as string;
  const ref = await assetVersion(owner, A);
  const dna = (await call("POST", `/v1/characters/${character}/dna-versions`, { base_version: 0, manifest: manifestOf([ref], 0), reference_asset_version_ids: [ref] })).json().version_id as string;
  const shot = (await call("POST", `/v1/scenes/${scene}/shots`, { duration_frames: 24 })).json().shot_id as string;
  const shotV = (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1 AND version_no=1", [shot])).rows[0].id as string;
  const ctx = (await call("POST", `/v1/shots/${shot}/production-contexts`, { shot_version_id: shotV, input_version_ids: [dna], base_revision: 0 })).json().id as string;
  return { project, ref, dna, shot, shotV, ctx };
}
const blockers = (ctx: string, use: "live_generation" | "private_export") => withTenant(app, A, (c) => useBlockers(c, ctx, use, new Date()));
const codes = (b: { code: string }[]) => b.map((x) => x.code);

describe("what a rights record has to say", () => {
  it("refuses a record that names no use, so silence is never read as 'everything'", async () => {
    const f = await film();
    const none = await grant(f.ref, {});
    expect(none.statusCode).toBe(422);
    expect(none.json().title).toBe("Say what these rights allow");
    expect((await grant(f.ref, { purposes: [] })).statusCode).toBe(422);
    const odd = await grant(f.ref, { purposes: ["everything"] });
    expect(odd.statusCode).toBe(422);
    expect(odd.json().title).toContain("everything");
  });
  it("refuses places that are not two-letter country codes or WORLD, and keeps what it accepts", async () => {
    const f = await film();
    for (const regions of [["Ghana"], ["gh"], ["GHA"], [""], "GH"]) expect((await grant(f.ref, { purposes: ["internal_review"], regions })).statusCode).toBe(422);
    const ok = await grant(f.ref, { purposes: ["internal_review", "internal_review", "private_export"], regions: ["GH", "GB", "GH"] });
    expect(ok.statusCode).toBe(201);
    const row = (await owner.query("SELECT purposes, regions FROM rights_records WHERE id=$1", [ok.json().id])).rows[0];
    expect(row.purposes).toEqual(["internal_review", "private_export"]);
    expect(row.regions).toEqual(["GH", "GB"]);
  });
  it("applies the same rule to rights given with a licensed actor", async () => {
    expect((await call("POST", "/v1/actors", { identity_type: "licensed", name: "L", rights: { source: "contract" } })).statusCode).toBe(422);
    expect((await call("POST", "/v1/actors", { identity_type: "licensed", name: "L", rights: { source: "contract", purposes: ["internal_review"] } })).statusCode).toBe(201);
  });
});

describe("a record covers only the uses it names", () => {
  it("lets work stay inside the company, but says sending to a provider needs its own permission", async () => {
    const f = await film();
    expect((await grant(f.ref, { purposes: ["internal_review"] })).statusCode).toBe(201);
    expect((await call("POST", "/v1/approvals", { subject_version_id: f.dna, hash: (await owner.query("SELECT hash FROM artifact_versions WHERE id=$1", [f.dna])).rows[0].hash, decision: "APPROVED" })).statusCode).toBe(201);
    const b = await blockers(f.ctx, "live_generation");
    expect(codes(b)).toEqual(["RIGHTS_PURPOSE_NOT_GRANTED"]);
    expect(b[0]!.ids).toEqual([f.ref]);
    expect(b[0]!.message).toContain("sending to a generation provider");
    // The same answer comes through the policy for generation.
    const all = await withTenant(app, A, (c) => scopeBlockers(c, f.ctx, "generation_authorization", new Date()));
    expect(codes(all)).toContain("RIGHTS_PURPOSE_NOT_GRANTED");
  });
  it("stops naming it as a problem once a record that names it is added", async () => {
    const f = await film();
    await grant(f.ref, { purposes: ["internal_review"] });
    expect(codes(await blockers(f.ctx, "live_generation"))).toEqual(["RIGHTS_PURPOSE_NOT_GRANTED"]);
    await grant(f.ref, { purposes: ["live_generation"] });
    expect(await blockers(f.ctx, "live_generation")).toEqual([]);
  });
  it("does not let a grant for generation alone stand in for internal review: no approval on it", async () => {
    const f = await film();
    await grant(f.ref, { purposes: ["live_generation"] });
    const hash = (await owner.query("SELECT hash FROM artifact_versions WHERE id=$1", [f.dna])).rows[0].hash;
    const r = await call("POST", "/v1/approvals", { subject_version_id: f.dna, hash, decision: "APPROVED" });
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe("RIGHTS_NOT_CLEARED");
    expect(r.json().detail).toContain("do not allow internal review");
    expect(r.json().uncleared[0].reason).toBe("purpose_not_granted");
  });
  it("treats an older record that names nothing as covering nothing, and says so rather than 'no rights'", async () => {
    const f = await film();
    const old = await grant(f.ref, { purposes: ["internal_review"] });
    await owner.query("UPDATE rights_records SET purposes='{}' WHERE id=$1", [old.json().id]);
    const hash = (await owner.query("SELECT hash FROM artifact_versions WHERE id=$1", [f.dna])).rows[0].hash;
    const r = await call("POST", "/v1/approvals", { subject_version_id: f.dna, hash, decision: "APPROVED" });
    expect(r.statusCode).toBe(409);
    expect(r.json().uncleared[0].reason).toBe("purpose_not_granted");
  });
  it("does not let a record for another use keep an approval alive across a gap in internal-review cover", async () => {
    const f = await film();
    const prior = (await grant(f.ref, { purposes: ["internal_review"] })).json().id as string;
    const hash = (await owner.query("SELECT hash FROM artifact_versions WHERE id=$1", [f.dna])).rows[0].hash;
    const ap = (await call("POST", "/v1/approvals", { subject_version_id: f.dna, hash, decision: "APPROVED" })).json().id as string;
    const next = (await grant(f.ref, { purposes: ["live_generation"], term_start: new Date(Date.now() + 86400000).toISOString() })).json().id as string;
    // The first record ends yesterday and the second starts at that moment, so term alone would be gapless.
    await owner.query("UPDATE rights_records SET created_at=now()-interval '3 days',term_start=now()-interval '3 days',term_end=now()-interval '1 day' WHERE id=$1", [prior]);
    await owner.query("UPDATE approvals SET created_at=now()-interval '2 days' WHERE id=$1", [ap]);
    await owner.query("UPDATE rights_records SET created_at=now()-interval '2 days',term_start=(SELECT term_end FROM rights_records WHERE id=$2) WHERE id=$1", [next, prior]);
    const list = (await call("GET", `/v1/artifact-versions/${f.dna}/approvals`)).json();
    expect(list.find((a: { id: string }) => a.id === ap).current).toBe(false);
  });
  it("reports the impact of revoking the review grant even when a grant for another use remains, and marks approvals stale", async () => {
    const f = await film();
    const review = (await grant(f.ref, { purposes: ["internal_review"] })).json().id as string;
    await grant(f.ref, { purposes: ["live_generation"] });
    const hash = (id: string) => owner.query("SELECT hash FROM artifact_versions WHERE id=$1", [id]).then((r) => r.rows[0].hash);
    const ap = (await call("POST", "/v1/approvals", { subject_version_id: f.dna, hash: await hash(f.dna), decision: "APPROVED" })).json().id as string;
    const impact = (await call("GET", `/v1/rights/${review}/impact`)).json();
    expect(impact.versions.map((v: { versionId: string }) => v.versionId)).toContain(f.dna);
    expect((await call("POST", `/v1/rights/${review}/revoke`, { reason: "ended" })).statusCode).toBe(200);
    const events = (await owner.query("SELECT kind FROM approval_events WHERE approval_id=$1", [ap])).rows;
    expect(events.map((e) => e.kind)).toContain("STALE");
  });
  it("still treats a lapsed or revoked record as a lapse, whatever it named", async () => {
    const f = await film();
    const g = await grant(f.ref, { purposes: ["internal_review", "live_generation"] });
    await call("POST", `/v1/rights/${g.json().id}/revoke`, { reason: "ended" });
    expect(codes(await blockers(f.ctx, "live_generation"))).toEqual(["RIGHTS_NOT_CLEARED"]);
  });
});

describe("rights for uses that leave the building also cover where the film is shown", () => {
  it("says the project must name where the film will be shown before any rights can be matched", async () => {
    const f = await film();
    await grant(f.ref, { purposes: ["private_export"], regions: ["GH"] });
    expect(codes(await blockers(f.ctx, "private_export"))).toContain("TERRITORIES_NOT_DECLARED");
  });
  it("needs one record to cover every declared place, or WORLD; separate records are not added together", async () => {
    const f = await film();
    expect((await call("POST", `/v1/projects/${f.project}/release-territories`, { regions: ["GB", "GH"], base_revision: 0 })).statusCode).toBe(201);
    await grant(f.ref, { purposes: ["private_export"], regions: ["GH"] });
    const one = await blockers(f.ctx, "private_export");
    expect(codes(one)).toEqual(["RIGHTS_TERRITORY_NOT_GRANTED"]);
    expect(one[0]!.message).toContain("GB, GH");
    await grant(f.ref, { purposes: ["private_export"], regions: ["GB"] });
    expect(codes(await blockers(f.ctx, "private_export"))).toEqual(["RIGHTS_TERRITORY_NOT_GRANTED"]);
    await grant(f.ref, { purposes: ["private_export"], regions: ["GB", "GH", "NG"] });
    expect(await blockers(f.ctx, "private_export")).toEqual([]);
  });
  it("accepts WORLD as every place", async () => {
    const f = await film();
    await call("POST", `/v1/projects/${f.project}/release-territories`, { regions: ["GB", "GH", "JP"], base_revision: 0 });
    await grant(f.ref, { purposes: ["private_export"], regions: ["WORLD"] });
    expect(await blockers(f.ctx, "private_export")).toEqual([]);
  });
  it("does not ask where for uses that stay inside, even with places declared", async () => {
    const f = await film();
    await call("POST", `/v1/projects/${f.project}/release-territories`, { regions: ["GB"], base_revision: 0 });
    await grant(f.ref, { purposes: ["live_generation"], regions: [] });
    expect(await blockers(f.ctx, "live_generation")).toEqual([]);
  });
  it("shows the same blockers on a final export decision, which is still unavailable", async () => {
    const f = await film();
    await call("POST", `/v1/projects/${f.project}/release-territories`, { regions: ["GB"], base_revision: 0 });
    await grant(f.ref, { purposes: ["private_export"], regions: ["GH"] });
    const b = await withTenant(app, A, (c) => scopeBlockers(c, f.ctx, "final_export", new Date()));
    expect(codes(b)).toEqual(["SCOPE_UNAVAILABLE", "RIGHTS_TERRITORY_NOT_GRANTED"]);
  });
});

describe("declaring where a film will be shown", () => {
  it("keeps every declaration, newest in force, and refuses a stale one", async () => {
    const f = await film();
    expect((await call("GET", `/v1/projects/${f.project}/release-territories`)).json()).toMatchObject({ regions: null, revision: 0 });
    expect((await call("POST", `/v1/projects/${f.project}/release-territories`, { regions: ["GH", "GB"], base_revision: 0 })).json()).toMatchObject({ revision: 1, regions: ["GB", "GH"] });
    expect((await call("POST", `/v1/projects/${f.project}/release-territories`, { regions: ["WORLD"], base_revision: 0 })).statusCode).toBe(409);
    expect((await call("POST", `/v1/projects/${f.project}/release-territories`, { regions: ["WORLD"], base_revision: 1 })).statusCode).toBe(201);
    const now = (await call("GET", `/v1/projects/${f.project}/release-territories`)).json();
    expect(now).toMatchObject({ regions: ["WORLD"], revision: 2 });
    expect(now.history.map((h: { revision_no: number }) => h.revision_no)).toEqual([2, 1]);
  });
  it("refuses nonsense and an empty list", async () => {
    const f = await film();
    for (const regions of [[], ["Ghana"], "GH", undefined]) expect((await call("POST", `/v1/projects/${f.project}/release-territories`, { regions, base_revision: 0 })).statusCode).toBe(422);
    expect((await call("POST", `/v1/projects/${f.project}/release-territories`, { regions: ["GH"] })).statusCode).toBe(422);
  });
  it("lets an editor read it but not change it, and hides it from another company", async () => {
    const f = await film();
    expect((await call("GET", `/v1/projects/${f.project}/release-territories`, undefined, PE)).statusCode).toBe(200);
    expect((await call("POST", `/v1/projects/${f.project}/release-territories`, { regions: ["GH"], base_revision: 0 }, PE)).statusCode).toBe(403);
    expect((await call("GET", `/v1/projects/${f.project}/release-territories`, undefined, PB, () => B)).statusCode).toBe(404);
    expect((await call("POST", `/v1/projects/${f.project}/release-territories`, { regions: ["GH"], base_revision: 0 }, PB, () => B)).statusCode).toBe(404);
  });
  it("cannot be edited or deleted afterwards by the application", async () => {
    const f = await film();
    await call("POST", `/v1/projects/${f.project}/release-territories`, { regions: ["GH"], base_revision: 0 });
    await expect(withTenant(app, A, (c) => c.query("UPDATE project_release_territories SET regions='{WORLD}'"))).rejects.toThrow();
    await expect(withTenant(app, A, (c) => c.query("DELETE FROM project_release_territories"))).rejects.toThrow();
  });
});
