import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";

// Film Memory 2.0: relationships, costumes, camera direction and previous-shot references live in the same approved memory, and one read
// keeps what is true apart from what is only suggested, unverified, rejected or replaced. Synthetic fictional characters only.
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string, P: string, P2: string, ines: string, tomas: string, S1: string, S2: string, SH1: string, SH2: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", ASSIGNED = "00000000-0000-0000-0000-0000000000a2", OB = "00000000-0000-0000-0000-0000000000b1";
const call = (m: "GET" | "POST" | "PUT", url: string, who = OWN, payload?: object, t = A) => srv.inject({ method: m, url, headers: { authorization: `Bearer test:${t}:${who}` }, payload });
const add = async (subject_kind: string, subject_ref: string, attribute: string, value: string, story_time: number, o: { origin?: string; approve?: boolean | "reject"; extra?: object } = {}) => {
  const r = await call("POST", `/v1/projects/${P}/continuity/facts`, OWN, { subject_kind, subject_ref, attribute, value, story_time, origin: o.origin ?? "human_authored", ...(o.extra ?? {}) });
  expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
  if (o.approve !== false) expect((await call("POST", `/v1/continuity/facts/${r.json().id}/decisions`, OWN, { decision: o.approve === "reject" ? "REJECTED" : "APPROVED", reason: "continuity bible" })).statusCode).toBe(201);
  return r.json().id as string;
};
const memory = async (q = "", who = OWN, t = A, p = P) => call("GET", `/v1/projects/${p}/continuity/memory${q}`, who, undefined, t);

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES ($1,$2,'owner','all'),($1,$3,'editor','assigned'),($4,$5,'owner','all')", [A, OWN, ASSIGNED, B, OB]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
  P = (await call("POST", "/v1/projects", OWN, { brief: "fm2" })).json().id; P2 = (await call("POST", "/v1/projects", OWN, { brief: "other" })).json().id;
  const actor = (await call("POST", "/v1/actors", OWN, { identity_type: "synthetic", name: "S" })).json().id;
  ines = (await call("POST", `/v1/projects/${P}/characters`, OWN, { actor_id: actor, role_name: "Ines" })).json().id;
  tomas = (await call("POST", `/v1/projects/${P}/characters`, OWN, { actor_id: actor, role_name: "Tomas" })).json().id;
  S1 = (await call("POST", `/v1/projects/${P}/scenes`, OWN, { position: 1 })).json().id; S2 = (await call("POST", `/v1/projects/${P}/scenes`, OWN, { position: 2 })).json().id;
  await call("PUT", `/v1/scenes/${S1}/timing`, OWN, { story_time: 10, edit_position: 1 }); await call("PUT", `/v1/scenes/${S2}/timing`, OWN, { story_time: 50, edit_position: 2 });
  SH1 = (await call("POST", `/v1/scenes/${S1}/shots`, OWN, { duration_frames: 48 })).json().shot_id; SH2 = (await call("POST", `/v1/scenes/${S1}/shots`, OWN, { duration_frames: 48 })).json().shot_id;
}, 60000);
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

