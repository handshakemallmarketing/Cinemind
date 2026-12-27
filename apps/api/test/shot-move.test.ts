import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { withTenant } from "../../../packages/db/src/withTenant";
import { buildServer } from "../src/server";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", SCOPED = "00000000-0000-0000-0000-0000000000a2", OB = "00000000-0000-0000-0000-0000000000b1";
const h = (who = OWN, t = A) => ({ authorization: `Bearer test:${t}:${who}` });
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES($1,$2,'owner'),($1,$3,'editor'),($4,$5,'owner')", [A, OWN, SCOPED, B, OB]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });
const post = (url: string, payload: object, who = OWN, t = A) => srv.inject({ method: "POST", url, payload, headers: h(who, t) });
const move = (shot: string, to: string, who = OWN, t = A) => post(`/v1/shots/${shot}/move`, { to_scene_id: to }, who, t);
const position = async (shot: string) => (await owner.query("SELECT scene_id, position FROM shots WHERE id=$1", [shot])).rows[0] as { scene_id: string; position: number };

// A film with two scenes, scene one holding three shots and scene two holding one.
async function film(who = OWN, t = A) {
  const id = (await post("/v1/projects", { brief: "b" }, who, t)).json().id as string;
  const s1 = (await post(`/v1/projects/${id}/scenes`, { position: 1 }, who, t)).json().id as string;
  const s2 = (await post(`/v1/projects/${id}/scenes`, { position: 2 }, who, t)).json().id as string;
  const shot = async (scene: string, d = 24) => (await post(`/v1/scenes/${scene}/shots`, { duration_frames: d }, who, t)).json().shot_id as string;
  const a = await shot(s1, 24), b = await shot(s1, 48), c = await shot(s1, 72), x = await shot(s2, 96);
  return { id, s1, s2, a, b, c, x, shot };
}

