import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { assetVersion } from "./helpers-cast";
import { manifestOf } from "./dna-fixture";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", LIM = "00000000-0000-0000-0000-0000000000a5", OB = "00000000-0000-0000-0000-0000000000b1";
const call = (m: "GET" | "POST" | "PUT", url: string, who = OWN, payload?: object, t = A) => srv.inject({ method: m, url, headers: { authorization: `Bearer test:${t}:${who}` }, payload });

type Line = { id?: string; character_id?: string; speaker?: string; text: string };
let P: string, hero: string, heroDna: string, scriptV: string;
let doc: { base_revision: number; scenes: any[] };   // the working screenplay (ids filled in after the first save)
let rev = 0;
const save = async (d = doc) => { const r = await call("POST", `/v1/projects/${P}/screenplay/revisions`, OWN, d); if (r.statusCode === 201) { rev = r.json().revision_no; } return r; };
const tree = async () => (await call("GET", `/v1/projects/${P}/screenplay`)).json();
const ver = async (lid: string) => (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1 ORDER BY version_no DESC LIMIT 1", [lid])).rows[0].id as string;
async function shotIn(sceneId: string, frames = 48) {
  const shot = (await call("POST", `/v1/scenes/${sceneId}/shots`, OWN, { duration_frames: frames })).json().shot_id as string;
  const c = await call("POST", `/v1/shots/${shot}/production-contexts`, OWN, { shot_version_id: await ver(shot), input_version_ids: [scriptV, heroDna], base_revision: 0 });
  expect(c.statusCode, JSON.stringify(c.json())).toBe(201);
  return { shot, context: c.json().id as string };
}
const specBody = (context: string, base: number, beat: string, dialogue: string[], extra: object = {}) => ({
  context_id: context, base_revision: base, narrative_purpose: "Show her resolve", beat_element_id: beat, dialogue_element_ids: dialogue, character_ids: [hero],
  framing: { shot_size: "close_up", angle: "eye_level", movement: "static" }, ...extra });
const compile = (shot: string, body: object) => call("POST", `/v1/shots/${shot}/specs`, OWN, body);

let S1: any, S2: any, B1: any, B2: any, D1: any, D2: any, D3: any;
let tight: { shot: string; context: string };
let shotA: { shot: string; context: string }, shotB: { shot: string; context: string }, shotC: { shot: string; context: string };

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner'),($1,$3,'director'),($4,$5,'owner')", [A, OWN, LIM, B, OB]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
  P = (await call("POST", "/v1/projects", OWN, { brief: "p" })).json().id;
  await call("POST", `/v1/projects/${P}/scripts`, OWN, { content: "words", base_revision: 0 });
  scriptV = await ver((await owner.query("SELECT id FROM scripts WHERE project_id=$1", [P])).rows[0].id);
  const actor = (await call("POST", "/v1/actors", OWN, { identity_type: "synthetic", name: "S" })).json().id;
  hero = (await call("POST", `/v1/projects/${P}/characters`, OWN, { actor_id: actor, role_name: "Keeper" })).json().id;
  const ref = await assetVersion(owner, A);
  heroDna = (await call("POST", `/v1/characters/${hero}/dna-versions`, OWN, { base_version: 0, manifest: manifestOf([ref]), reference_asset_version_ids: [ref] })).json().version_id;
  doc = { base_revision: 0, scenes: [
    { heading: "INT. HARBOUR OFFICE - DAY", beats: [{ purpose: "She learns the ship is late", dialogue: [{ character_id: hero, text: "Where is the Santa Maria?" }, { character_id: hero, text: "Then we wait." }] }] },
    { heading: "EXT. MARKET - DAY", beats: [{ purpose: "She meets the merchant", dialogue: [{ speaker: "Merchant", text: "Prices have doubled." }] }] },
  ] };
  expect((await save()).statusCode).toBe(201);
  const t = await tree();
  [S1, S2] = t.scenes; B1 = S1.beats[0]; B2 = S2.beats[0]; [D1, D2] = B1.dialogue; D3 = B2.dialogue[0];
  shotA = await shotIn(S1.scene_id); shotB = await shotIn(S2.scene_id); shotC = await shotIn(S1.scene_id);
});
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

