import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { withTenant } from "../../../packages/db/src/withTenant";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", ED = "00000000-0000-0000-0000-0000000000a3", LIM = "00000000-0000-0000-0000-0000000000a5", OB = "00000000-0000-0000-0000-0000000000b1";
const call = (m: "GET" | "POST" | "PUT", url: string, who = OWN, payload?: object, t = A) => srv.inject({ method: m, url, headers: { authorization: `Bearer test:${t}:${who}` }, payload });

let P: string, char: string, S1: string, RAIN: string, AFTER: string, FLASH: string;
const fact = async (attribute: string, value: string, story_time: number, extra: object = {}, approve = true) => {
  const r = await call("POST", `/v1/projects/${P}/continuity/facts`, OWN, { subject_kind: "character", subject_ref: char, attribute, value, story_time, origin: "human_authored", ...extra });
  expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
  if (approve) expect((await call("POST", `/v1/continuity/facts/${r.json().id}/decisions`, OWN, { decision: "APPROVED", reason: "continuity bible" })).statusCode).toBe(201);
  return r.json().id as string;
};
const scene = async (position: number, story_time: number | null, edit_position?: number) => {
  const id = (await call("POST", `/v1/projects/${P}/scenes`, OWN, { position })).json().id as string;
  if (story_time !== null) expect((await call("PUT", `/v1/scenes/${id}/timing`, OWN, { story_time, edit_position })).statusCode).toBe(200);
  return id;
};
const state = async (sceneId: string, who = OWN) => (await call("GET", `/v1/scenes/${sceneId}/continuity`, who)).json();
const wardrobe = (s: { state: { attribute: string; value: string }[] }) => s.state.find((x) => x.attribute === "wardrobe_condition")?.value;

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner'),($1,$3,'editor'),($1,$4,'director'),($5,$6,'owner')", [A, OWN, ED, LIM, B, OB]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
  P = (await call("POST", "/v1/projects", OWN, { brief: "p" })).json().id;
  const actor = (await call("POST", "/v1/actors", OWN, { identity_type: "synthetic", name: "S" })).json().id;
  char = (await call("POST", `/v1/projects/${P}/characters`, OWN, { actor_id: actor, role_name: "Keeper" })).json().id;
  // Screenplay order 1..4. Story order: S1 (10), rain (50), after (60). The flashback is
  // shot and written last, cut in last, and happens at story time 10.
  S1 = await scene(1, 10, 1); RAIN = await scene(2, 50, 2); AFTER = await scene(3, 60, 3); FLASH = await scene(4, 10, 99);
  await fact("wardrobe_condition", "dry linen dress", 10);
  await fact("wardrobe_condition", "soaked linen dress", 50);
});
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

