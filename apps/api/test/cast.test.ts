import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>;
let A: string, B: string;
const PA = "00000000-0000-0000-0000-0000000000a1", PE = "00000000-0000-0000-0000-0000000000e1", PB = "00000000-0000-0000-0000-0000000000b1", PD = "00000000-0000-0000-0000-0000000000d1";
const ha = () => ({ authorization: `Bearer test:${A}:${PA}` });
const he = () => ({ authorization: `Bearer test:${A}:${PE}` });
const hb = () => ({ authorization: `Bearer test:${B}:${PB}` });
const hd = () => ({ authorization: `Bearer test:${A}:${PD}` });

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner'),($1,$3,'editor'),($4,$5,'owner'),($1,$6,'director')", [A, PA, PE, B, PB, PD]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

const actor = (payload: object, h = ha()) => srv.inject({ method: "POST", url: "/v1/actors", headers: h, payload });
const project = async (h = ha()) => (await srv.inject({ method: "POST", url: "/v1/projects", headers: h, payload: { brief: "p" } })).json().id as string;

describe("actors and characters", () => {
  it("a licensed actor needs a rights record at creation", async () => {
    expect((await actor({ identity_type: "licensed", name: "L" })).statusCode).toBe(422);
    const r = await actor({ identity_type: "licensed", name: "L", rights: { source: "agency contract", purposes: ["internal_review", "live_generation"] } });
    expect(r.statusCode).toBe(201);
    expect((await owner.query("SELECT count(*)::int n FROM rights_records WHERE actor_id=$1", [r.json().id])).rows[0].n).toBe(1);
  });
  it("a synthetic actor is created without one", async () => {
    const r = await actor({ identity_type: "synthetic", name: "S" });
    expect(r.statusCode).toBe(201);
    expect((await owner.query("SELECT count(*)::int n FROM rights_records WHERE actor_id=$1", [r.json().id])).rows[0].n).toBe(0);
  });
  it("an agent type is refused by the API and by the table", async () => {
    expect((await actor({ identity_type: "agent", name: "Maya" })).statusCode).toBe(422);
    await expect(owner.query("INSERT INTO actors(tenant_id, identity_type, name) VALUES ($1,'agent','Maya')", [A])).rejects.toThrow();
  });
  it("an editor can create an actor and a character", async () => {
    const a = (await actor({ identity_type: "synthetic", name: "E" }, he())).json().id;
    const p = await project(he());
    const c = await srv.inject({ method: "POST", url: `/v1/projects/${p}/characters`, headers: he(), payload: { actor_id: a, role_name: "Keeper" } });
    expect(c.statusCode).toBe(201);
  });
  it("an editor cannot bypass rights-grant authorization through actor creation", async () => {
    const before = (await owner.query("SELECT count(*)::int n FROM rights_records WHERE tenant_id=$1", [A])).rows[0].n;
    for (const identity_type of ["licensed", "synthetic"]) {
      const denied = await actor({ identity_type, name: "Unauthorized rights grant", rights: { source: "claimed licence", purposes: ["internal_review", "live_generation"] } }, he());
      expect(denied.statusCode).toBe(403);
    }
    expect((await owner.query("SELECT count(*)::int n FROM actors WHERE tenant_id=$1 AND name='Unauthorized rights grant'", [A])).rows[0].n).toBe(0);
    expect((await owner.query("SELECT count(*)::int n FROM rights_records WHERE tenant_id=$1", [A])).rows[0].n).toBe(before);
  });
  it("a director retains the same rights-grant authority during actor creation", async () => {
    const granted = await actor({ identity_type: "licensed", name: "Director licensed actor", rights: { source: "agency contract", purposes: ["internal_review", "live_generation"] } }, hd());
    expect(granted.statusCode).toBe(201);
    expect((await owner.query("SELECT count(*)::int n FROM rights_records WHERE actor_id=$1 AND created_by=$2", [granted.json().id, PD])).rows[0].n).toBe(1);
  });
  it("a character must use an actor and project in the same tenant", async () => {
    const aB = (await actor({ identity_type: "synthetic", name: "B actor" }, hb())).json().id;
    const p = await project();
    expect((await srv.inject({ method: "POST", url: `/v1/projects/${p}/characters`, headers: ha(), payload: { actor_id: aB, role_name: "x" } })).statusCode).toBe(404);
    const aA = (await actor({ identity_type: "synthetic", name: "A actor" })).json().id;
    expect((await srv.inject({ method: "POST", url: `/v1/projects/${p}/characters`, headers: hb(), payload: { actor_id: aA, role_name: "x" } })).statusCode).toBe(404);
  });
  it("a character needs a role name", async () => {
    const a = (await actor({ identity_type: "synthetic", name: "R" })).json().id;
    const p = await project();
    expect((await srv.inject({ method: "POST", url: `/v1/projects/${p}/characters`, headers: ha(), payload: { actor_id: a } })).statusCode).toBe(422);
  });
});

describe("the cast of a film", () => {
  const list = (id: string, h = ha()) => srv.inject({ method: "GET", url: `/v1/projects/${id}/characters`, headers: h });
  it("lists this film's characters with the actor, and only this film's", async () => {
    const p1 = await project(), p2 = await project();
    const a1 = (await actor({ identity_type: "synthetic", name: "Mara" })).json().id, a2 = (await actor({ identity_type: "synthetic", name: "Other Actor" })).json().id;
    const mk = (p: string, a: string, role: string) => srv.inject({ method: "POST", url: `/v1/projects/${p}/characters`, headers: ha(), payload: { actor_id: a, role_name: role } });
    const keeper = (await mk(p1, a1, "Keeper")).json().id, baker = (await mk(p1, a1, "Baker")).json().id;
    await mk(p2, a2, "Somebody Else");
    const r = await list(p1);
    expect(r.statusCode).toBe(200);
    expect(r.json().characters).toEqual([
      { id: baker, role_name: "Baker", actor_name: "Mara", identity_type: "synthetic" },
      { id: keeper, role_name: "Keeper", actor_name: "Mara", identity_type: "synthetic" }]);
    expect((await list(p2)).json().characters.map((c: { role_name: string }) => c.role_name)).toEqual(["Somebody Else"]);
  });
  it("is empty for a film with no cast, and closed to another company and to a bad id", async () => {
    const p = await project();
    expect((await list(p)).json()).toEqual({ characters: [] });
    expect((await list(p, hb())).statusCode).toBe(404);
    expect((await list("not-an-id")).statusCode).toBe(404);
  });
});