describe("moving a shot to another scene", () => {
  it("puts it at the end of the other scene, keeps its versions, and records the move", async () => {
    const f = await film();
    await post(`/v1/shots/${f.b}/versions`, { duration_frames: 50, instructions: "closer", base_version: 1 });
    const r = await move(f.b, f.s2);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toEqual({ shot_id: f.b, scene_id: f.s2, position: 2 });
    expect(await position(f.b)).toEqual({ scene_id: f.s2, position: 2 });
    const versions = await srv.inject({ method: "GET", url: `/v1/shots/${f.b}/versions`, headers: h() });
    expect(versions.json().map((v: { duration_frames: number }) => v.duration_frames)).toEqual([48, 50]);
    const log = (await owner.query("SELECT from_scene_id, to_scene_id, from_position, to_position, created_by FROM shot_moves WHERE shot_id=$1", [f.b])).rows;
    expect(log).toEqual([{ from_scene_id: f.s1, to_scene_id: f.s2, from_position: 2, to_position: 2, created_by: OWN }]);
  });

  it("leaves the others where they were, and a new shot never takes a position that is still in use", async () => {
    const f = await film();
    await move(f.a, f.s2);                       // scene one now has positions 2 and 3
    const added = (await post(`/v1/scenes/${f.s1}/shots`, { duration_frames: 24 })).json().shot_id as string;
    const rows = (await owner.query("SELECT position FROM shots WHERE scene_id=$1 ORDER BY position", [f.s1])).rows.map((r) => r.position);
    expect(rows).toEqual([2, 3, 4]);             // counting shots would have given 3 again, and the unique index would have refused it
    expect((await position(added)).position).toBe(4);
  });

  it("gives shots moved at the same moment different positions", async () => {
    const f = await film();
    const rs = await Promise.all([move(f.a, f.s2), move(f.b, f.s2), move(f.c, f.s2)]);
    expect(rs.map((r) => r.statusCode)).toEqual([200, 200, 200]);
    const pos = (await owner.query("SELECT position FROM shots WHERE scene_id=$1 ORDER BY position", [f.s2])).rows.map((r) => r.position);
    expect(pos).toEqual([1, 2, 3, 4]);
  });

  it("refuses a scene of another film, the scene it is already in, and a scene that does not exist", async () => {
    const f = await film(), g = await film();
    const other = await move(f.a, g.s1);
    expect(other.statusCode).toBe(422);
    expect(other.json().title).toMatch(/same film/);
    expect((await move(f.a, f.s1)).statusCode).toBe(409);
    expect((await move(f.a, "00000000-0000-0000-0000-00000000dead")).statusCode).toBe(404);
    expect((await move(f.a, "not-a-scene")).statusCode).toBe(422);
    expect(await position(f.a)).toEqual({ scene_id: f.s1, position: 1 });
  });

  it("refuses a shot that work has been built on, and says why in plain words", async () => {
    const f = await film();
    const script = (await post(`/v1/projects/${f.id}/scripts`, { content: "words", base_revision: 0 }));
    expect(script.statusCode).toBe(201);
    const sid = (await owner.query("SELECT id FROM scripts WHERE project_id=$1", [f.id])).rows[0].id as string;
    const v = async (lid: string) => (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1 AND version_no=1", [lid])).rows[0].id as string;
    const ctxr = await post(`/v1/shots/${f.a}/production-contexts`, { shot_version_id: await v(f.a), input_version_ids: [await v(sid)], base_revision: 0 });
    expect(ctxr.statusCode).toBe(201);
    const r = await move(f.a, f.s2);
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe("SHOT_HAS_WORK");
    expect(r.json().detail).toMatch(/Add a new shot in the other scene/);
    expect(await position(f.a)).toEqual({ scene_id: f.s1, position: 1 });
    expect((await owner.query("SELECT count(*)::int n FROM shot_moves WHERE shot_id=$1", [f.a])).rows[0].n).toBe(0);
    expect((await move(f.b, f.s2)).statusCode).toBe(200);   // a neighbour with no work still moves
  });

  it("answers 404 for another company's shot or scene, and for a person not assigned to the film", async () => {
    const f = await film(), g = await film(OB, B);
    expect((await move(f.a, g.s1)).statusCode).toBe(404);
    expect((await move(g.a, f.s1)).statusCode).toBe(404);
    const access = (scope: string, ids: string[] = []) => srv.inject({ method: "PUT", url: `/v1/members/${SCOPED}/project-access`, headers: h(), payload: { scope, project_ids: ids } });
    expect((await access("assigned", [])).statusCode).toBeLessThan(300);
    expect((await move(f.a, f.s2, SCOPED)).statusCode).toBe(404);
    expect((await access("assigned", [f.id])).statusCode).toBeLessThan(300);
    expect((await move(f.a, f.s2, SCOPED)).statusCode).toBe(200);
    // A scene in a film they are not assigned to answers like a scene that does not exist, so they cannot learn it is there.
    const hidden = await move(f.b, (await film()).s1, SCOPED), missing = await move(f.b, "00000000-0000-0000-0000-00000000dead", SCOPED);
    expect([hidden.statusCode, hidden.json().code, hidden.json().title]).toEqual([missing.statusCode, missing.json().code, missing.json().title]);
    expect(hidden.statusCode).toBe(404);
  });
});

describe("the database holds the same rules, whichever route asks", () => {
  const asApp = <T,>(fn: (c: pg.PoolClient) => Promise<T>) => withTenant(app, A, fn);
  it("refuses a move to another film, a move of a shot with work, and any change to what the shot is", async () => {
    const f = await film(), g = await film();
    await expect(asApp((c) => c.query("UPDATE shots SET scene_id=$2 WHERE id=$1", [f.a, g.s1]))).rejects.toThrow(/another film/);
    await expect(asApp((c) => c.query("UPDATE shots SET created_by=$2 WHERE id=$1", [f.a, SCOPED]))).rejects.toThrow(/permission denied/);
    await expect(owner.query("UPDATE shots SET created_by=$2 WHERE id=$1", [f.a, SCOPED])).rejects.toThrow(/only the place of a shot can change/);
    expect(await position(f.a)).toEqual({ scene_id: f.s1, position: 1 });
  });
  it("refuses, even when asked directly, to move a shot that has a production context", async () => {
    const f = await film();
    await post(`/v1/projects/${f.id}/scripts`, { content: "words", base_revision: 0 });
    const sid = (await owner.query("SELECT id FROM scripts WHERE project_id=$1", [f.id])).rows[0].id as string;
    const v = async (lid: string) => (await owner.query("SELECT id FROM artifact_versions WHERE logical_id=$1 AND version_no=1", [lid])).rows[0].id as string;
    expect((await post(`/v1/shots/${f.a}/production-contexts`, { shot_version_id: await v(f.a), input_version_ids: [await v(sid)], base_revision: 0 })).statusCode).toBe(201);
    await expect(asApp((c) => c.query("UPDATE shots SET scene_id=$2, position=9 WHERE id=$1", [f.a, f.s2]))).rejects.toThrow(/work built on it/);
    await asApp((c) => c.query("UPDATE shots SET position=9 WHERE id=$1", [f.a]));   // reordering inside its own scene is not a change of scene
    expect(await position(f.a)).toEqual({ scene_id: f.s1, position: 9 });
  });
  it("lets the app change only the place, not delete a shot", async () => {
    const f = await film();
    await expect(asApp((c) => c.query("DELETE FROM shots WHERE id=$1", [f.a]))).rejects.toThrow(/permission denied/);
    await asApp((c) => c.query("UPDATE shots SET position=99 WHERE id=$1", [f.a]));
    expect((await position(f.a)).position).toBe(99);
  });
  it("keeps the log of moves from being changed or deleted by the app", async () => {
    const f = await film(); await move(f.a, f.s2);
    await expect(asApp((c) => c.query("UPDATE shot_moves SET to_position=1"))).rejects.toThrow(/permission denied/);
    await expect(asApp((c) => c.query("DELETE FROM shot_moves"))).rejects.toThrow(/permission denied/);
    expect((await asApp((c) => c.query("SELECT count(*)::int n FROM shot_moves"))).rows[0].n).toBeGreaterThan(0);
  });
});