describe("structured screenplay (CM-002 Phase D)", () => {
  it("gives every scene, beat and line a stable ID and ties each scene to a production scene", async () => {
    expect(rev).toBe(1);
    for (const e of [S1, S2, B1, B2, D1, D2, D3]) expect(e.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(S1.scene_id).toMatch(/^[0-9a-f-]{36}$/); expect(S1.scene_id).not.toBe(S2.scene_id);
    expect(B1.dialogue.map((d: Line) => d.text)).toEqual(["Where is the Santa Maria?", "Then we wait."]);
    expect((await call("GET", `/v1/projects/${P}/sequences`)).json().screenplay).toEqual([S1.scene_id, S2.scene_id]);
  });

  it("rejects malformed screenplays with every problem listed and saves nothing", async () => {
    const r = await save({ base_revision: 1, scenes: [{ heading: "", mood: 1, beats: [{ purpose: "p", dialogue: [{ text: "hi" }] }] }] } as never);
    expect(r.statusCode).toBe(422); expect(r.json().code).toBe("INVALID_SCREENPLAY");
    expect(r.json().problems.map((p: { path: string }) => p.path)).toEqual(expect.arrayContaining(["/scenes/0/heading", "/scenes/0/mood", "/scenes/0/beats/0/dialogue/0"]));
    const dup = await save({ base_revision: 1, scenes: [{ id: S1.id, heading: "a" }, { id: S1.id, heading: "b" }] });
    expect(dup.statusCode).toBe(422);
    expect((await call("GET", `/v1/projects/${P}/screenplay`)).json().revision).toBe(1);
  });

  it("refuses unknown IDs, wrong kinds, other projects' characters and stale bases", async () => {
    expect((await save({ base_revision: 1, scenes: [{ id: "00000000-0000-4000-8000-000000000042", heading: "x" }] })).statusCode).toBe(404);
    expect((await save({ base_revision: 1, scenes: [{ id: B1.id, heading: "x" }] })).statusCode).toBe(422);
    expect((await save({ base_revision: 1, scenes: [{ heading: "x", beats: [{ purpose: "p", dialogue: [{ character_id: "00000000-0000-4000-8000-000000000042", text: "hi" }] }] }] })).statusCode).toBe(404);
    const stale = await save({ base_revision: 0, scenes: [] });
    expect(stale.statusCode).toBe(409); expect(stale.json().code).toBe("REVISION_CONFLICT");
  });

  it("compiles a validated shot specification from exact versions, duration and context", async () => {
    const r = await compile(shotA.shot, specBody(shotA.context, 0, B1.id, [D1.id, D2.id], { location_refs: ["harbour office"], performance_direction: [{ character_id: hero, direction: "tired but steady" }], visual_constraints: ["no lens flare"], audio_constraints: ["room tone only"], instructions: [{ key: "lens_mm", value: 50 }] }));
    expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
    const s = r.json().spec;
    expect(s.schema).toBe("cm.shot-spec.v1");
    expect(s.duration).toEqual({ frames: 48, fps: 24 });
    expect(s.dialogue.map((d: { text: string }) => d.text)).toEqual(["Where is the Santa Maria?", "Then we wait."]);
    expect(s.dialogue[0].element_version_id).toBe(D1.version_id);
    expect(s.beat.element_version_id).toBe(B1.version_id);
    expect(s.characters).toEqual([{ character_id: hero, dna_version_id: heroDna }]);
    expect(s.dependency_versions).toEqual([scriptV, heroDna].sort());
    expect(s.context.hash).toMatch(/^[0-9a-f]{64}$/);
    expect(s.instructions).toEqual([{ key: "lens_mm", value: 50, supported: true }]);
    expect(r.json().unsupported).toEqual([]);
    expect(r.json().generation_ready).toBe(false);
    // The second shot in the same scene cites only one line.
    expect((await compile(shotC.shot, specBody(shotC.context, 0, B1.id, [D2.id]))).statusCode).toBe(201);
    expect((await compile(shotB.shot, specBody(shotB.context, 0, B2.id, [D3.id], { character_ids: [] }))).statusCode).toBe(201);
  });

  it("names unsupported instructions instead of discarding them, and rejects bad values for supported ones", async () => {
    const x = await compile(shotB.shot, specBody(shotB.context, 1, B2.id, [D3.id], { character_ids: [], instructions: [{ key: "lens_mm", value: 35 }, { key: "film_grain_pass", value: "heavy" }] }));
    expect(x.statusCode).toBe(201);
    expect(x.json().unsupported).toEqual([{ key: "film_grain_pass", value: "heavy", reason: expect.stringMatching(/No provider/) }]);
    expect(x.json().spec.instructions).toContainEqual({ key: "film_grain_pass", value: "heavy", supported: false });
    const bad = await compile(shotB.shot, specBody(shotB.context, 2, B2.id, [D3.id], { character_ids: [], instructions: [{ key: "lens_mm", value: 5000 }] }));
    expect(bad.statusCode).toBe(422); expect(bad.json().problems[0].path).toBe("/instructions/0/value");
  });

  it("rejects specs whose parts do not belong together", async () => {
    const p = (r: { json: () => { problems?: { path: string }[] } }) => r.json().problems?.[0]?.path;
    const strict = await compile(shotC.shot, { ...specBody(shotC.context, 1, B1.id, [D2.id]), mood: "x", framing: { shot_size: "huge", angle: "eye_level", movement: "static" } });
    expect(strict.statusCode).toBe(422);
    expect(strict.json().problems.map((q: { path: string }) => q.path)).toEqual(expect.arrayContaining(["/mood", "/framing/shot_size"]));
    expect(p(await compile(shotC.shot, specBody(shotC.context, 1, B2.id, [D3.id])) as never)).toBe("/beat_element_id");         // beat of another scene
    expect(p(await compile(shotC.shot, specBody(shotC.context, 1, B1.id, [D3.id])) as never)).toBe("/dialogue_element_ids/0");  // line of another beat
    expect(p(await compile(shotC.shot, specBody(shotC.context, 1, B1.id, [D2.id], { character_ids: [] })) as never)).toBe("/dialogue_element_ids/0"); // speaker not listed
    expect((await compile(shotC.shot, specBody(shotC.context, 5, B1.id, [D2.id]))).statusCode).toBe(409);
    expect((await compile(shotC.shot, specBody(shotB.context, 1, B1.id, [D2.id]))).statusCode).toBe(404);                       // context of another shot
    // A character whose identity is not frozen into the context.
    const actor2 = (await call("POST", "/v1/actors", OWN, { identity_type: "synthetic", name: "T" })).json().id;
    const other = (await call("POST", `/v1/projects/${P}/characters`, OWN, { actor_id: actor2, role_name: "Extra" })).json().id;
    const r = await compile(shotC.shot, specBody(shotC.context, 1, B1.id, [D2.id], { character_ids: [hero, other] }));
    expect(r.statusCode).toBe(422); expect(r.json().problems[0].path).toBe("/character_ids/1");
  });

  it("warns when the dialogue cannot fit the frozen duration", async () => {
    tight = await shotIn(S1.scene_id, 24);
    const r = await compile(tight.shot, specBody(tight.context, 0, B1.id, [D1.id, D2.id]));
    expect(r.statusCode).toBe(201);
    expect(r.json().spec.warnings[0]).toMatch(/may not fit/);
  });

  it("MANDATORY: changing one dialogue line reaches only the shots built on it", async () => {
    const d = JSON.parse(JSON.stringify(await tree())); delete d.revision;
    const strip = (t: any) => ({ base_revision: rev, scenes: t.scenes.map((s: any) => ({ id: s.id, heading: s.heading, beats: s.beats.map((b: any) => ({ id: b.id, purpose: b.purpose, dialogue: b.dialogue.map((l: any) => ({ id: l.id, character_id: l.character_id, speaker: l.speaker, text: l.text })) })) })) });
    const next = strip(d); next.scenes[0].beats[0].dialogue[0].text = "Where is the Santa Maria? It was due Monday.";
    const r = await save(next);
    expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
    expect(r.json()).toMatchObject({ added: [], moved: [], removed: [], changed: [D1.id] });
    // Shots A and the tight one cite that line. Shot C is in the same scene but cites another line; shot B is in another scene.
    expect(r.json().impact.shots.sort()).toEqual([shotA.shot, tight.shot].sort());
    expect(r.json().impact.scenes).toEqual([S1.scene_id]);
    const st = async (shot: string) => (await call("GET", `/v1/shots/${shot}/specs`)).json().at(-1).status;
    expect((await st(shotA.shot)).reasons).toContainEqual({ code: "SOURCE_CHANGED", ids: [D1.id] });
    expect((await st(shotC.shot)).current).toBe(true);
    expect((await st(shotB.shot)).current).toBe(true);
    // The same facts are available afterwards from the stored revision.
    const again = (await call("GET", `/v1/projects/${P}/screenplay/revisions/2`)).json();
    expect(again.changed).toEqual([D1.id]); expect(again.impact.shots.sort()).toEqual([shotA.shot, tight.shot].sort());
    // History keeps both wordings under one ID.
    const h = (await call("GET", `/v1/screenplay/elements/${D1.id}/history`)).json();
    expect(h.versions.map((v: { change: string }) => v.change)).toEqual(["added", "changed"]);
    expect(h.versions[0].content.text).toBe("Where is the Santa Maria?");
    // The scenes, beats and characters were not touched.
    for (const id of [S1.id, S2.id, B1.id, B2.id, D2.id, D3.id]) expect((await call("GET", `/v1/screenplay/elements/${id}/history`)).json().versions).toHaveLength(1);
  });

  it("reordering lines moves them without invalidating any shot", async () => {
    const t = await tree();
    const next = { base_revision: rev, scenes: t.scenes.map((s: any) => ({ id: s.id, heading: s.heading, beats: s.beats.map((b: any) => ({ id: b.id, purpose: b.purpose, dialogue: [...b.dialogue].reverse().map((l: any) => ({ id: l.id, character_id: l.character_id, speaker: l.speaker, text: l.text })) })) })) };
    const r = await save(next);
    expect(r.statusCode).toBe(201);
    expect(r.json().changed).toEqual([]); expect(r.json().moved.sort()).toEqual([D1.id, D2.id].sort());
    expect(r.json().impact.shots).toEqual([]);
    expect((await tree()).scenes[0].beats[0].dialogue.map((l: Line) => l.text)[0]).toBe("Then we wait.");
  });

  it("a stale specification cannot be planned as a take until it is compiled again", async () => {
    const stale = (await call("GET", `/v1/shots/${shotA.shot}/specs`)).json().at(-1);
    const refused = await call("POST", `/v1/shots/${shotA.shot}/takes`, OWN, { spec_id: stale.id });
    expect(refused.statusCode).toBe(409); expect(refused.json().code).toBe("SPEC_STALE");
    const t = await tree();
    const beat = t.scenes[0].beats[0];
    const fresh = await compile(shotA.shot, specBody(shotA.context, 1, beat.id, [D1.id, D2.id]));
    expect(fresh.statusCode, JSON.stringify(fresh.json())).toBe(201);
    expect(fresh.json().spec.dialogue[0].text).toBe("Where is the Santa Maria? It was due Monday.");
    const take = await call("POST", `/v1/shots/${shotA.shot}/takes`, OWN, { spec_id: fresh.json().id });
    expect(take.statusCode).toBe(201); expect(take.json()).toMatchObject({ take_no: 1, status: "planned" });
    expect((await call("POST", `/v1/shots/${shotA.shot}/takes`, OWN, { spec_id: fresh.json().id })).json().take_no).toBe(2);
    expect((await call("GET", `/v1/shots/${shotA.shot}/takes`)).json().map((x: { take_no: number }) => x.take_no)).toEqual([1, 2]);
    // The older specification is still stored, and now reports why it is not current.
    const all = (await call("GET", `/v1/shots/${shotA.shot}/specs`)).json();
    expect(all[0].status.reasons.map((x: { code: string }) => x.code)).toEqual(expect.arrayContaining(["SPEC_SUPERSEDED", "SOURCE_CHANGED"]));
  });

  it("feeds readiness: a stale spec blocks creative review; generation needs a current spec with nothing unsupported", async () => {
    const codes = async (context: string, scope: "creative_review" | "generation_authorization") => (await call("GET", `/v1/production-contexts/${context}/readiness`)).json()[scope].blockers.map((b: { code: string }) => b.code);
    // Shot B's latest spec carries an unsupported instruction.
    expect(await codes(shotB.context, "generation_authorization")).toContain("UNSUPPORTED_INSTRUCTIONS");
    // A shot with no spec at all.
    const none = await shotIn(S2.scene_id);
    expect(await codes(none.context, "generation_authorization")).toContain("SHOT_SPEC_MISSING");
    expect(await codes(none.context, "creative_review")).not.toContain("SPEC_STALE");
    // Edit the merchant line: shot B's spec goes stale and creative review notices.
    const t = await tree();
    const next = { base_revision: rev, scenes: t.scenes.map((s: any) => ({ id: s.id, heading: s.heading, beats: s.beats.map((b: any) => ({ id: b.id, purpose: b.purpose, dialogue: b.dialogue.map((l: any) => ({ id: l.id, character_id: l.character_id, speaker: l.speaker, text: l.id === D3.id ? "Prices have tripled." : l.text })) })) })) };
    expect((await save(next)).statusCode).toBe(201);
    expect(await codes(shotB.context, "creative_review")).toContain("SPEC_STALE");
    expect(await codes(shotA.context, "creative_review")).not.toContain("SPEC_STALE");
  });

  it("keeps removed elements in history and refuses to bring one back by ID", async () => {
    const t = await tree();
    const next = { base_revision: rev, scenes: [{ id: t.scenes[0].id, heading: t.scenes[0].heading, beats: t.scenes[0].beats.map((b: any) => ({ id: b.id, purpose: b.purpose, dialogue: b.dialogue.map((l: any) => ({ id: l.id, character_id: l.character_id, speaker: l.speaker, text: l.text })) })) }] };
    const r = await save(next);
    expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
    expect(r.json().removed.sort()).toEqual([S2.id, B2.id, D3.id].sort());
    expect((await tree()).scenes).toHaveLength(1);
    expect((await call("GET", `/v1/screenplay/elements/${D3.id}/history`)).json().versions.at(-1)).toMatchObject({ change: "removed", removed: true });
    expect((await save({ base_revision: rev, scenes: [{ id: S2.id, heading: "back" }] })).statusCode).toBe(422);
    // The production scene row is kept, so shots already built on it are not orphaned.
    expect((await owner.query("SELECT count(*)::int n FROM scenes WHERE id=$1", [S2.scene_id])).rows[0].n).toBe(1);
  });

  it("two revisions saved at once from the same base: one wins, one gets 409", async () => {
    const t = await tree();
    const mk = (h: string) => ({ base_revision: rev, scenes: [{ id: t.scenes[0].id, heading: h, beats: t.scenes[0].beats.map((b: any) => ({ id: b.id, purpose: b.purpose, dialogue: b.dialogue.map((l: any) => ({ id: l.id, character_id: l.character_id, text: l.text })) })) }] });
    const [x, y] = await Promise.all([call("POST", `/v1/projects/${P}/screenplay/revisions`, OWN, mk("INT. HARBOUR - NIGHT")), call("POST", `/v1/projects/${P}/screenplay/revisions`, OWN, mk("INT. HARBOUR - DUSK"))]);
    expect([x.statusCode, y.statusCode].sort()).toEqual([201, 409]);
    rev += 1;
  });

  it("is project-scoped, tenant-scoped and role-checked", async () => {
    await call("PUT", `/v1/members/${LIM}/project-access`, OWN, { scope: "assigned", project_ids: [] });
    for (const [m, url, body] of [["GET", `/v1/projects/${P}/screenplay`], ["POST", `/v1/projects/${P}/screenplay/revisions`, { base_revision: 0, scenes: [] }], ["GET", `/v1/screenplay/elements/${D1.id}/history`], ["GET", `/v1/shots/${shotA.shot}/specs`], ["POST", `/v1/shots/${shotA.shot}/takes`, { spec_id: D1.id }]] as [string, string, object?][])
      expect((await call(m as "GET", url, LIM, body)).statusCode, url).toBe(404);
    for (const [m, url, body] of [["GET", `/v1/projects/${P}/screenplay`], ["GET", `/v1/screenplay/elements/${D1.id}/history`], ["GET", `/v1/shots/${shotA.shot}/specs`], ["POST", `/v1/shots/${shotA.shot}/specs`, {}]] as [string, string, object?][])
      expect((await call(m as "GET", url, OB, body, B)).statusCode, url).toBe(404);
  });

  it("is append-only for the application's database role, and a take can only be planned", async () => {
    const c = await app.connect();
    try {
      await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [A]);
      for (const sql of ["UPDATE sp_element_versions SET content='{}'", "DELETE FROM sp_element_versions", "UPDATE screenplay_revisions SET doc_hash='x'", "UPDATE shot_specs SET spec='{}'", "DELETE FROM shot_specs", "UPDATE takes SET status='planned'", "DELETE FROM takes"]) {
        await c.query("SAVEPOINT s"); await expect(c.query(sql), sql).rejects.toThrow(/permission denied/); await c.query("ROLLBACK TO s");
      }
    } finally { await c.query("ROLLBACK"); c.release(); }
    await expect(owner.query("INSERT INTO takes(tenant_id,project_id,shot_id,spec_id,take_no,status,created_by) SELECT tenant_id,project_id,shot_id,id,99,'rendered',created_by FROM shot_specs LIMIT 1")).rejects.toThrow(/takes_status_check/);
  });
});