describe("Film Memory 2.0", () => {
  it("tracks relationships, costume, camera direction and the previous shot as approved facts, resolved by story time", async () => {
    await add("character", ines, "relationship", `apprentice of ${tomas}`, 10);
    await add("character", ines, "relationship", `partner of ${tomas}`, 50);
    await add("character", ines, "costume", "grey harbour coat", 10);
    await add("project", "film", "camera_direction", "handheld, shallow focus", 10);
    await add("shot", SH2, "previous_shot", SH1, 10);
    const early = (await memory("?story_time=20")).json(), late = (await memory("?story_time=60")).json();
    const val = (m: { authoritative: { subject_ref: string; attribute: string; value: string }[] }, ref: string, attr: string) => m.authoritative.find((x) => x.subject_ref === ref && x.attribute === attr)?.value;
    expect(val(early, ines, "relationship")).toBe(`apprentice of ${tomas}`); expect(val(late, ines, "relationship")).toBe(`partner of ${tomas}`);
    expect(val(late, ines, "costume")).toBe("grey harbour coat"); expect(val(late, "film", "camera_direction")).toBe("handheld, shallow focus"); expect(val(late, SH2, "previous_shot")).toBe(SH1);
  });
  it("refuses a shot or character that is not in this project, and an unknown kind of fact", async () => {
    const bad = (body: object) => call("POST", `/v1/projects/${P}/continuity/facts`, OWN, { story_time: 1, origin: "human_authored", ...body });
    expect((await bad({ subject_kind: "shot", subject_ref: "00000000-0000-0000-0000-00000000dead", attribute: "previous_shot", value: "x" })).statusCode).toBe(404);
    const otherShot = (await call("POST", `/v1/scenes/${(await call("POST", `/v1/projects/${P2}/scenes`, OWN, { position: 1 })).json().id}/shots`, OWN, { duration_frames: 24 })).json().shot_id;
    expect((await bad({ subject_kind: "shot", subject_ref: otherShot, attribute: "previous_shot", value: SH1 })).statusCode).toBe(404); // a shot of another project
    expect((await bad({ subject_kind: "character", subject_ref: ines, attribute: "mood_ring", value: "x" })).statusCode).toBe(422);
  });
  it("keeps authoritative facts apart from AI suggestions, unverified claims, rejected facts and superseded history", async () => {
    await add("character", tomas, "costume", "blue oilskin", 10);
    const sugg = await add("character", tomas, "costume", "red scarf", 20, { origin: "ai_proposed", approve: false });
    const claim = await add("character", tomas, "relationship", "rival of Ines", 20, { approve: false });
    const rej = await add("character", tomas, "costume", "yellow raincoat", 30, { approve: "reject" });
    const old = await add("character", ines, "wardrobe_condition", "dry coat", 10);
    const repl = await add("character", ines, "wardrobe_condition", "wet coat", 10, { extra: { supersedes_fact_id: old } });
    void repl;
    const m = (await memory("?story_time=60")).json();
    const ids = (g: { id: string }[]) => g.map((x) => x.id);
    expect(m.authoritative.map((x: { value: string }) => x.value)).not.toContain("red scarf");   // a suggestion never becomes history on its own
    expect(m.authoritative.map((x: { value: string }) => x.value)).not.toContain("yellow raincoat");
    expect(ids(m.ai_suggestions)).toContain(sugg); expect(ids(m.unverified)).toContain(claim); expect(ids(m.rejected)).toContain(rej); expect(ids(m.superseded)).toContain(old);
    expect(m.authoritative.find((x: { subject_ref: string; attribute: string }) => x.subject_ref === ines && x.attribute === "wardrobe_condition").value).toBe("wet coat");
    // structured retrieval narrows by subject and attribute
    const only = (await memory(`?story_time=60&subject_ref=${tomas}&attribute=costume`)).json();
    expect(only.authoritative.map((x: { value: string }) => x.value)).toEqual(["blue oilskin"]); expect(only.rejected).toHaveLength(1); expect(only.ai_suggestions).toHaveLength(1);
  });
  it("a model cannot silently overwrite approved history: an AI-proposed contradiction stays a suggestion and shows up as a contradiction for the scene", async () => {
    const r = await call("POST", `/v1/scenes/${S2}/continuity/requests`, OWN, { subject_kind: "character", subject_ref: ines, attribute: "costume", value: "scarlet ballgown", origin: "ai_proposed" });
    expect(r.statusCode).toBe(201); expect(r.json().conflicts[0]).toMatchObject({ requested: "scarlet ballgown", approved: "grey harbour coat" });
    const m = (await memory("?story_time=60")).json();
    expect(m.contradictions.map((c: { requested: string; scene_id: string }) => [c.requested, c.scene_id])).toContainEqual(["scarlet ballgown", S2]);
    expect(m.authoritative.find((x: { subject_ref: string; attribute: string }) => x.subject_ref === ines && x.attribute === "costume").value).toBe("grey harbour coat");
  });
  it("is a versioned, frozen snapshot: a later change does not alter the snapshot taken before it", async () => {
    const s1 = await call("POST", `/v1/scenes/${S1}/continuity/snapshots`); expect(s1.statusCode).toBe(201);
    const before = (await call("GET", `/v1/continuity/snapshots/${s1.json().id}`)).json();
    await add("character", ines, "costume", "storm cape", 10, { extra: { supersedes_fact_id: undefined } }).catch(() => undefined);
    const again = (await call("GET", `/v1/continuity/snapshots/${s1.json().id}`)).json();
    expect(again.hash).toBe(before.hash); expect(again.state).toEqual(before.state);
  });
  it("is closed to unassigned members, other projects and other companies", async () => {
    expect((await memory("", ASSIGNED)).statusCode).toBe(404);
    expect((await memory("", OB, B)).statusCode).toBe(404);
    expect((await memory("?story_time=abc")).statusCode).toBe(422);
    expect((await memory("?attribute=nope")).statusCode).toBe(422);
    expect((await memory("", OWN, A, "00000000-0000-0000-0000-00000000dead")).statusCode).toBe(404);
  });
});
