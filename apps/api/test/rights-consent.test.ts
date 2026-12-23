import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { withTenant } from "../../../packages/db/src/withTenant";
import { buildServer } from "../src/server";
import { useBlockers } from "../src/context-readiness";
import { INTERNAL, unclearedFor } from "../src/rights";
import { assetVersion } from "./helpers-cast";
import { manifestOf } from "./dna-fixture";

// Proof of consent: evidence attached to a rights record, and a check by a second person.
// Uses that leave the building count a record only once it is checked; looking at material inside the company never needs it.
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", ED = "00000000-0000-0000-0000-0000000000a2", D1 = "00000000-0000-0000-0000-0000000000a3", D2 = "00000000-0000-0000-0000-0000000000a4", OB = "00000000-0000-0000-0000-0000000000b1";
const call = (method: "GET" | "POST", url: string, payload?: object, who = OWN, tenant = () => A) => srv.inject({ method, url, headers: { authorization: `Bearer test:${tenant()}:${who}` }, payload });
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner'),($1,$3,'editor'),($1,$4,'director'),($1,$5,'director'),($6,$7,'owner')", [A, OWN, ED, D1, D2, B, OB]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

const proof = (extra: object = {}) => ({ kind: "signed_release", document_sha256: "b".repeat(64), signatory: "Ama Mensah", signed_on: "2026-02-03", ...extra });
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
  return { ref, dna, ctx };
}
const grant = async (ref: string, who = OWN) => (await call("POST", "/v1/rights", { subject: { kind: "asset_version", id: ref }, source: "licence", purposes: ["internal_review", "live_generation"] }, who)).json().id as string;
const blockers = (ctx: string) => withTenant(app, A, (c) => useBlockers(c, ctx, "live_generation", new Date())).then((b) => b.map((x) => x.code));
const state = async (id: string) => (await call("GET", `/v1/rights/${id}/consent`)).json().state as string;

