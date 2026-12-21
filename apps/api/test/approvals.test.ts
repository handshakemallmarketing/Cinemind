import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { isCurrentApproval } from "../src/graph";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>;
let A: string;
const PO = "00000000-0000-0000-0000-0000000000a1"; // owner
const PE = "00000000-0000-0000-0000-0000000000a2"; // editor
const as = (p: string) => ({ authorization: `Bearer test:${A}:${p}` });

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner'),($1,$3,'editor')", [A, PO, PE]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

async function shotVersion(): Promise<{ id: string; hash: string }> {
  const p = (await srv.inject({ method: "POST", url: "/v1/projects", headers: as(PO), payload: { brief: "p" } })).json();
  const sc = (await srv.inject({ method: "POST", url: `/v1/projects/${p.id}/scenes`, headers: as(PO), payload: { position: 1 } })).json();
  const shot = (await srv.inject({ method: "POST", url: `/v1/scenes/${sc.id}/shots`, headers: as(PO), payload: { duration_frames: 24 } })).json();
  return (await owner.query("SELECT id, hash FROM artifact_versions WHERE logical_id=$1", [shot.shot_id])).rows[0];
}
const approve = (v: { id: string; hash: string }, who = PO, extra: object = {}) =>
  srv.inject({ method: "POST", url: "/v1/approvals", headers: as(who), payload: { subject_version_id: v.id, hash: v.hash, decision: "APPROVED", ...extra } });
const list = async (id: string) => (await srv.inject({ method: "GET", url: `/v1/artifact-versions/${id}/approvals`, headers: as(PO) })).json();

describe("approvals", () => {
  it("approves with the matching hash and shows it as current", async () => {
    const v = await shotVersion();
    expect((await approve(v)).statusCode).toBe(201);
    expect((await list(v.id))[0].current).toBe(true);
  });
  it("refuses a hash that is not the version's hash, recording nothing", async () => {
    const v = await shotVersion();
    const r = await approve({ id: v.id, hash: "0".repeat(64) });
    expect(r.statusCode).toBe(409);
    expect((await list(v.id)).length).toBe(0);
  });
  it("lets an editor propose but not approve", async () => {
    const v = await shotVersion();
    expect((await approve(v, PE)).statusCode).toBe(403);
  });
  it("treats an approval as not current at the exact moment it expires", async () => {
    const v = await shotVersion();
    const at = new Date(Date.now() + 3600_000);
    const id = (await approve(v, PO, { expires_at: at.toISOString() })).json().id;
    const c = await owner.connect();
    try {
      expect(await isCurrentApproval(c, id, new Date(at.getTime() - 1))).toBe(true);
      expect(await isCurrentApproval(c, id, at)).toBe(false);
    } finally { c.release(); }
  });
  it("revokes once; a second revoke is a 409 and adds no history", async () => {
    const v = await shotVersion();
    const id = (await approve(v)).json().id;
    const one = await srv.inject({ method: "POST", url: `/v1/approvals/${id}/revoke`, headers: as(PO), payload: { reason: "changed our minds" } });
    expect(one.statusCode).toBe(200);
    expect((await list(v.id))[0].current).toBe(false);
    const two = await srv.inject({ method: "POST", url: `/v1/approvals/${id}/revoke`, headers: as(PO), payload: { reason: "again" } });
    expect(two.statusCode).toBe(409);
    expect((await owner.query("SELECT count(*)::int n FROM approval_events WHERE approval_id=$1", [id])).rows[0].n).toBe(1);
  });
  it("cannot revoke an approval that is already stale", async () => {
    const v = await shotVersion();
    const id = (await approve(v)).json().id;
    await owner.query("INSERT INTO approval_events(tenant_id, approval_id, kind, reason) VALUES ($1,$2,'STALE','upstream changed')", [A, id]);
    const r = await srv.inject({ method: "POST", url: `/v1/approvals/${id}/revoke`, headers: as(PO), payload: { reason: "x" } });
    expect(r.statusCode).toBe(409);
  });
});
