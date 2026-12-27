import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { GUIDANCE, POLICY_VERSION, evaluate } from "../src/policy";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", ED = "00000000-0000-0000-0000-0000000000a2", LIM = "00000000-0000-0000-0000-0000000000a5", OB = "00000000-0000-0000-0000-0000000000b1";
const call = (m: "GET" | "POST" | "PUT", url: string, who = OWN, payload?: object, t = A) => srv.inject({ method: m, url, headers: { authorization: `Bearer test:${t}:${who}` }, payload });
const seen = new Set<string>();
const evalOf = async (action: string, subject_id: string, who = OWN) => { const r = await call("POST", "/v1/policy/evaluations", who, { action, subject_id }); if (r.statusCode === 201) for (const f of r.json().failed) seen.add(f.code); return r; };

let project: string, shot: string, scriptV: { id: string; hash: string }, shotV: string, ctx: { id: string; context_hash: string };
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner'),($1,$3,'editor'),($1,$4,'director'),($5,$6,'owner')", [A, OWN, ED, LIM, B, OB]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
  project = (await call("POST", "/v1/projects", OWN, { brief: "p" })).json().id;
  await call("POST", `/v1/projects/${project}/scripts`, OWN, { content: "words", base_revision: 0 });
  const script = (await owner.query("SELECT id FROM scripts WHERE project_id=$1", [project])).rows[0].id;
  const scene = (await call("POST", `/v1/projects/${project}/scenes`, OWN, { position: 1 })).json().id;
  shot = (await call("POST", `/v1/scenes/${scene}/shots`, OWN, { duration_frames: 24 })).json().shot_id;
  scriptV = (await owner.query("SELECT id,hash FROM artifact_versions WHERE logical_id=$1 AND version_no=1", [script])).rows[0];
  shotV = (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1 AND version_no=1", [shot])).rows[0].id;
  ctx = (await call("POST", `/v1/shots/${shot}/production-contexts`, OWN, { shot_version_id: shotV, input_version_ids: [scriptV.id], base_revision: 0 })).json();
});
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

