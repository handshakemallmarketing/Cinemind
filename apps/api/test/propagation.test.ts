import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { registerVersion } from "../src/graph";
import { withTenant } from "../../../packages/db/src/withTenant";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>;
let A: string;
const P = "00000000-0000-0000-0000-0000000000a1";
const h = () => ({ authorization: `Bearer test:${A}:${P}` });

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner')", [A, P]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

type V = { id: string; hash: string };
async function project() {
  const p = (await srv.inject({ method: "POST", url: "/v1/projects", headers: h(), payload: { brief: "p" } })).json();
  await srv.inject({ method: "POST", url: `/v1/projects/${p.id}/scripts`, headers: h(), payload: { content: "v1", base_revision: 0 } });
  const scriptId = (await owner.query("SELECT id FROM scripts WHERE project_id=$1", [p.id])).rows[0].id;
  const script = (await owner.query("SELECT id, hash FROM artifact_versions WHERE logical_id=$1 AND version_no=1", [scriptId])).rows[0] as V;
  const sc = (await srv.inject({ method: "POST", url: `/v1/projects/${p.id}/scenes`, headers: h(), payload: { position: 1 } })).json();
  const shot = async (): Promise<V> => {
    const s = (await srv.inject({ method: "POST", url: `/v1/scenes/${sc.id}/shots`, headers: h(), payload: { duration_frames: 24 } })).json();
    return (await owner.query("SELECT id, hash FROM artifact_versions WHERE logical_id=$1", [s.shot_id])).rows[0] as V;
  };
  return { p, script, shot };
}
const approve = async (v: V) => (await srv.inject({ method: "POST", url: "/v1/approvals", headers: h(), payload: { subject_version_id: v.id, hash: v.hash, decision: "APPROVED" } })).json().id as string;
const link = (from: V, to: V) => srv.inject({ method: "POST", url: "/v1/dependencies", headers: h(), payload: { from: from.id, to: to.id, edge_type: "uses", reason: "t" } });
const saveScript = (pid: string, body: string, base: number) => srv.inject({ method: "POST", url: `/v1/projects/${pid}/scripts`, headers: h(), payload: { content: body, base_revision: base } });
const events = async (approvalId: string) => (await owner.query("SELECT kind, reason, cause_version_id FROM approval_events WHERE approval_id=$1", [approvalId])).rows;