// Codex review of f673431: order of scenes, and chronology frozen into a specification.
describe("screenplay order and frozen chronology follow later changes", () => {
  let first: any, second: any;
  beforeAll(async () => {
    P = (await call("POST", "/v1/projects", OWN, { brief: "q" })).json().id;
    await call("POST", `/v1/projects/${P}/scripts`, OWN, { content: "words", base_revision: 0 });
    scriptV = await ver((await owner.query("SELECT id FROM scripts WHERE project_id=$1", [P])).rows[0].id);
    const actor = (await call("POST", "/v1/actors", OWN, { identity_type: "synthetic", name: "S2" })).json().id;
    hero = (await call("POST", `/v1/projects/${P}/characters`, OWN, { actor_id: actor, role_name: "Keeper" })).json().id;
    const ref = await assetVersion(owner, A);
    heroDna = (await call("POST", `/v1/characters/${hero}/dna-versions`, OWN, { base_version: 0, manifest: manifestOf([ref], "q"), reference_asset_version_ids: [ref] })).json().version_id;
    rev = 0;
    doc = { base_revision: 0, scenes: [
      { heading: "INT. ONE", beats: [{ purpose: "one", dialogue: [{ character_id: hero, text: "First." }] }] },
      { heading: "INT. TWO", beats: [{ purpose: "two", dialogue: [{ character_id: hero, text: "Second." }] }] },
    ] };
    expect((await save()).statusCode).toBe(201);
    [first, second] = (await tree()).scenes;
  });
  const seq = async () => (await call("GET", `/v1/projects/${P}/sequences`)).json();

  it("shows the screenplay sequence in its current order and drops removed scenes", async () => {
    expect((await seq()).screenplay).toEqual([first.scene_id, second.scene_id]);
    const swapped = { base_revision: rev, scenes: [
      { id: second.id, heading: "INT. TWO", beats: second.beats.map((b: any) => ({ id: b.id, purpose: b.purpose, dialogue: b.dialogue.map((d: any) => ({ id: d.id, character_id: hero, text: d.text })) })) },
      { id: first.id, heading: "INT. ONE", beats: first.beats.map((b: any) => ({ id: b.id, purpose: b.purpose, dialogue: b.dialogue.map((d: any) => ({ id: d.id, character_id: hero, text: d.text })) })) },
    ] };
    expect((await save(swapped)).statusCode).toBe(201);
    expect((await seq()).screenplay).toEqual([second.scene_id, first.scene_id]);
    const dropped = { base_revision: rev, scenes: [swapped.scenes[0]] };
    expect((await save(dropped)).statusCode).toBe(201);
    expect((await seq()).screenplay).toEqual([second.scene_id]);
  });

  it("marks a specification stale when the chronology it froze changes, and a new snapshot does not repair it", async () => {
    const t = await tree(); const sc = t.scenes[0]; const beat = sc.beats[0]; const line = beat.dialogue[0];
    expect((await call("PUT", `/v1/scenes/${sc.scene_id}/timing`, OWN, { story_time: 10, edit_position: 1 })).statusCode).toBe(200);
    const addFact = async (value: string) => {
      const f = await call("POST", `/v1/projects/${P}/continuity/facts`, OWN, { subject_kind: "character", subject_ref: hero, attribute: "wardrobe_condition", value, story_time: 10, origin: "human_authored" });
      expect((await call("POST", `/v1/continuity/facts/${f.json().id}/decisions`, OWN, { decision: "APPROVED", reason: "bible" })).statusCode).toBe(201);
      return f.json().id as string;
    };
    const red = await addFact("red");
    expect((await call("POST", `/v1/scenes/${sc.scene_id}/continuity/snapshots`, OWN)).statusCode).toBe(201);
    const x = await shotIn(sc.scene_id);
    const spec = await compile(x.shot, specBody(x.context, 0, beat.id, [line.id]));
    expect(spec.statusCode, JSON.stringify(spec.json())).toBe(201);
    expect(spec.json().spec.continuity.requirements.length).toBe(1);
    const status = async (n = 0) => (await call("GET", `/v1/shots/${x.shot}/specs`)).json()[n].status;
    expect((await status()).current).toBe(true);
    // Approved chronology changes: the replacement coat means the frozen requirement is no longer true.
    const blue = await call("POST", `/v1/projects/${P}/continuity/facts`, OWN, { subject_kind: "character", subject_ref: hero, attribute: "wardrobe_condition", value: "blue", story_time: 10, origin: "human_authored", supersedes_fact_id: red });
    expect((await call("POST", `/v1/continuity/facts/${blue.json().id}/decisions`, OWN, { decision: "APPROVED", reason: "reshoot" })).statusCode).toBe(201);
    expect((await status()).reasons.map((r: { code: string }) => r.code)).toContain("CONTINUITY_CHANGED");
    expect((await call("POST", `/v1/shots/${x.shot}/takes`, OWN, { spec_id: spec.json().id })).json().code).toBe("SPEC_STALE");
    // Taking a fresh snapshot does not make the old specification current; compiling again does.
    expect((await call("POST", `/v1/scenes/${sc.scene_id}/continuity/snapshots`, OWN)).statusCode).toBe(201);
    expect((await status(0)).current).toBe(false);
    const again = await compile(x.shot, specBody(x.context, spec.json().revision, beat.id, [line.id]));
    expect(again.statusCode, JSON.stringify(again.json())).toBe(201);
    expect((await status(1)).current).toBe(true);
    expect((await call("POST", `/v1/shots/${x.shot}/takes`, OWN, { spec_id: again.json().id })).statusCode).toBe(201);
  });
});