describe("unified production policy (CM-002 Phase E)", () => {
  it("lists the policy version and the eight separate decisions", async () => {
    const r = (await call("GET", "/v1/policy")).json();
    expect(r.policy_version).toBe(POLICY_VERSION);
    expect(r.actions.map((a: { action: string }) => a.action)).toEqual(["draft_editing", "creative_approval", "storyboard_approval", "generation_readiness", "take_selection", "timeline_assembly", "private_render", "private_export"]);
  });

  it("answers every question with version, evaluated versions, failures with who and how, and a time", async () => {
    const r = await evalOf("creative_approval", ctx.id);
    expect(r.statusCode).toBe(201);
    const e = r.json();
    expect(e).toMatchObject({ action: "creative_approval", policy_version: POLICY_VERSION, eligible: false, role: "owner" });
    expect(e.evaluated).toMatchObject({ context_id: ctx.id, context_hash: ctx.context_hash, shot_version_id: shotV, input_version_ids: [scriptV.id], shot_spec: null, continuity_snapshot: null });
    expect(Date.parse(e.evaluated_at)).not.toBeNaN();
    expect(e.failed).toEqual([expect.objectContaining({ code: "INPUT_NOT_APPROVED", responsible_party: "director", corrective_action: expect.stringMatching(/Approve/), ids: [scriptV.id] })]);
    // The answer is kept and can be read back.
    const back = (await call("GET", `/v1/policy/evaluations/${e.id}`)).json();
    expect(back).toMatchObject({ id: e.id, eligible: false, policy_version: POLICY_VERSION, subject_id: ctx.id });
  });

  it("becomes eligible when conditions are met, and the approval carries the evaluation behind it", async () => {
    expect((await call("POST", "/v1/approvals", OWN, { subject_version_id: scriptV.id, hash: scriptV.hash, decision: "APPROVED" })).statusCode).toBe(201);
    const e = (await evalOf("creative_approval", ctx.id)).json();
    expect(e.eligible).toBe(true); expect(e.failed).toEqual([]);
    const ok = await call("POST", `/v1/production-contexts/${ctx.id}/approvals`, OWN, { scope: "creative_review", decision: "APPROVED", context_hash: ctx.context_hash });
    expect(ok.statusCode).toBe(201);
    const row = (await owner.query("SELECT a.policy_evaluation_id, e.action, e.eligible, e.evaluated->>'context_hash' h FROM context_approvals a JOIN policy_evaluations e ON e.id=a.policy_evaluation_id WHERE a.id=$1", [ok.json().id])).rows[0];
    expect(row).toMatchObject({ action: "creative_approval", eligible: true, h: ctx.context_hash });
    expect(ok.json().policy_evaluation_id).toBe(row.policy_evaluation_id);
  });

  it("makes a role that is not enough a named failure, not a silent refusal", async () => {
    const e = (await evalOf("creative_approval", ctx.id, ED)).json();
    expect(e.eligible).toBe(false);
    expect(e.failed[0]).toMatchObject({ code: "ROLE_NOT_PERMITTED", responsible_party: "owner" });
    expect((await evalOf("draft_editing", project, ED)).json().eligible).toBe(true);
    expect((await evalOf("draft_editing", project, OWN)).json().eligible).toBe(true);
  });

  it("never makes generation, storyboard, take selection or export eligible, each with guidance", async () => {
    const gen = (await evalOf("generation_readiness", ctx.id)).json();
    expect(gen.eligible).toBe(false);
    expect(gen.failed.map((f: { code: string }) => f.code)).toEqual(expect.arrayContaining(["SHOT_SPEC_MISSING", "PROVIDER_CAPABILITY_UNAVAILABLE", "STORYBOARD_MISSING", "CONTINUITY_SNAPSHOT_MISSING"]));
    expect(gen.failed.find((f: { code: string }) => f.code === "PROVIDER_CAPABILITY_UNAVAILABLE").responsible_party).toBe("owner");
    // Assembling a cut needs only the role (the media is checked when the timeline is saved); export needs a render, which does not exist.
    expect((await evalOf("timeline_assembly", project)).json().eligible).toBe(true);
    for (const [action, subject] of [["storyboard_approval", ctx.id], ["take_selection", ctx.id], ["private_export", project]] as const) {
      const e = (await evalOf(action, subject)).json();
      expect(e.eligible, action).toBe(false);
      expect(e.failed.every((f: { responsible_party: string; corrective_action: string }) => f.responsible_party && f.corrective_action && !/No guidance/.test(f.corrective_action)), action).toBe(true);
    }
  });

  it("refuses to approve through the route when the engine says no, and reports the same failures", async () => {
    const ctx2 = (await call("POST", `/v1/shots/${shot}/production-contexts`, OWN, { shot_version_id: shotV, input_version_ids: [scriptV.id], base_revision: 1 })).json();
    for (const scope of ["generation_authorization", "take_selection", "final_export"]) {
      const r = await call("POST", `/v1/production-contexts/${ctx2.id}/approvals`, OWN, { scope, decision: "APPROVED", context_hash: ctx2.context_hash });
      expect(r.statusCode, scope).toBe(409); expect(r.json().code).toBe("NOT_READY"); expect(r.json().policy_version).toBe(POLICY_VERSION);
      expect(r.json().blockers.every((b: { responsible_party: string }) => b.responsible_party), scope).toBe(true);
    }
    const old = await call("POST", `/v1/production-contexts/${ctx.id}/approvals`, OWN, { scope: "creative_review", decision: "APPROVED", context_hash: ctx.context_hash });
    expect(old.statusCode).toBe(409); expect(old.json().blockers.map((b: { code: string }) => b.code)).toContain("CONTEXT_SUPERSEDED");
  });

  it("has guidance for every blocker code any check can produce", async () => {
    const src = readFileSync(new URL("../src/context-readiness.ts", import.meta.url), "utf8");
    const codes = new Set([...src.matchAll(/code: "([A-Z_]+)"/g)].map((m) => m[1]!));
    const missing = [...codes, ...seen].filter((c) => !GUIDANCE[c]);
    expect(missing).toEqual([]);
    expect(codes.size).toBeGreaterThan(10);
  });

  it("enforces project scope and company boundaries on evaluations", async () => {
    await call("PUT", `/v1/members/${LIM}/project-access`, OWN, { scope: "assigned", project_ids: [] });
    expect((await evalOf("creative_approval", ctx.id, LIM)).statusCode).toBe(404);
    expect((await evalOf("draft_editing", project, LIM)).statusCode).toBe(404);
    const kept = (await evalOf("draft_editing", project)).json().id;
    expect((await call("GET", `/v1/policy/evaluations/${kept}`, LIM)).statusCode).toBe(404);
    const other = await call("POST", "/v1/policy/evaluations", OB, { action: "draft_editing", subject_id: project }, B);
    expect(other.statusCode).toBe(404);
    expect((await call("GET", `/v1/policy/evaluations/${kept}`, OB, undefined, B)).statusCode).toBe(404);
    expect((await call("POST", "/v1/policy/evaluations", OWN, { action: "launch_rocket", subject_id: project })).statusCode).toBe(422);
    expect((await evalOf("creative_approval", "00000000-0000-4000-8000-000000000042")).statusCode).toBe(404);
  });
});