describe("stale propagation", () => {
  it("stales an approved version and its dependents when an input is added after approval", async () => {
    const { script, shot } = await project();
    const target = await shot(), descendant = await shot(), independent = await shot();
    await link(target, descendant);
    const a = await approve(target), b = await approve(descendant), untouched = await approve(independent);
    expect((await link(script, target)).statusCode).toBe(201);
    expect(await events(a)).toEqual([{kind:"STALE", reason:"dependency added", cause_version_id:script.id}]);
    expect(await events(b)).toEqual([{kind:"STALE", reason:"upstream dependency added", cause_version_id:script.id}]);
    expect(await events(untouched)).toEqual([]);
  });
  it("marks only the dependent shot stale and keeps an independent approved shot approved (AT-04)", async () => {
    const { p, script, shot } = await project();
    const a = await shot(), b = await shot();
    await link(script, a);
    const aApproval = await approve(a), bApproval = await approve(b);
    const save = await saveScript(p.id, "v2", 1);
    expect(save.statusCode).toBe(201);
    const ev = await events(aApproval);
    expect(ev.length).toBe(1);
    expect(ev[0].kind).toBe("STALE");
    expect(ev[0].reason).toBe("upstream changed");
    const newScript = (await owner.query("SELECT id FROM artifact_versions WHERE kind='script' AND version_no=2 AND tenant_id=$1 ORDER BY created_at DESC LIMIT 1", [A])).rows[0].id;
    expect(ev[0].cause_version_id).toBe(newScript);
    expect(await events(bApproval)).toEqual([]);
  });
  it("records one stale event for a shot reached by two paths", async () => {
    const { p, script, shot } = await project();
    const x = await shot(), y = await shot(), z = await shot();
    await link(script, x); await link(script, y); await link(x, z); await link(y, z);
    const zApproval = await approve(z);
    await saveScript(p.id, "v2", 1);
    expect((await events(zApproval)).length).toBe(1);
  });
  it("reports before the change exactly what then goes stale", async () => {
    const { p, script, shot } = await project();
    const x = await shot(), y = await shot(), unrelated = await shot();
    await link(script, x); await link(x, y);
    const ax = await approve(x), ay = await approve(y), au = await approve(unrelated);
    const rep = await srv.inject({ method: "GET", url: `/v1/artifact-versions/${script.id}/impact`, headers: h() });
    const predicted = rep.json().filter((r: any) => r.hasCurrentApproval).map((r: any) => r.versionId).sort();
    await saveScript(p.id, "v2", 1);
    const wentStale: string[] = [];
    for (const [v, ap] of [[x, ax], [y, ay], [unrelated, au]] as [V, string][]) if ((await events(ap)).length) wentStale.push(v.id);
    expect(wentStale.sort()).toEqual(predicted);
    expect(wentStale).not.toContain(unrelated.id);
  });
  it("leaves no new version and no stale events when the change fails part-way", async () => {
    const { script, shot } = await project();
    const a = await shot();
    await link(script, a);
    const ap = await approve(a);
    const logical = (await owner.query("SELECT logical_id FROM artifact_versions WHERE id=$1", [script.id])).rows[0].logical_id;
    await expect(withTenant(app, A, async (c) => {
      await registerVersion(c, { tenantId: A, principalId: P, kind: "script", logicalId: logical, versionNo: 2, hash: "f".repeat(64) });
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect(await events(ap)).toEqual([]);
    expect((await owner.query("SELECT count(*)::int n FROM artifact_versions WHERE logical_id=$1", [logical])).rows[0].n).toBe(1);
  });
});

describe("review fixes", () => {
  it("keeps going stale after the upstream changes twice", async () => {
    const { p, script, shot } = await project();
    const a = await shot();
    await link(script, a);
    const ap = await approve(a);
    await saveScript(p.id, "v2", 1);
    expect((await events(ap)).length).toBe(1);
    const ap2 = await approve(a);
    await saveScript(p.id, "v3", 2);
    expect((await events(ap2)).length).toBe(1);
  });
  it("a later rejection cancels an earlier approval", async () => {
    const { shot } = await project();
    const a = await shot();
    const ap = await approve(a);
    await srv.inject({ method: "POST", url: "/v1/approvals", headers: h(), payload: { subject_version_id: a.id, hash: a.hash, decision: "REJECTED" } });
    const list = (await srv.inject({ method: "GET", url: `/v1/artifact-versions/${a.id}/approvals`, headers: h() })).json();
    expect(list.find((r: any) => r.id === ap).current).toBe(false);
  });
  it("refuses to approve a version that has been replaced", async () => {
    const { p, script } = await project();
    await saveScript(p.id, "v2", 1);
    const r = await srv.inject({ method: "POST", url: "/v1/approvals", headers: h(), payload: { subject_version_id: script.id, hash: script.hash, decision: "APPROVED" } });
    expect(r.statusCode).toBe(409);
  });
  it("rejects an expiry that is not a future date", async () => {
    const { shot } = await project();
    const a = await shot();
    const r = await srv.inject({ method: "POST", url: "/v1/approvals", headers: h(), payload: { subject_version_id: a.id, hash: a.hash, decision: "APPROVED", expires_at: "2000-01-01" } });
    expect(r.statusCode).toBe(422);
  });
});

describe("review round two", () => {
  it("refuses to link a version that has been replaced", async () => {
    const { p, script, shot } = await project();
    const a = await shot();
    await saveScript(p.id, "v2", 1);
    expect((await link(script, a)).statusCode).toBe(409);
  });
});
