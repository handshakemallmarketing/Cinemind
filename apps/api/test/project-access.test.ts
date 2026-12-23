import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { FsStorage } from "../src/storage";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", DIR = "00000000-0000-0000-0000-0000000000a2", ED = "00000000-0000-0000-0000-0000000000a3", ALL = "00000000-0000-0000-0000-0000000000a4", OB = "00000000-0000-0000-0000-0000000000b1";
const h = (p: string, t = A) => ({ authorization: `Bearer test:${t}:${p}` });
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner'),($1,$3,'director'),($1,$4,'editor'),($1,$5,'director'),($6,$7,'owner')", [A, OWN, DIR, ED, ALL, B, OB]);
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: new FsStorage(mkdtempSync(join(tmpdir(), "cm-access-"))) });
});
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });
const call = (method: "GET" | "POST" | "PUT", url: string, who: string, payload?: object, tenant = A) => srv.inject({ method, url, headers: h(who, tenant), payload });
const version = async (lid: string, n: number) => (await owner.query("SELECT id,hash FROM artifact_versions WHERE logical_id=$1 AND version_no=$2", [lid, n])).rows[0];

async function project() {
  const id = (await call("POST", "/v1/projects", OWN, { brief: "p" })).json().id as string;
  await call("POST", `/v1/projects/${id}/scripts`, OWN, { content: "words", base_revision: 0 });
  const script = (await owner.query("SELECT id FROM scripts WHERE project_id=$1", [id])).rows[0].id as string;
  const scene = (await call("POST", `/v1/projects/${id}/scenes`, OWN, { position: 1 })).json().id as string;
  const shot = (await call("POST", `/v1/scenes/${scene}/shots`, OWN, { duration_frames: 24 })).json().shot_id as string;
  const scriptV = await version(script, 1), shotV = await version(shot, 1);
  const ctxRow = (await call("POST", `/v1/shots/${shot}/production-contexts`, OWN, { shot_version_id: shotV.id, input_version_ids: [scriptV.id], base_revision: 0 })).json();
  const actor = (await call("POST", "/v1/actors", OWN, { identity_type: "synthetic", name: "S" })).json().id;
  const character = (await call("POST", `/v1/projects/${id}/characters`, OWN, { actor_id: actor, role_name: "Keeper" })).json().id as string;
  const approval = (await call("POST", "/v1/approvals", OWN, { subject_version_id: scriptV.id, hash: scriptV.hash, decision: "APPROVED" })).json().id as string;
  return { id, script, scene, shot, scriptV, shotV, ctx: ctxRow as { id: string; context_hash: string }, character, approval };
}
let P1: Awaited<ReturnType<typeof project>>, P2: Awaited<ReturnType<typeof project>>;
const assign = (who: string, scope: string, ids: string[] = []) => call("PUT", `/v1/members/${who}/project-access`, OWN, { scope, project_ids: ids });

