import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { assetVersion } from "./helpers-cast";
import { manifestOf } from "./dna-fixture";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>;
let A: string;
const PA = "00000000-0000-0000-0000-0000000000a1";
const h = () => ({ authorization: `Bearer test:${A}:${PA}` });
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner')", [A, PA]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

const post = (url: string, payload: object = {}) => srv.inject({ method: "POST", url, headers: h(), payload });
const grant = async (av: string) => (await post("/v1/rights", { subject: { kind: "asset_version", id: av }, source: "licence", purposes: ["internal_review", "live_generation"] })).json().id as string;
const lapse = (rid: string) => owner.query("UPDATE rights_records SET term_start = now() - interval '2 days', term_end = now() - interval '1 second' WHERE id=$1", [rid]);
const approve = async (v: string) => (await post("/v1/approvals", { subject_version_id: v, hash: (await owner.query("SELECT hash FROM artifact_versions WHERE id=$1", [v])).rows[0].hash, decision: "APPROVED" }));
const events = async (ap: string) => (await owner.query("SELECT kind, reason FROM approval_events WHERE approval_id=$1", [ap])).rows;
const current = async (v: string, ap: string) => {
  const response = await srv.inject({ method: "GET", url: `/v1/artifact-versions/${v}/approvals`, headers: h() });
  expect(response.statusCode).toBe(200);
  return response.json().find((r: any) => r.id === ap)?.current;
};
async function world() {
  const actor = (await post("/v1/actors", { identity_type: "synthetic", name: "S" })).json().id;
  const p = (await post("/v1/projects", { brief: "p" })).json().id;
  const sc = (await post(`/v1/projects/${p}/scenes`, { position: 1 })).json().id;
  const cid = (await post(`/v1/projects/${p}/characters`, { actor_id: actor, role_name: "K" })).json().id as string;
  const dna = async (refs: string[], base: number) => (await post(`/v1/characters/${cid}/dna-versions`, { base_version: base, manifest: manifestOf(refs, base), reference_asset_version_ids: refs })).json().version_id as string;
  const shot = async (from?: string) => {
    const s = (await post(`/v1/scenes/${sc}/shots`, { duration_frames: 24 })).json();
    const v = (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1", [s.shot_id])).rows[0].id as string;
    if (from) await post("/v1/dependencies", { from, to: v, edge_type: "uses", reason: "t" });
    return v;
  };
  return { dna, shot };
}

describe("review fixes for rights", () => {
  it("replacing an expiring image protects the shot (old DNA versions do not stale it)", async () => {
    const w = await world();
    const x = await assetVersion(owner, A), y = await assetVersion(owner, A);
    const gx = await grant(x); await grant(y);
    const d1 = await w.dna([x], 0); const s = await w.shot(d1);
    const d2 = await w.dna([y], 1);
    const aD2 = (await approve(d2)).json().id, aS = (await approve(s)).json().id;
    await post(`/v1/rights/${gx}/revoke`, { reason: "x" });
    expect(await events(aS)).toEqual([]);
    expect(await events(aD2)).toEqual([]);
    await lapse(gx);
    await post("/v1/rights/sweep");
    expect(await events(aS)).toEqual([]);
  });
  it("sweep reaches a shot whose DNA was never approved", async () => {
    const w = await world();
    const x = await assetVersion(owner, A); const gx = await grant(x);
    const d = await w.dna([x], 0); const s = await w.shot(d);
    const aS = (await approve(s)).json().id;
    await lapse(gx);
    expect((await post("/v1/rights/sweep")).json().staled).toBe(1);
    expect((await events(aS))[0].reason).toBe("rights expired");
  });
  it("a lapsed approval can be revoked, and a new grant does not bring it back", async () => {
    const w = await world();
    const x = await assetVersion(owner, A); const gx = await grant(x);
    const d = await w.dna([x], 0);
    const ap = (await approve(d)).json().id;
    await lapse(gx);
    await grant(x);
    const list = (await srv.inject({ method: "GET", url: `/v1/artifact-versions/${d}/approvals`, headers: h() })).json();
    expect(list.find((r: any) => r.id === ap).current).toBe(false);
    const w2 = await world();
    const x2 = await assetVersion(owner, A); const g2 = await grant(x2);
    const d2 = await w2.dna([x2], 0);
    const ap2 = (await approve(d2)).json().id;
    await lapse(g2);
    expect((await post(`/v1/approvals/${ap2}/revoke`, { reason: "withdrawn" })).statusCode).toBe(200);
  });
  it("a shot cannot be approved on top of DNA whose rights are gone", async () => {
    const w = await world();
    const x = await assetVersion(owner, A); const gx = await grant(x);
    const d = await w.dna([x], 0); const s = await w.shot(d);
    await approve(d); await approve(s);
    await post(`/v1/rights/${gx}/revoke`, { reason: "x" });
    const again = await approve(s);
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe("RIGHTS_NOT_CLEARED");
  });
  it("a past term_end with no start is 422, not 500", async () => {
    const x = await assetVersion(owner, A);
    const r = await post("/v1/rights", { subject: { kind: "asset_version", id: x }, source: "l", purposes: ["internal_review", "live_generation"], term_end: "2000-01-01T00:00:00Z" });
    expect(r.statusCode).toBe(422);
  });
  it("approves a shot on cleared replacement DNA after the superseded reference loses rights", async () => {
    const w = await world();
    const x = await assetVersion(owner, A), y = await assetVersion(owner, A);
    const gx = await grant(x); await grant(y);
    const d1 = await w.dna([x], 0); const s = await w.shot(d1);
    const d2 = await w.dna([y], 1);
    await post(`/v1/rights/${gx}/revoke`, { reason: "old reference revoked" });
    expect((await approve(d2)).statusCode).toBe(201);
    const approved = await approve(s);
    expect(approved.statusCode).toBe(201);
    expect(await current(s, approved.json().id)).toBe(true);
  });
  it("rights renewal preserves lapse of an approved shot even if the DNA had no approval", async () => {
    const w = await world();
    const x = await assetVersion(owner, A); const gx = await grant(x);
    const d = await w.dna([x], 0); const s = await w.shot(d);
    const shotApproval = await approve(s);
    expect(shotApproval.statusCode).toBe(201);
    const ap = shotApproval.json().id;
    const untouched = await w.shot();
    const independentApproval = await approve(untouched);
    expect(independentApproval.statusCode).toBe(201);
    const unrelated = independentApproval.json().id;
    expect(await current(s, ap)).toBe(true);

    // No sweep and no DNA approval: the grant must preserve the old lapse.
    await lapse(gx);
    expect(await events(ap)).toEqual([]);

    // Renew without a sweep. Renewal must persist the previous lapse, not revive it.
    expect(await grant(x)).toBeTruthy();
    expect(await events(ap)).toEqual([{ kind: "STALE", reason: "rights expired" }]);
    expect(await current(s, ap)).toBe(false);
    expect(await current(untouched, unrelated)).toBe(true);
    expect(await events(unrelated)).toEqual([]);
    const reviewed = await approve(s);
    expect(reviewed.statusCode).toBe(201);
    expect(await current(s, reviewed.json().id)).toBe(true);
  });
  it("a dependent shot stops being current immediately when rights expire without a sweep", async () => {
    const w = await world();
    const x = await assetVersion(owner, A); const gx = await grant(x);
    const d = await w.dna([x], 0); const s = await w.shot(d);
    const approved = await approve(s);
    expect(approved.statusCode).toBe(201);
    const ap = approved.json().id;
    expect(await current(s, ap)).toBe(true);
    await lapse(gx);
    expect(await events(ap)).toEqual([]);
    expect(await current(s, ap)).toBe(false);
    const impact = await srv.inject({ method: "GET", url: `/v1/artifact-versions/${d}/impact`, headers:h() });
    expect(impact.statusCode).toBe(200);
    expect(impact.json().find((r: any) => r.versionId === s)).toMatchObject({hasCurrentApproval:false, hasOpenApproval:true});
  });
  it("cannot approve a shot whose upstream DNA has no references", async () => {
    const w = await world();
    const d = await w.dna([], 0); const s = await w.shot(d);
    const denied = await approve(s);
    expect(denied.statusCode).toBe(409);
    expect(denied.json().uncleared).toContainEqual({subject:{kind:"version", id:d}, reason:"no_references"});
  });
  it("never revives an approval after a future-dated renewal leaves a coverage gap", async () => {
    const w=await world(); const x=await assetVersion(owner,A); const prior=await grant(x);
    const d=await w.dna([x],0), s=await w.shot(d);
    const approved=await approve(s); expect(approved.statusCode).toBe(201); const ap=approved.json().id;
    const renewal=await post("/v1/rights",{subject:{kind:"asset_version",id:x},source:"scheduled renewal", purposes: ["internal_review", "live_generation"],term_start:new Date(Date.now()+86400000).toISOString()});
    expect(renewal.statusCode).toBe(201); expect(await events(ap)).toEqual([]);
    // Age only isolated fixture records to represent passage of time without a sweep.
    await owner.query("UPDATE rights_records SET created_at=now()-interval '3 days',term_start=now()-interval '3 days',term_end=now()-interval '1 day' WHERE id=$1",[prior]);
    await owner.query("UPDATE approvals SET created_at=now()-interval '2 days' WHERE id=$1",[ap]);
    await owner.query("UPDATE rights_records SET created_at=now()-interval '2 days',term_start=now()-interval '12 hours' WHERE id=$1",[renewal.json().id]);
    expect(await current(s,ap)).toBe(false); expect(await events(ap)).toEqual([]);
    const newApproval=await approve(s); expect(newApproval.statusCode).toBe(201);
    expect(await current(s,newApproval.json().id)).toBe(true);
    const sweep=await post("/v1/rights/sweep",{}); expect(sweep.statusCode).toBe(200);
    expect(await events(ap)).toEqual([{kind:"STALE",reason:"rights coverage interrupted"}]);
    expect(await events(newApproval.json().id)).toEqual([]);
  });
  it("recognizes a gapless scheduled renewal without requiring a new approval",async()=>{
    const w=await world(); const x=await assetVersion(owner,A); const prior=await grant(x);
    const d=await w.dna([x],0), s=await w.shot(d);
    const approved=await approve(s); expect(approved.statusCode).toBe(201); const ap=approved.json().id;
    const renewal=await post("/v1/rights",{subject:{kind:"asset_version",id:x},source:"scheduled renewal", purposes: ["internal_review", "live_generation"],term_start:new Date(Date.now()+86400000).toISOString()}); expect(renewal.statusCode).toBe(201);
    await owner.query("UPDATE rights_records SET created_at=now()-interval '3 days',term_start=now()-interval '3 days',term_end=now()-interval '1 day' WHERE id=$1",[prior]);
    await owner.query("UPDATE approvals SET created_at=now()-interval '2 days' WHERE id=$1",[ap]);
    await owner.query("UPDATE rights_records SET created_at=now()-interval '2 days',term_start=(SELECT term_end FROM rights_records WHERE id=$2) WHERE id=$1",[renewal.json().id,prior]);
    expect(await current(s,ap)).toBe(true);
    expect((await post("/v1/rights/sweep",{})).statusCode).toBe(200);
    expect(await events(ap)).toEqual([]);
  });
  // Wait for a real blocked transaction, rather than assuming an HTTP request
  // has reached the lock after an arbitrary sleep.
  async function waitForLockWaiter(blockerPid: number) {
    for (let i=0;i<100;i++) {
      const r=await owner.query("SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND wait_event='advisory'",[blockerPid]);
      if (r.rowCount) return;
      await new Promise(r=>setTimeout(r,10));
    }
    throw new Error("approval did not reach the held advisory lock");
  }
  it("timestamps approval at locked decision time when a rights term begins during contention",async()=>{
    const w=await world(), x=await assetVersion(owner,A), d=await w.dna([x],0), s=await w.shot(d);
    const start=(await owner.query("SELECT date_trunc('milliseconds',clock_timestamp())+interval '2 seconds' AS at")).rows[0].at as Date;
    const g=await post("/v1/rights",{subject:{kind:"asset_version",id:x},source:"future licence", purposes: ["internal_review", "live_generation"],term_start:start.toISOString()});
    expect(g.statusCode).toBe(201);
    const blocker=await owner.connect(); let pending:ReturnType<typeof approve>|undefined;
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1))",[`deps:${A}`]);
      const pid=(await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      pending=approve(s);
      await waitForLockWaiter(pid);
      expect((await blocker.query("SELECT clock_timestamp()<$1::timestamptz AS before",[start])).rows[0].before).toBe(true);
      await blocker.query("SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp())))+0.01)",[start]);
    } finally {
      await blocker.query("ROLLBACK"); blocker.release();
    }
    const response=await pending!; expect(response.statusCode).toBe(201); const ap=response.json().id;
    expect((await owner.query("SELECT created_at >= $2::timestamptz AS after_start FROM approvals WHERE id=$1",[ap,start])).rows[0].after_start).toBe(true);
    expect(await current(s,ap)).toBe(true);
    expect((await post("/v1/rights/sweep")).statusCode).toBe(200);
    expect(await events(ap)).toEqual([]);
  },10000);
  it("refuses approval whose own expiry passes while waiting on the lock",async()=>{
    const w=await world(),s=await w.shot();
    const expires=(await owner.query("SELECT date_trunc('milliseconds',clock_timestamp())+interval '2 seconds' AS at")).rows[0].at as Date;
    const hash=(await owner.query("SELECT hash FROM artifact_versions WHERE id=$1",[s])).rows[0].hash;
    const blocker=await owner.connect(); let pending:ReturnType<typeof post>|undefined;
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT pg_advisory_xact_lock(hashtext($1))",[`deps:${A}`]);
      const pid=(await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      pending=post("/v1/approvals",{subject_version_id:s,hash,decision:"APPROVED",expires_at:expires.toISOString()});
      await waitForLockWaiter(pid);
      await blocker.query("SELECT pg_sleep(GREATEST(0,extract(epoch FROM ($1::timestamptz-clock_timestamp())))+0.01)",[expires]);
    } finally { await blocker.query("ROLLBACK"); blocker.release(); }
    expect((await pending!).statusCode).toBe(422);
    expect((await owner.query("SELECT 1 FROM approvals WHERE subject_version_id=$1",[s])).rowCount).toBe(0);
  },10000);

});
