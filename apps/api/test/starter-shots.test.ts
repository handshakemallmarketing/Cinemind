import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";

// Starter shots: one shot for each beat of a scene that has none yet. Nothing is generated and nothing is spent.
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", ED = "00000000-0000-0000-0000-0000000000a2", OB = "00000000-0000-0000-0000-0000000000b1";
const call = (m: "GET" | "POST", url: string, who = OWN, payload?: object, t = A) => srv.inject({ method: m, url, headers: { authorization: `Bearer test:${t}:${who}` }, payload });
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES($1,$2,'owner','all'),($1,$3,'editor','assigned'),($4,$5,'owner','all')", [A, OWN, ED, B, OB]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

async function film(scenes: object[]) {
  const id = (await call("POST", "/v1/projects", OWN, { brief: "starter" })).json().id as string;
  if (scenes.length) expect((await call("POST", `/v1/projects/${id}/screenplay/revisions`, OWN, { base_revision: 0, scenes })).statusCode).toBe(201);
  return id;
}
const board = async (id: string) => (await call("GET", `/v1/projects/${id}/shots`)).json().shots as { shot_id: string; scene_id: string; duration_frames: number }[];
const starter = (id: string, who = OWN, t = A) => call("POST", `/v1/projects/${id}/shots/starter`, who, {}, t);
const two = [
  { heading: "INT. KITCHEN - DAY", beats: [{ purpose: "Ama cooks", action: "Ama stirs a pot." }, { purpose: "Kofi arrives", action: "Kofi waits at the door." }] },
  { heading: "EXT. YARD - NIGHT", beats: [{ purpose: "A quiet moment" }] },
];

describe("starter shots", () => {
  it("adds one five-second shot for each beat, in order, with the beat's words as the instructions", async () => {
    const id = await film(two);
    const r = await starter(id);
    expect(r.statusCode).toBe(201);
    expect(r.json()).toEqual({ added: 3, scenes_skipped: 0 });
    const shots = await board(id);
    expect(shots).toHaveLength(3);
    expect(shots.every((s) => s.duration_frames === 120)).toBe(true);
    const text = (await owner.query("SELECT sv.instructions FROM shot_versions sv JOIN shots sh ON sh.tenant_id=sv.tenant_id AND sh.id=sv.shot_id JOIN scenes sc ON sc.tenant_id=sh.tenant_id AND sc.id=sh.scene_id WHERE sc.project_id=$1 ORDER BY sc.position, sh.position", [id])).rows.map((x) => x.instructions);
    expect(text).toEqual(["Ama stirs a pot.", "Kofi waits at the door.", "A quiet moment"]);
  });

  it("never adds to a scene that already has shots, so pressing it twice adds nothing", async () => {
    const id = await film(two);
    expect((await starter(id)).json().added).toBe(3);
    const again = await starter(id);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ added: 0, scenes_skipped: 2 });
    expect(await board(id)).toHaveLength(3);
  });

  it("fills only the scenes that have none", async () => {
    const id = await film(two);
    const first = (await call("GET", `/v1/projects/${id}/screenplay`)).json().scenes[0].scene_id as string;
    expect((await call("POST", `/v1/scenes/${first}/shots`, OWN, { duration_frames: 48 })).statusCode).toBe(201);
    expect((await starter(id)).json()).toEqual({ added: 1, scenes_skipped: 1 });
  });

  it("gives a scene with no beats one shot, from its heading", async () => {
    const id = await film([{ heading: "INT. HALL - DAY" }]);
    expect((await starter(id)).json().added).toBe(1);
    const t = (await owner.query("SELECT sv.instructions FROM shot_versions sv JOIN shots sh ON sh.tenant_id=sv.tenant_id AND sh.id=sv.shot_id JOIN scenes sc ON sc.tenant_id=sh.tenant_id AND sc.id=sh.scene_id WHERE sc.project_id=$1", [id])).rows[0].instructions;
    expect(t).toBe("INT. HALL - DAY");
  });

  it("says plainly when there is no screenplay", async () => {
    const id = await film([]);
    const r = await starter(id);
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe("NO_SCREENPLAY");
  });

  it("hides the film from an editor who is not on it, and from another company's person, without adding anything", async () => {
    const id = await film(two);
    expect((await starter(id, ED)).statusCode).toBe(404);
    expect((await starter(id, OB, B)).statusCode).toBe(404);
    expect(await board(id)).toHaveLength(0);
  });

  it("spends nothing and starts no job", async () => {
    const id = await film(two);
    await starter(id);
    expect(Number((await owner.query("SELECT count(*) n FROM spend_entries")).rows[0].n)).toBe(0);
    expect(Number((await owner.query("SELECT count(*) n FROM gen_jobs")).rows[0].n)).toBe(0);
  });
});