describe("CM-D10: project-scoped authorization", () => {
  beforeAll(async () => {
    P1 = await project(); P2 = await project();
    expect((await assign(DIR, "assigned", [P1.id])).statusCode).toBe(200);
    expect((await assign(ED, "assigned", [])).statusCode).toBe(200);
  });

  it("leaves a member with access to all projects exactly as before", async () => {
    expect((await call("GET", `/v1/projects/${P2.id}`, ALL)).statusCode).toBe(200);
    expect((await call("GET", "/v1/projects", ALL)).json().length).toBeGreaterThanOrEqual(2);
  });

  it("lets an assigned director work inside the assigned project", async () => {
    expect((await call("GET", `/v1/projects/${P1.id}`, DIR)).statusCode).toBe(200);
    expect((await call("GET", `/v1/projects/${P1.id}/scripts`, DIR)).statusCode).toBe(200);
    expect((await call("POST", `/v1/projects/${P1.id}/scripts`, DIR, { content: "more words", base_revision: 1 })).statusCode).toBe(201);
    expect((await call("GET", `/v1/production-contexts/${P1.ctx.id}/readiness`, DIR)).statusCode).toBe(200);
    expect((await call("GET", `/v1/characters/${P1.character}`, DIR)).statusCode).toBe(200);
    expect((await call("GET", `/v1/shots/${P1.shot}/versions`, DIR)).statusCode).toBe(200);
    expect((await call("GET", `/v1/artifact-versions/${P1.scriptV.id}/approvals`, DIR)).statusCode).toBe(200);
  });

  it("answers 404, as for a missing project, to every route that touches another project", async () => {
    const other: [string, string, object?][] = [
      ["GET", `/v1/projects/${P2.id}`], ["GET", `/v1/projects/${P2.id}/scripts`],
      ["POST", `/v1/projects/${P2.id}/scripts`, { content: "x", base_revision: 1 }],
      ["POST", `/v1/projects/${P2.id}/restore`, { version: 1 }],
      ["POST", `/v1/projects/${P2.id}/scenes`, { position: 2 }],
      ["POST", `/v1/scenes/${P2.scene}/shots`, { duration_frames: 24 }],
      ["GET", `/v1/shots/${P2.shot}/versions`], ["POST", `/v1/shots/${P2.shot}/versions`, { base_version: 1, duration_frames: 30 }],
      ["POST", `/v1/shots/${P2.shot}/production-contexts`, { shot_version_id: P2.shotV.id, input_version_ids: [P2.scriptV.id], base_revision: 1 }],
      ["GET", `/v1/production-contexts/${P2.ctx.id}`], ["GET", `/v1/production-contexts/${P2.ctx.id}/readiness`], ["GET", `/v1/production-contexts/${P2.ctx.id}/approvals`],
      ["POST", `/v1/production-contexts/${P2.ctx.id}/approvals`, { scope: "creative_review", decision: "APPROVED", context_hash: P2.ctx.context_hash }],
      ["POST", `/v1/projects/${P2.id}/characters`, { actor_id: "00000000-0000-0000-0000-000000000000", role_name: "x" }],
      ["GET", `/v1/projects/${P2.id}/characters`], ["GET", `/v1/characters/${P2.character}`], ["POST", `/v1/characters/${P2.character}/dna-versions`, { base_version: 0, manifest: {}, reference_asset_version_ids: [] }],
      ["GET", `/v1/artifact-versions/${P2.scriptV.id}/approvals`], ["GET", `/v1/artifact-versions/${P2.scriptV.id}/impact`],
      ["POST", "/v1/approvals", { subject_version_id: P2.scriptV.id, hash: P2.scriptV.hash, decision: "APPROVED" }],
      ["POST", `/v1/approvals/${P2.approval}/revoke`, { reason: "x" }],
      ["POST", "/v1/dependencies", { from: P2.scriptV.id, to: P1.shotV.id, edge_type: "uses", reason: "x" }],
      ["POST", "/v1/dependencies", { from: P1.scriptV.id, to: P2.shotV.id, edge_type: "uses", reason: "x" }],
    ];
    for (const [m, url, body] of other) {
      const r = await call(m as "GET", url, DIR, body);
      expect(r.statusCode, `${m} ${url}`).toBe(404);
    }
    expect((await call("GET", `/v1/projects/${P2.id}`, DIR)).json().code).toBe("NOT_FOUND");
  });

  it("answers a hidden input version exactly as a missing one when freezing a context", async () => {
    const mk = (input: string) => call("POST", `/v1/shots/${P1.shot}/production-contexts`, DIR, { shot_version_id: P1.shotV.id, input_version_ids: [input], base_revision: 1 });
    const hidden = await mk(P2.scriptV.id), missing = await mk("00000000-0000-4000-8000-000000000042");
    expect(hidden.statusCode).toBe(404); expect(missing.statusCode).toBe(404);
    expect(hidden.json().code).toBe(missing.json().code); expect(hidden.json().title).toBe(missing.json().title);
  });

  it("shows only assigned projects in lists and in version lookups", async () => {
    expect((await call("GET", "/v1/projects", DIR)).json().map((p: { id: string }) => p.id)).toEqual([P1.id]);
    expect((await call("GET", "/v1/projects", ED)).json()).toEqual([]);
    expect((await call("GET", `/v1/artifact-versions?logical_id=${P1.script}`, DIR)).json().length).toBeGreaterThan(0);
    expect((await call("GET", `/v1/artifact-versions?logical_id=${P2.script}`, DIR)).json()).toEqual([]);
  });

  it("hides other projects' versions from an impact report", async () => {
    // A development link from project 1's script to project 2's shot reaches across projects.
    const latest = await version(P1.script, 2);
    expect((await call("POST", "/v1/dependencies", OWN, { from: latest.id, to: P2.shotV.id, edge_type: "uses", reason: "cross" })).statusCode).toBe(201);
    const all = (await call("GET", `/v1/artifact-versions/${latest.id}/impact`, OWN)).json();
    expect(all.some((r: { versionId: string }) => r.versionId === P2.shotV.id)).toBe(true);
    const scoped = (await call("GET", `/v1/artifact-versions/${latest.id}/impact`, DIR)).json();
    expect(scoped.some((r: { versionId: string }) => r.versionId === P2.shotV.id)).toBe(false);
  });

  it("refuses an assigned member everything that is not inside one project", async () => {
    const tenantWide: [string, string, object?][] = [
      ["POST", "/v1/projects", { brief: "new" }], ["POST", "/v1/actors", { identity_type: "synthetic", name: "S" }],
      ["POST", "/v1/rights", { subject: { kind: "actor", id: "00000000-0000-0000-0000-000000000000" }, source: "x", purposes: ["internal_review", "live_generation"] }],
      ["POST", "/v1/rights/sweep", {}], ["POST", "/v1/assets/cleanup/reconcile", {}],
      ["POST", "/v1/assets/uploads", { mime: "image/png", bytes: 10, sha256: "0".repeat(64) }],
      ["GET", `/v1/asset-versions/${P1.scriptV.id}/verification`],
    ];
    for (const [m, url, body] of tenantWide) {
      const r = await call(m as "GET", url, DIR, body);
      expect(r.statusCode, `${m} ${url}`).toBe(403);
    }
  });

  it("gives an assigned member with no projects nothing", async () => {
    expect((await call("GET", `/v1/projects/${P1.id}`, ED)).statusCode).toBe(404);
    expect((await call("POST", `/v1/projects/${P1.id}/scenes`, ED, { position: 5 })).statusCode).toBe(404);
  });

  it("ends access on the next request when it is removed, and keeps the history", async () => {
    expect((await assign(DIR, "assigned", [P1.id, P2.id])).statusCode).toBe(200);
    expect((await call("GET", `/v1/projects/${P2.id}`, DIR)).statusCode).toBe(200);
    const back = await assign(DIR, "assigned", [P1.id]);
    expect(back.json().projects.map((x: { project_id: string }) => x.project_id)).toEqual([P1.id]);
    expect((await call("GET", `/v1/projects/${P2.id}`, DIR)).statusCode).toBe(404);
    const rows = (await owner.query("SELECT revoked_at, revoked_by, created_by FROM project_assignments WHERE principal_id=$1 AND project_id=$2", [DIR, P2.id])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0].revoked_at).not.toBeNull(); expect(rows[0].revoked_by).toBe(OWN); expect(rows[0].created_by).toBe(OWN);
    // Giving access back creates a fresh record rather than editing the old one.
    await assign(DIR, "assigned", [P1.id, P2.id]);
    expect((await owner.query("SELECT count(*)::int n FROM project_assignments WHERE principal_id=$1 AND project_id=$2", [DIR, P2.id])).rows[0].n).toBe(2);
    await assign(DIR, "assigned", [P1.id]);
  });

  it("returns to full access when the member is set back to all projects", async () => {
    await assign(ED, "assigned", [P1.id]); expect((await call("GET", `/v1/projects/${P1.id}`, ED)).statusCode).toBe(200);
    expect((await assign(ED, "all")).json()).toMatchObject({ scope: "all", projects: [] });
    expect((await call("GET", `/v1/projects/${P2.id}`, ED)).statusCode).toBe(200);
    await assign(ED, "assigned", []);
  });

  it("lets only an owner manage access, and never narrows an owner or reaches across companies", async () => {
    expect((await call("PUT", `/v1/members/${ED}/project-access`, DIR, { scope: "all" })).statusCode).toBe(403);
    expect((await call("GET", `/v1/members/${ED}/project-access`, ALL)).statusCode).toBe(403);
    expect((await assign(OWN, "assigned", [P1.id])).statusCode).toBe(422);
    expect((await assign(OB, "all")).statusCode).toBe(404);
    expect((await call("PUT", `/v1/members/${ED}/project-access`, OWN, { scope: "assigned", project_ids: [P1.id, P1.id] })).statusCode).toBe(422);
    expect((await call("PUT", `/v1/members/${ED}/project-access`, OWN, { scope: "assigned", project_ids: ["00000000-0000-0000-0000-000000000099"] })).statusCode).toBe(404);
    expect((await call("PUT", `/v1/members/${ED}/project-access`, OWN, { scope: "all", project_ids: [P1.id] })).statusCode).toBe(422);
    // Company B's owner cannot see or change company A's members or projects.
    expect((await call("PUT", `/v1/members/${ED}/project-access`, OB, { scope: "all" }, B)).statusCode).toBe(404);
    expect((await call("GET", `/v1/projects/${P1.id}`, OB, undefined, B)).statusCode).toBe(404);
  });

  it("has the database refuse an owner limited to assigned projects", async () => {
    await expect(owner.query("UPDATE members SET project_scope='assigned' WHERE principal_id=$1", [OWN])).rejects.toThrow(/members_owner_all_projects/);
  });
});