describe("proof of consent", () => {
  it("a record naming a use that leaves the building does not count until a second person has checked its proof", async () => {
    const f = await film(); const r = await grant(f.ref);
    expect(await blockers(f.ctx)).toEqual(["RIGHTS_CONSENT_NOT_VERIFIED"]);
    expect(await state(r)).toBe("no_evidence");
    expect((await call("POST", `/v1/rights/${r}/evidence`, proof(), D1)).statusCode).toBe(201);
    expect(await state(r)).toBe("awaiting_verification");
    expect(await blockers(f.ctx)).toEqual(["RIGHTS_CONSENT_NOT_VERIFIED"]);
    expect((await call("POST", `/v1/rights/${r}/verifications`, { decision: "VERIFIED" }, D2)).statusCode).toBe(201);
    expect(await state(r)).toBe("verified");
    expect(await blockers(f.ctx)).toEqual([]);
  });

  it("looking at the material inside the company never needs the check", async () => {
    const f = await film(); await grant(f.ref);
    const u = await withTenant(app, A, (c) => unclearedFor(c, f.dna, new Date(), null, null, INTERNAL));
    expect(u).toEqual([]);
  });

  it("the person who recorded the rights, or who attached the proof, cannot be the one to check it", async () => {
    const f = await film(); const r = await grant(f.ref, OWN);
    await call("POST", `/v1/rights/${r}/evidence`, proof(), D1);
    const byRecorder = await call("POST", `/v1/rights/${r}/verifications`, { decision: "VERIFIED" }, OWN);
    const byAttacher = await call("POST", `/v1/rights/${r}/verifications`, { decision: "VERIFIED" }, D1);
    expect([byRecorder.statusCode, byAttacher.statusCode]).toEqual([403, 403]);
    expect(byAttacher.json().title).toBe("A different person has to check this");
    expect((await owner.query("SELECT count(*)::int AS n FROM rights_verifications WHERE rights_id=$1", [r])).rows[0].n).toBe(0);
  });

  it("new proof after a check puts the record back to waiting", async () => {
    const f = await film(); const r = await grant(f.ref);
    await call("POST", `/v1/rights/${r}/evidence`, proof(), D1);
    await call("POST", `/v1/rights/${r}/verifications`, { decision: "VERIFIED" }, D2);
    expect(await blockers(f.ctx)).toEqual([]);
    await call("POST", `/v1/rights/${r}/evidence`, proof({ document_sha256: "c".repeat(64), note: "second page" }), D1);
    expect(await state(r)).toBe("awaiting_verification");
    expect(await blockers(f.ctx)).toEqual(["RIGHTS_CONSENT_NOT_VERIFIED"]);
  });

  it("a rejection needs a reason, takes the record out, and a later check can put it back", async () => {
    const f = await film(); const r = await grant(f.ref);
    await call("POST", `/v1/rights/${r}/evidence`, proof(), D1);
    expect((await call("POST", `/v1/rights/${r}/verifications`, { decision: "REJECTED" }, D2)).statusCode).toBe(422);
    expect((await call("POST", `/v1/rights/${r}/verifications`, { decision: "REJECTED", note: "Signature does not match" }, D2)).statusCode).toBe(201);
    expect(await state(r)).toBe("rejected");
    expect(await blockers(f.ctx)).toEqual(["RIGHTS_CONSENT_NOT_VERIFIED"]);
    await call("POST", `/v1/rights/${r}/verifications`, { decision: "VERIFIED", note: "Checked the original" }, D2);
    expect(await state(r)).toBe("verified");
    expect(await blockers(f.ctx)).toEqual([]);
  });

  it("there is nothing to check until proof is attached, and ended rights take no more proof or checks", async () => {
    const f = await film(); const r = await grant(f.ref);
    expect((await call("POST", `/v1/rights/${r}/verifications`, { decision: "VERIFIED" }, D2)).statusCode).toBe(409);
    await call("POST", `/v1/rights/${r}/evidence`, proof(), D1);
    await call("POST", `/v1/rights/${r}/revoke`, { reason: "ended" });
    expect((await call("POST", `/v1/rights/${r}/evidence`, proof(), D1)).statusCode).toBe(409);
    expect((await call("POST", `/v1/rights/${r}/verifications`, { decision: "VERIFIED" }, D2)).statusCode).toBe(409);
  });

  it("only an owner or director can attach or check; an editor can read", async () => {
    const f = await film(); const r = await grant(f.ref);
    expect((await call("POST", `/v1/rights/${r}/evidence`, proof(), ED)).statusCode).toBe(403);
    await call("POST", `/v1/rights/${r}/evidence`, proof(), D1);
    expect((await call("POST", `/v1/rights/${r}/verifications`, { decision: "VERIFIED" }, ED)).statusCode).toBe(403);
    expect((await call("GET", `/v1/rights/${r}/consent`, undefined, ED)).statusCode).toBe(200);
  });

  it("checks the shape of the proof", async () => {
    const f = await film(); const r = await grant(f.ref);
    for (const bad of [{ kind: "selfie" }, { document_sha256: "xyz" }, { document_sha256: "B".repeat(63) }, { signatory: "  " }, { signed_on: "03/02/2026" }, { signed_on: "2999-01-01" }, { note: "x".repeat(1001) }]) {
      const res = await call("POST", `/v1/rights/${r}/evidence`, proof(bad), D1);
      expect(res.statusCode, JSON.stringify(bad)).toBe(422);
    }
    expect((await call("POST", `/v1/rights/${r}/evidence`, proof({ document_sha256: "B".repeat(64) }), D1)).statusCode).toBe(201);
    expect((await owner.query("SELECT document_sha256 FROM rights_evidence WHERE rights_id=$1", [r])).rows[0].document_sha256).toBe("b".repeat(64));
  });

  it("another company sees none of it", async () => {
    const f = await film(); const r = await grant(f.ref);
    await call("POST", `/v1/rights/${r}/evidence`, proof(), D1);
    for (const [m, u, p] of [["GET", `/v1/rights/${r}/consent`, undefined], ["POST", `/v1/rights/${r}/evidence`, proof()], ["POST", `/v1/rights/${r}/verifications`, { decision: "VERIFIED" }]] as const)
      expect((await call(m, u, p, OB, () => B)).statusCode).toBe(404);
  });

  it("the list of rights for an asset says where each one stands", async () => {
    const f = await film(); const r = await grant(f.ref);
    const row = () => call("GET", `/v1/asset-versions/${f.ref}/rights`).then((x) => x.json().find((q: { id: string }) => q.id === r).consent);
    expect(await row()).toBe("no_evidence");
    await call("POST", `/v1/rights/${r}/evidence`, proof(), D1);
    expect(await row()).toBe("awaiting_verification");
    await call("POST", `/v1/rights/${r}/verifications`, { decision: "VERIFIED" }, D2);
    expect(await row()).toBe("verified");
  });

  it("the database keeps proof and checks as they were: no edits, no deletes", async () => {
    const f = await film(); const r = await grant(f.ref);
    await call("POST", `/v1/rights/${r}/evidence`, proof(), D1);
    await call("POST", `/v1/rights/${r}/verifications`, { decision: "VERIFIED" }, D2);
    for (const sql of ["UPDATE rights_evidence SET signatory='x'", "DELETE FROM rights_evidence", "UPDATE rights_verifications SET decision='REJECTED', note='n'", "DELETE FROM rights_verifications"])
      await expect(withTenant(app, A, (c) => c.query(sql))).rejects.toThrow(/permission denied/);
  });
});