describe("the evidence recorded is the evidence decided on", () => {
  // Codex review of 30cb87e: a recompile between reading the specification and running the checks could
  // leave an evaluation that names one specification and judges another.
  it("waits for a specification compile or snapshot in flight before it reads anything", async () => {
    for (const lock of ["screenplay", "film"]) {
      const open = async () => { const c = await app.connect(); await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]); return c; };
      const writer = await open(), reader = await open();
      try {
        await writer.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${lock}:${project}`]);   // a compile or snapshot, mid-way
        let done = false;
        const answer = evaluate(reader, { action: "creative_approval", subjectId: ctx.id, role: "owner", now: new Date() }).finally(() => { done = true; });
        await new Promise((r) => setTimeout(r, 400));
        expect(done, lock).toBe(false);
        await writer.query("COMMIT");
        expect((await answer).action).toBe("creative_approval");
      } finally { await writer.query("ROLLBACK").catch(() => {}); await reader.query("ROLLBACK"); writer.release(); reader.release(); }
    }
  });
});

describe("the moment of judgment", () => {
  // Codex review of 54dc936: waiting for the new locks could outlast an approval, and the old instant was still used.
  it("judges at the time it actually decides, after any wait for locks", async () => {
    const proj = (await call("POST", "/v1/projects", OWN, { brief: "late" })).json().id as string;
    await call("POST", `/v1/projects/${proj}/scripts`, OWN, { content: "words", base_revision: 0 });
    const script = (await owner.query("SELECT id FROM scripts WHERE project_id=$1", [proj])).rows[0].id;
    const sv = (await owner.query("SELECT id,hash FROM artifact_versions WHERE logical_id=$1 AND version_no=1", [script])).rows[0];
    const scene = (await call("POST", `/v1/projects/${proj}/scenes`, OWN, { position: 1 })).json().id;
    const sh = (await call("POST", `/v1/scenes/${scene}/shots`, OWN, { duration_frames: 24 })).json().shot_id;
    const shV = (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no DESC LIMIT 1", [sh])).rows[0].id;
    const c2 = (await call("POST", `/v1/shots/${sh}/production-contexts`, OWN, { shot_version_id: shV, input_version_ids: [sv.id], base_revision: 0 })).json();
    expect((await call("POST", "/v1/approvals", OWN, { subject_version_id: sv.id, hash: sv.hash, decision: "APPROVED", expires_at: new Date(Date.now() + 1500).toISOString() })).statusCode).toBe(201);
    const open = async () => { const c = await app.connect(); await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]); return c; };
    const writer = await open(), reader = await open();
    try {
      await writer.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`screenplay:${proj}`]);
      const answer = evaluate(reader, { action: "creative_approval", subjectId: c2.id, role: "owner", now: new Date() });
      await new Promise((r) => setTimeout(r, 2200));       // the approval lapses while the evaluation waits
      await writer.query("COMMIT");
      const e = await answer;
      expect(e.eligible).toBe(false);
      expect(e.failed.map((f) => f.code)).toContain("INPUT_NOT_APPROVED");
      expect(Date.parse(e.evaluated_at)).toBeGreaterThan(Date.now() - 1500);   // recorded as the later instant
    } finally { await writer.query("ROLLBACK").catch(() => {}); await reader.query("ROLLBACK"); writer.release(); reader.release(); }
  });
});

describe("the database refuses an approval the policy layer did not clear", () => {
  const approvalRow = (evalId: string | null, hash = ctx.context_hash, scope = "creative_review", contextId?: string, createdAt = "now()") =>
    owner.query(`INSERT INTO context_approvals(tenant_id,shot_id,context_id,context_hash,scope,decision,approver_id,role,created_at,policy_evaluation_id) VALUES ($1,$2,$3,$4,$5,'APPROVED',$6,'owner',${createdAt},$7)`, [A, shot, contextId ?? ctx.id, hash, scope, OWN, evalId]);
  const evalRow = async (over: Record<string, unknown> = {}) => {
    const v = { action: "creative_approval", subject: ctx.id, eligible: true, failed: "[]", hash: ctx.context_hash, at: "now()", ...over };
    return (await owner.query(`INSERT INTO policy_evaluations(tenant_id,project_id,action,subject_kind,subject_id,policy_version,eligible,failed,evaluated,evaluated_by,role,evaluated_at) VALUES ($1,$2,$3,'production_context',$4,'cm.policy.v1',$5,$6,$7,$8,'owner',${v.at}) RETURNING id`,
      [A, project, v.action, v.subject, v.eligible, v.failed, JSON.stringify({ context_hash: v.hash }), OWN])).rows[0].id as string;
  };
  it("no evaluation at all", async () => { await expect(approvalRow(null)).rejects.toThrow(/policy evaluation/); });
  it("an evaluation that said no cannot be inconsistent, and cannot back an approval", async () => {
    await expect(evalRow({ eligible: true, failed: '[{"code":"X"}]' })).rejects.toThrow(/check/);
    const no = await evalRow({ eligible: false, failed: '[{"code":"X"}]' });
    await expect(approvalRow(no)).rejects.toThrow(/policy evaluation/);
  });
  it("an evaluation of a different action, context, manifest or age", async () => {
    await expect(approvalRow(await evalRow({ action: "private_export" }))).rejects.toThrow(/policy evaluation/);
    await expect(approvalRow(await evalRow({ subject: scriptV.id }))).rejects.toThrow(/policy evaluation/);
    await expect(approvalRow(await evalRow({ hash: "f".repeat(64) }))).rejects.toThrow(/policy evaluation/);
    await expect(approvalRow(await evalRow({ at: "now() - interval '10 minutes'" }))).rejects.toThrow(/policy evaluation/);
    await expect(approvalRow(await evalRow(), ctx.context_hash, "generation_authorization")).rejects.toThrow(/policy evaluation/);
  });
  it("rejections and holds need no evaluation, and the application role cannot edit evaluations", async () => {
    await expect(owner.query("INSERT INTO context_approvals(tenant_id,shot_id,context_id,context_hash,scope,decision,approver_id,role,created_at) VALUES ($1,$2,$3,$4,'creative_review','HELD',$5,'owner',now())", [A, shot, ctx.id, ctx.context_hash, OWN])).resolves.toBeTruthy();
    const c = await app.connect();
    try {
      await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      for (const sql of ["UPDATE policy_evaluations SET eligible=true", "DELETE FROM policy_evaluations"]) { await c.query("SAVEPOINT s"); await expect(c.query(sql), sql).rejects.toThrow(/permission denied/); await c.query("ROLLBACK TO s"); }
    } finally { await c.query("ROLLBACK"); c.release(); }
  });
});