describe("Film Memory (CM-002 Phase C)", () => {
  it("keeps four orderings apart: screenplay, narrative, editorial, and production (not built)", async () => {
    const q = (await call("GET", `/v1/projects/${P}/sequences`)).json();
    expect(q.screenplay).toEqual([S1, RAIN, AFTER, FLASH]);
    expect(q.narrative.slice(0, 2).sort()).toEqual([S1, FLASH].sort());
    expect(q.narrative.slice(2)).toEqual([RAIN, AFTER]);
    expect(q.editorial).toEqual([S1, RAIN, AFTER, FLASH]);
    expect(q.production).toBeNull();
  });

  it("MANDATORY: a flashback to the dry scene gets the dry garment wherever it is cut, and later scenes get the wet one", async () => {
    expect(wardrobe(await state(S1))).toBe("dry linen dress");
    expect(wardrobe(await state(FLASH))).toBe("dry linen dress");   // last in the edit, still dry
    expect(wardrobe(await state(RAIN))).toBe("soaked linen dress");
    expect(wardrobe(await state(AFTER))).toBe("soaked linen dress");
  });

  it("CM-OSS-T10: a request that contradicts approved chronology is a review blocker, and clears when withdrawn", async () => {
    const wet = await call("POST", `/v1/scenes/${FLASH}/continuity/requests`, OWN, { subject_kind: "character", subject_ref: char, attribute: "wardrobe_condition", value: "soaked linen dress", origin: "ai_proposed" });
    expect(wet.statusCode).toBe(201);
    expect(wet.json().conflicts[0]).toMatchObject({ requested: "soaked linen dress", approved: "dry linen dress" });
    expect((await state(FLASH)).conflicts).toHaveLength(1);
    const snap = await call("POST", `/v1/scenes/${FLASH}/continuity/snapshots`);
    expect(snap.statusCode).toBe(409); expect(snap.json().code).toBe("CONTINUITY_CONFLICT");
    // The request never changed what is true.
    expect(wardrobe(await state(FLASH))).toBe("dry linen dress");
    expect((await call("POST", `/v1/continuity/requests/${wet.json().id}/withdraw`, OWN, { reason: "wrong scene" })).statusCode).toBe(200);
    expect((await state(FLASH)).conflicts).toHaveLength(0);
    expect((await call("POST", `/v1/continuity/requests/${wet.json().id}/withdraw`)).statusCode).toBe(409);
    // A request that agrees is not a conflict.
    const ok = await call("POST", `/v1/scenes/${FLASH}/continuity/requests`, OWN, { subject_kind: "character", subject_ref: char, attribute: "wardrobe_condition", value: "Dry linen dress", origin: "human_authored" });
    expect(ok.json().conflicts).toEqual([]);
  });

  it("an AI-proposed fact changes nothing until a person approves it with a reason", async () => {
    const ai = await fact("appearance", "grey hair, burn scar on left hand", 20, { origin: "ai_proposed" }, false);
    expect((await state(FLASH)).state.some((x: { attribute: string }) => x.attribute === "appearance")).toBe(false);
    const noReason = await call("POST", `/v1/continuity/facts/${ai}/decisions`, OWN, { decision: "APPROVED" });
    expect(noReason.statusCode).toBe(422); expect(noReason.json().code).toBe("REASON_REQUIRED");
    expect((await call("POST", `/v1/continuity/facts/${ai}/decisions`, OWN, { decision: "APPROVED", reason: "matches the script, page 12" })).statusCode).toBe(201);
    expect((await state(AFTER)).state.find((x: { attribute: string }) => x.attribute === "appearance").value).toMatch(/burn scar/);
    expect((await state(FLASH)).state.some((x: { attribute: string }) => x.attribute === "appearance")).toBe(false); // story time 10 is before the scar
  });

  it("refuses two different approved facts for the same moment, and a replacement without a reason", async () => {
    const other = await fact("location", "harbour office", 30);
    const clash = await fact("location", "market", 30, {}, false);
    const r = await call("POST", `/v1/continuity/facts/${clash}/decisions`, OWN, { decision: "APPROVED", reason: "x" });
    expect(r.statusCode).toBe(409); expect(r.json().code).toBe("FACT_CONFLICT"); expect(r.json().conflicts_with).toEqual([other]);
    const repl = await fact("location", "market", 30, { supersedes_fact_id: other }, false);
    expect((await call("POST", `/v1/continuity/facts/${repl}/decisions`, OWN, { decision: "APPROVED" })).json().code).toBe("REASON_REQUIRED");
    expect((await call("POST", `/v1/continuity/facts/${repl}/decisions`, OWN, { decision: "APPROVED", reason: "script revision 4" })).statusCode).toBe(201);
    expect((await state(AFTER)).state.find((x: { attribute: string }) => x.attribute === "location").value).toBe("market");
    expect((await call("POST", `/v1/continuity/facts/${repl}/decisions`, OWN, { decision: "APPROVED", reason: "again" })).statusCode).toBe(409);
  });

  it("refuses to reject a replacement when that would bring back a fact contradicting another approved one", async () => {
    // Codex review finding: A=dry, B=wet replaces A, independent C=wet; rejecting B would restore A beside C.
    const a = await fact("weather", "dry", 70);
    const b = await fact("weather", "wet", 70, { supersedes_fact_id: a });
    const c = await fact("weather", "wet", 70);
    const r = await call("POST", `/v1/continuity/facts/${b}/decisions`, OWN, { decision: "REJECTED", reason: "undo" });
    expect(r.statusCode).toBe(409); expect(r.json().code).toBe("FACT_CONFLICT"); expect(r.json().conflicts_with).toEqual([c]);
    expect((await state(AFTER)).state.find((x: { attribute: string }) => x.attribute === "weather")).toBeUndefined(); // AFTER is at 60, before 70
    // Rejecting C first makes the undo safe, and the older fact returns.
    expect((await call("POST", `/v1/continuity/facts/${c}/decisions`, OWN, { decision: "REJECTED", reason: "dup" })).statusCode).toBe(201);
    expect((await call("POST", `/v1/continuity/facts/${b}/decisions`, OWN, { decision: "REJECTED", reason: "undo" })).statusCode).toBe(201);
    const late = await scene(7, 80);
    expect((await state(late)).state.find((x: { attribute: string; value: string }) => x.attribute === "weather").value).toBe("dry");
  });

  it("lets a replacement be withdrawn when the fact it replaced was already rejected", async () => {
    // Codex review of f673431: the older fact cannot come back, so another approved fact must not block the withdrawal.
    const a = await fact("wardrobe_condition", "dry", 70);
    const b = await fact("wardrobe_condition", "wet", 70, { supersedes_fact_id: a });
    expect((await call("POST", `/v1/continuity/facts/${a}/decisions`, OWN, { decision: "REJECTED", reason: "wrong" })).statusCode).toBe(201);
    await fact("wardrobe_condition", "wet", 70);
    const r = await call("POST", `/v1/continuity/facts/${b}/decisions`, OWN, { decision: "REJECTED", reason: "undo" });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
  });

  it("freezes snapshots, marks only the affected one stale, and recovers an earlier state", async () => {
    const early = (await call("POST", `/v1/scenes/${S1}/continuity/snapshots`)).json();
    const late = (await call("POST", `/v1/scenes/${AFTER}/continuity/snapshots`)).json();
    const again = (await call("POST", `/v1/scenes/${S1}/continuity/snapshots`)).json();
    expect(again.hash).toBe(early.hash); // same facts, same hash
    // New approved fact between story time 10 and 50 changes the early scene's neighbours only if it lands at or before their time.
    const f = await fact("prop_owner", "lantern: the keeper", 55);
    const e2 = (await call("GET", `/v1/continuity/snapshots/${early.id}`)).json(), l2 = (await call("GET", `/v1/continuity/snapshots/${late.id}`)).json();
    expect(e2.current).toBe(true);
    expect(l2.current).toBe(false);
    expect(l2.changed_keys).toEqual(["character:" + char.toLowerCase() + ":prop_owner"]);
    expect(l2.state).toEqual(late.state); // the stored snapshot itself never changed
    // Recovery: rejecting the fact brings the old state back and the snapshot is current again.
    expect((await call("POST", `/v1/continuity/facts/${f}/decisions`, OWN, { decision: "REJECTED", reason: "cut from script" })).statusCode).toBe(201);
    expect((await call("GET", `/v1/continuity/snapshots/${late.id}`)).json().current).toBe(true);
    // Moving a scene in story time also makes its snapshot not current.
    expect((await call("PUT", `/v1/scenes/${S1}/timing`, OWN, { story_time: 11, edit_position: 1 })).statusCode).toBe(200);
    const moved = (await call("GET", `/v1/continuity/snapshots/${early.id}`)).json();
    expect(moved.current).toBe(false); expect(moved.scene_moved).toBe(true);
    await call("PUT", `/v1/scenes/${S1}/timing`, OWN, { story_time: 10, edit_position: 1 });
  });

  it("props, places and story events work like characters, and a character must belong to the project", async () => {
    for (const [kind, ref, attr, value] of [["prop", "lantern", "prop_owner", "the keeper"], ["location", "harbour", "weather", "storm"], ["project", "film", "historical_context", "reconstruction, not documented fact"]]) {
      const r = await call("POST", `/v1/projects/${P}/continuity/facts`, OWN, { subject_kind: kind, subject_ref: ref, attribute: attr, value, story_time: 5, origin: "human_authored" });
      expect(r.statusCode).toBe(201);
      expect((await call("POST", `/v1/continuity/facts/${r.json().id}/decisions`, OWN, { decision: "APPROVED" })).statusCode).toBe(201);
    }
    expect((await state(S1)).state.map((x: { key: string }) => x.key)).toEqual(expect.arrayContaining(["prop:lantern:prop_owner", "location:harbour:weather", "project:film:historical_context"]));
    const bad = await call("POST", `/v1/projects/${P}/continuity/facts`, OWN, { subject_kind: "character", subject_ref: "00000000-0000-0000-0000-000000000042", attribute: "appearance", value: "x", story_time: 1, origin: "human_authored" });
    expect(bad.statusCode).toBe(404);
  });

  it("validates input and handles untimed scenes", async () => {
    const un = await scene(9, null);
    expect((await state(un)).story_time).toBeNull();
    expect((await call("POST", `/v1/scenes/${un}/continuity/snapshots`)).json().code).toBe("SCENE_UNTIMED");
    expect((await call("PUT", `/v1/scenes/${un}/timing`, OWN, { story_time: 1.5 })).statusCode).toBe(422);
    expect((await call("POST", `/v1/projects/${P}/continuity/facts`, OWN, { subject_kind: "prop", subject_ref: "x", attribute: "mood", value: "x", story_time: 1, origin: "human_authored" })).statusCode).toBe(422);
    expect((await call("POST", `/v1/projects/${P}/continuity/facts`, OWN, { subject_kind: "prop", subject_ref: "x", attribute: "weather", value: "x", story_time: 1, origin: "robot" })).statusCode).toBe(422);
    expect((await call("POST", `/v1/projects/${P}/continuity/facts`, OWN, { subject_kind: "prop", subject_ref: "x", attribute: "weather", value: "x", story_time: 1, origin: "human_authored", supersedes_fact_id: "00000000-0000-0000-0000-000000000042" })).statusCode).toBe(404);
  });

  it("an editor can propose but not decide; limited members and other companies cannot reach it", async () => {
    const f = await call("POST", `/v1/projects/${P}/continuity/facts`, ED, { subject_kind: "prop", subject_ref: "key", attribute: "prop_owner", value: "mayor", story_time: 1, origin: "human_authored" });
    expect(f.statusCode).toBe(201);
    expect((await call("POST", `/v1/continuity/facts/${f.json().id}/decisions`, ED, { decision: "APPROVED" })).statusCode).toBe(403);
    await call("PUT", `/v1/members/${LIM}/project-access`, OWN, { scope: "assigned", project_ids: [] });
    for (const [m, url, body] of [["GET", `/v1/projects/${P}/continuity/facts`], ["GET", `/v1/scenes/${S1}/continuity`], ["PUT", `/v1/scenes/${S1}/timing`, { story_time: 1 }], ["POST", `/v1/continuity/facts/${f.json().id}/decisions`, { decision: "REJECTED" }], ["GET", `/v1/projects/${P}/sequences`]] as [string, string, object?][])
      expect((await call(m as "GET", url, LIM, body)).statusCode, url).toBe(404);
    for (const [m, url, body] of [["GET", `/v1/projects/${P}/continuity/facts`], ["GET", `/v1/scenes/${S1}/continuity`], ["POST", `/v1/continuity/facts/${f.json().id}/decisions`, { decision: "REJECTED" }]] as [string, string, object?][])
      expect((await call(m as "GET", url, OB, body, B)).statusCode, url).toBe(404);
    expect((await call("GET", `/v1/projects/${P}/continuity/facts`)).json().some((x: { status: string }) => x.status === "PROPOSED")).toBe(true);
  });

  it("feeds production-context readiness: a conflict blocks creative review, and generation needs a current snapshot", async () => {
    const proj = (await call("POST", "/v1/projects", OWN, { brief: "ctx" })).json().id as string;
    await call("POST", `/v1/projects/${proj}/scripts`, OWN, { content: "words", base_revision: 0 });
    const script = (await owner.query("SELECT id FROM scripts WHERE project_id=$1", [proj])).rows[0].id as string;
    const sc = (await call("POST", `/v1/projects/${proj}/scenes`, OWN, { position: 1 })).json().id as string;
    const shot = (await call("POST", `/v1/scenes/${sc}/shots`, OWN, { duration_frames: 24 })).json().shot_id as string;
    const ver = async (lid: string) => (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1 AND version_no=1", [lid])).rows[0].id as string;
    const context = (await call("POST", `/v1/shots/${shot}/production-contexts`, OWN, { shot_version_id: await ver(shot), input_version_ids: [await ver(script)], base_revision: 0 })).json();
    const codes = async (scope: "creative_review" | "generation_authorization") => (await call("GET", `/v1/production-contexts/${context.id}/readiness`)).json()[scope].blockers.map((b: { code: string }) => b.code);
    // No place in story time: generation is held for want of a snapshot; creative review is not held by continuity.
    expect(await codes("creative_review")).not.toContain("CONTINUITY_CONFLICT");
    expect(await codes("generation_authorization")).toContain("CONTINUITY_SNAPSHOT_MISSING");
    await call("PUT", `/v1/scenes/${sc}/timing`, OWN, { story_time: 5 });
    const f = await call("POST", `/v1/projects/${proj}/continuity/facts`, OWN, { subject_kind: "prop", subject_ref: "lamp", attribute: "weather", value: "dry", story_time: 1, origin: "human_authored" });
    await call("POST", `/v1/continuity/facts/${f.json().id}/decisions`, OWN, { decision: "APPROVED" });
    const snap = await call("POST", `/v1/scenes/${sc}/continuity/snapshots`);
    expect(snap.statusCode).toBe(201);
    expect(await codes("generation_authorization")).not.toContain("CONTINUITY_SNAPSHOT_MISSING");
    // A contradicting request blocks creative review at once.
    const req = await call("POST", `/v1/scenes/${sc}/continuity/requests`, OWN, { subject_kind: "prop", subject_ref: "lamp", attribute: "weather", value: "raining", origin: "ai_proposed" });
    expect(await codes("creative_review")).toContain("CONTINUITY_CONFLICT");
    await call("POST", `/v1/continuity/requests/${req.json().id}/withdraw`);
    expect(await codes("creative_review")).not.toContain("CONTINUITY_CONFLICT");
    // New approved chronology makes the scene's snapshot stale until a new one is taken.
    const g = await call("POST", `/v1/projects/${proj}/continuity/facts`, OWN, { subject_kind: "prop", subject_ref: "lamp", attribute: "weather", value: "rain begins", story_time: 4, origin: "human_authored" });
    await call("POST", `/v1/continuity/facts/${g.json().id}/decisions`, OWN, { decision: "APPROVED" });
    expect(await codes("generation_authorization")).toContain("CONTINUITY_SNAPSHOT_STALE");
    expect((await call("POST", `/v1/scenes/${sc}/continuity/snapshots`)).statusCode).toBe(201);
    expect(await codes("generation_authorization")).not.toContain("CONTINUITY_SNAPSHOT_STALE");
    // Generation is still refused: other checks are unbuilt and providers are disabled.
    expect(await codes("generation_authorization")).toContain("PROVIDER_CAPABILITY_UNAVAILABLE");
  });

  it("is append-only in the database", async () => {
    // As the application's own database role, which is what the service runs as.
    const c = await app.connect();
    try {
      await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      for (const sql of ["UPDATE continuity_facts SET value='x'", "DELETE FROM continuity_facts", "UPDATE continuity_snapshots SET hash='x'", "DELETE FROM continuity_fact_decisions", "UPDATE scene_timing SET story_time=0"]) {
        await c.query("SAVEPOINT s");
        await expect(c.query(sql), sql).rejects.toThrow(/permission denied/);
        await c.query("ROLLBACK TO s");
      }
    } finally { await c.query("ROLLBACK"); c.release(); }
  });
});

// CM-009A review round 4 (Codex on b5ef729): the production stages ask the same question the continuity API asks, at the scene's own story time.
describe("production status and continuity conflicts", () => {
  it("a scene that asks for the costume that is approved AT ITS MOMENT is not a conflict, though an earlier costume differs", async () => {
    const { productionStatus } = await import("../src/orchestrator");
    const P2 = (await call("POST", "/v1/projects", OWN, { brief: "r4" })).json().id as string;
    const ch = (await call("POST", `/v1/projects/${P2}/characters`, OWN, { actor_id: (await call("POST", "/v1/actors", OWN, { identity_type: "synthetic", name: "S2" })).json().id, role_name: "K2" })).json().id as string;
    const mk = async (value: string, story_time: number) => { const r = await call("POST", `/v1/projects/${P2}/continuity/facts`, OWN, { subject_kind: "character", subject_ref: ch, attribute: "costume", value, story_time, origin: "human_authored" }); await call("POST", `/v1/continuity/facts/${r.json().id}/decisions`, OWN, { decision: "APPROVED", reason: "bible" }); };
    await mk("red", 10); await mk("blue", 50);
    const sc = (await call("POST", `/v1/projects/${P2}/scenes`, OWN, { position: 1 })).json().id as string;
    await call("PUT", `/v1/scenes/${sc}/timing`, OWN, { story_time: 60, edit_position: 1 });
    await call("POST", `/v1/scenes/${sc}/continuity/requests`, OWN, { subject_kind: "character", subject_ref: ch, attribute: "costume", value: "blue", origin: "ai_proposed" });
    expect((await call("GET", `/v1/scenes/${sc}/continuity`)).json().conflicts ?? []).toHaveLength(0);                   // the continuity API: no conflict
    const status = await withTenant(app, A, (c: any) => productionStatus(c, P2));
    expect(status.stages.find((s) => s.id === "continuity_inspection")!.done).toBe(true);                               // before the fix: false, the stage said there was a conflict
    await call("POST", `/v1/scenes/${sc}/continuity/requests`, OWN, { subject_kind: "character", subject_ref: ch, attribute: "costume", value: "green", origin: "ai_proposed" });
    const after = await withTenant(app, A, (c: any) => productionStatus(c, P2));
    expect(after.stages.find((s) => s.id === "continuity_inspection")!.done).toBe(false);                               // a real conflict still blocks
  });
});
