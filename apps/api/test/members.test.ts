import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { FsStorage } from "../src/storage";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { FakeProvider, ISSUER } from "./helpers-oidc";

// The list of people in a company and taking one out. People sign in through the stand-in provider, as in the sign-in tests.
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, idp: FakeProvider, A: string, B: string;
const ORIGIN = "https://studio.test.invalid", CSRF = { "x-cinemind-request": "1", origin: ORIGIN };
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('Company A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('Company B') RETURNING id")).rows[0].id;
  idp = new FakeProvider();
  srv = await buildServer({ pool: app, storage: new FsStorage(mkdtempSync(join(tmpdir(), "cm-members-"))), oidc: idp.oidc(), appOrigin: ORIGIN });
});
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

const hit = (cookie: string, method: "GET" | "POST", url: string, payload?: object) =>
  srv.inject({ method, url, headers: { cookie, ...(method === "GET" ? {} : CSRF) }, payload });
const principalOf = async (sub: string) => (await owner.query("SELECT principal_id FROM person_identities WHERE issuer=$1 AND subject=$2", [ISSUER, sub])).rows[0]?.principal_id as string;
async function person(sub: string, tenant: string, role: "owner" | "director" | "editor", scope: "all" | "assigned" = role === "editor" ? "assigned" : "all", amr?: string[]) {
  await idp.signIn(srv, { sub, email: `${sub}@example.test`, amr });
  const p = await principalOf(sub);
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING", [tenant, p, role, scope]);
  return { p, cookie: (await idp.signIn(srv, { sub, email: `${sub}@example.test`, amr })).cookie };
}
const statusOf = async (p: string, t = A) => (await owner.query("SELECT status FROM members WHERE tenant_id=$1 AND principal_id=$2", [t, p])).rows[0]?.status as string | undefined;

describe("the people in a company", () => {
  it("lists them with their email, role and access, marks the person asking, and shows nobody from another company", async () => {
    const boss = await person("m-boss", A, "owner"), ed = await person("m-ed", A, "editor"), other = await person("m-other-co", B, "owner");
    await owner.query("INSERT INTO members(tenant_id,principal_id,role,is_service,project_scope) VALUES($1,gen_random_uuid(),'editor',true,'assigned')", [A]);
    const r = await hit(boss.cookie, "GET", "/v1/members");
    expect(r.statusCode).toBe(200);
    const list = r.json().members as { principal_id: string; email: string; role: string; project_scope: string; status: string; is_you: boolean }[];
    expect(list.find((m) => m.principal_id === boss.p)).toMatchObject({ email: "m-boss@example.test", role: "owner", project_scope: "all", status: "active", is_you: true });
    expect(list.find((m) => m.principal_id === ed.p)).toMatchObject({ email: "m-ed@example.test", role: "editor", project_scope: "assigned", is_you: false });
    expect(list.some((m) => m.principal_id === other.p)).toBe(false);
    expect(JSON.stringify(list)).not.toContain("m-other-co@example.test");
    expect(list.every((m) => m.email !== undefined)).toBe(true);
    // Machines are not people and have their own screen.
    expect(list.length).toBe((await owner.query("SELECT count(*)::int AS n FROM members WHERE tenant_id=$1 AND NOT is_service", [A])).rows[0].n);
  });
  it("is for owners only", async () => {
    const dir = await person("m-dir", A, "director"), ed = await person("m-ed2", A, "editor");
    for (const c of [dir.cookie, ed.cookie]) expect((await hit(c, "GET", "/v1/members")).statusCode).toBe(403);
    expect((await srv.inject({ method: "GET", url: "/v1/members" })).statusCode).toBe(401);
  });
});

describe("taking a person out", () => {
  it("cuts them off at their next request, ends their film access, and keeps what they made", async () => {
    const boss = await person("r-boss", A, "owner"), ed = await person("r-ed", A, "editor");
    const film = (await hit(boss.cookie, "POST", "/v1/projects", { brief: "made by the owner" })).json().id as string;
    await owner.query("INSERT INTO project_assignments(tenant_id,project_id,principal_id,created_by) VALUES($1,$2,$3,$4)", [A, film, ed.p, boss.p]);
    expect((await hit(ed.cookie, "GET", `/v1/projects/${film}`)).statusCode).toBe(200);
    const r = await hit(boss.cookie, "POST", `/v1/members/${ed.p}/remove`);
    expect(r.statusCode).toBe(200); expect(r.json()).toEqual({ principal_id: ed.p, status: "removed" });
    expect(await statusOf(ed.p)).toBe("removed");
    expect((await hit(ed.cookie, "GET", `/v1/projects/${film}`)).statusCode).toBe(401);
    expect((await owner.query("SELECT 1 FROM project_assignments WHERE principal_id=$1 AND revoked_at IS NULL", [ed.p])).rowCount).toBe(0);
    expect((await owner.query("SELECT 1 FROM projects WHERE id=$1", [film])).rowCount).toBe(1);
    expect((await hit(ed.cookie, "GET", "/v1/me")).json().companies).toEqual([]);
    // Removing them again is not possible: they are no longer a member.
    expect((await hit(boss.cookie, "POST", `/v1/members/${ed.p}/remove`)).statusCode).toBe(404);
  });
  it("is for owners only", async () => {
    const boss = await person("o-boss", A, "owner"), dir = await person("o-dir", A, "director"), ed = await person("o-ed", A, "editor");
    expect((await hit(dir.cookie, "POST", `/v1/members/${ed.p}/remove`)).statusCode).toBe(403);
    expect((await hit(ed.cookie, "POST", `/v1/members/${dir.p}/remove`)).statusCode).toBe(403);
    expect(await statusOf(ed.p)).toBe("active");
    expect(boss.p).toBeTruthy();
  });
  it("will not remove yourself, someone in another company, a machine, or a made-up person", async () => {
    const boss = await person("s-boss", A, "owner"), stranger = await person("s-b", B, "owner");
    const machine = (await owner.query("INSERT INTO members(tenant_id,principal_id,role,is_service,project_scope) VALUES($1,gen_random_uuid(),'editor',true,'assigned') RETURNING principal_id", [A])).rows[0].principal_id;
    const me = await hit(boss.cookie, "POST", `/v1/members/${boss.p}/remove`);
    expect(me.statusCode).toBe(409); expect(me.json().title).toBe("You cannot remove yourself");
    for (const id of [stranger.p, machine, "00000000-0000-0000-0000-000000000999", "not-an-id"]) expect((await hit(boss.cookie, "POST", `/v1/members/${id}/remove`)).statusCode, id).toBe(404);
    expect(await statusOf(stranger.p, B)).toBe("active"); expect(await statusOf(machine)).toBe("active"); expect(await statusOf(boss.p)).toBe("active");
  });
  it("never leaves a company with no owner, even when two owners remove each other at the same moment", async () => {
    const t = (await owner.query("INSERT INTO tenants(name) VALUES('Two owners') RETURNING id")).rows[0].id as string;
    const x = await person("race-x", t, "owner"), y = await person("race-y", t, "owner");
    const [a, b] = await Promise.all([hit(x.cookie, "POST", `/v1/members/${y.p}/remove`), hit(y.cookie, "POST", `/v1/members/${x.p}/remove`)]);
    // One removal wins. The other finds its own owner already gone, so it is refused (the person is no longer a member, or no longer an owner).
    expect([a.statusCode, b.statusCode].filter((c) => c === 200).length).toBe(1);
    expect([a.statusCode, b.statusCode].filter((c) => c !== 200).every((c) => c === 401 || c === 403 || c === 404 || c === 409)).toBe(true);
    expect((await owner.query("SELECT count(*)::int AS n FROM members WHERE tenant_id=$1 AND role='owner' AND status='active'", [t])).rows[0].n).toBe(1);
  });
  it("refuses to remove the last owner when someone other than an owner could ask", async () => {
    // A director cannot remove anyone; the rule still holds in the data, so show it directly.
    const t = (await owner.query("INSERT INTO tenants(name) VALUES('One owner') RETURNING id")).rows[0].id as string;
    const only = await person("lone-owner", t, "owner");
    const second = await person("lone-second", t, "owner");
    expect((await hit(only.cookie, "POST", `/v1/members/${second.p}/remove`)).statusCode).toBe(200);
    expect((await hit(only.cookie, "POST", `/v1/members/${only.p}/remove`)).statusCode).toBe(409);
    expect(await statusOf(only.p, t)).toBe("active");
  });
  it("lets a removed person be invited again, coming back as the new invitation says and with none of the old film access", async () => {
    const boss = await person("i-boss", A, "owner"), ed = await person("i-ed", A, "editor");
    const f1 = (await hit(boss.cookie, "POST", "/v1/projects", { brief: "film one" })).json().id as string, f2 = (await hit(boss.cookie, "POST", "/v1/projects", { brief: "film two" })).json().id as string;
    await owner.query("INSERT INTO project_assignments(tenant_id,project_id,principal_id,created_by) VALUES($1,$2,$3,$4)", [A, f1, ed.p, boss.p]);
    await hit(boss.cookie, "POST", `/v1/members/${ed.p}/remove`);
    const inv = (await hit(boss.cookie, "POST", "/v1/invitations", { email: "i-ed@example.test", role: "director", project_scope: "all" })).json();
    const back = await idp.signIn(srv, { sub: "i-ed", email: "i-ed@example.test" });
    expect((await hit(back.cookie, "POST", "/v1/invitations/accept", { token: inv.token })).statusCode).toBe(201);
    expect((await owner.query("SELECT role, project_scope, status FROM members WHERE tenant_id=$1 AND principal_id=$2", [A, ed.p])).rows).toEqual([{ role: "director", project_scope: "all", status: "active" }]);
    expect((await owner.query("SELECT 1 FROM project_assignments WHERE principal_id=$1 AND revoked_at IS NULL", [ed.p])).rowCount).toBe(0);
    const again = await idp.signIn(srv, { sub: "i-ed", email: "i-ed@example.test" });
    expect((await hit(again.cookie, "GET", `/v1/projects/${f2}`)).statusCode).toBe(200);
    // And someone who is still a member cannot use a second invitation.
    const inv2 = (await hit(boss.cookie, "POST", "/v1/invitations", { email: "i-ed@example.test", role: "editor" })).json();
    expect((await hit(again.cookie, "POST", "/v1/invitations/accept", { token: inv2.token })).statusCode).toBe(409);
  });
});

const roleOf = async (p: string, t = A) => (await owner.query("SELECT role, project_scope FROM members WHERE tenant_id=$1 AND principal_id=$2", [t, p])).rows[0] as { role: string; project_scope: string } | undefined;
const setRole = (cookie: string, p: string, role: unknown) => hit(cookie, "POST", `/v1/members/${p}/role`, { role });

describe("changing a person's role", () => {
  it("promotes and demotes, and the person's next request already sees it", async () => {
    const boss = await person("c-boss", A, "owner"), ed = await person("c-ed", A, "editor");
    const mine = (c: string) => hit(c, "GET", "/v1/me").then((r) => r.json().companies.find((x: { tenant_id: string }) => x.tenant_id === A)?.role);
    expect(await mine(ed.cookie)).toBe("editor");
    const up = await setRole(boss.cookie, ed.p, "director");
    expect(up.statusCode).toBe(200); expect(up.json()).toEqual({ principal_id: ed.p, role: "director", changed: true });
    expect(await mine(ed.cookie)).toBe("director");
    const down = await setRole(boss.cookie, ed.p, "editor");
    expect(down.statusCode).toBe(200); expect(await mine(ed.cookie)).toBe("editor");
    expect(await roleOf(ed.p)).toEqual({ role: "editor", project_scope: "assigned" });
  });
  it("keeps film access when becoming a director, and gives every film and ends the list when becoming an owner", async () => {
    const boss = await person("k-boss", A, "owner"), ed = await person("k-ed", A, "editor");
    const f1 = (await hit(boss.cookie, "POST", "/v1/projects", { brief: "k film one" })).json().id as string, f2 = (await hit(boss.cookie, "POST", "/v1/projects", { brief: "k film two" })).json().id as string;
    await owner.query("INSERT INTO project_assignments(tenant_id,project_id,principal_id,created_by) VALUES($1,$2,$3,$4)", [A, f1, ed.p, boss.p]);
    await setRole(boss.cookie, ed.p, "director");
    expect(await roleOf(ed.p)).toEqual({ role: "director", project_scope: "assigned" });
    expect((await hit(ed.cookie, "GET", `/v1/projects/${f1}`)).statusCode).toBe(200); expect((await hit(ed.cookie, "GET", `/v1/projects/${f2}`)).statusCode).toBe(404);
    expect((await setRole(boss.cookie, ed.p, "owner")).statusCode).toBe(200);
    expect(await roleOf(ed.p)).toEqual({ role: "owner", project_scope: "all" });
    expect((await owner.query("SELECT 1 FROM project_assignments WHERE principal_id=$1 AND revoked_at IS NULL", [ed.p])).rowCount).toBe(0);
    expect((await hit(ed.cookie, "GET", `/v1/projects/${f2}`)).statusCode).toBe(200); expect((await hit(ed.cookie, "GET", "/v1/members")).statusCode).toBe(200);
  });
  it("takes owner powers away from a demoted owner at their next request, without touching their film access", async () => {
    const boss = await person("d-boss", A, "owner"), other = await person("d-other", A, "owner");
    expect((await hit(other.cookie, "GET", "/v1/members")).statusCode).toBe(200);
    expect((await setRole(boss.cookie, other.p, "director")).statusCode).toBe(200);
    expect((await hit(other.cookie, "GET", "/v1/members")).statusCode).toBe(403);
    expect(await roleOf(other.p)).toEqual({ role: "director", project_scope: "all" });
  });
  it("asks someone promoted to director or owner for a second step if they signed in without one", async () => {
    const boss = await person("m2-boss", A, "owner"), ed = await person("m2-ed", A, "editor", "assigned", ["pwd"]);
    expect((await hit(ed.cookie, "GET", "/v1/projects")).statusCode).toBe(200);
    await setRole(boss.cookie, ed.p, "director");
    const r = await hit(ed.cookie, "GET", "/v1/projects");
    expect(r.statusCode).toBe(403); expect(r.json().code).toBe("SECOND_FACTOR_REQUIRED");
  });
  it("is for owners only", async () => {
    const boss = await person("p-boss", A, "owner"), dir = await person("p-dir", A, "director"), ed = await person("p-ed", A, "editor");
    for (const c of [dir.cookie, ed.cookie]) expect((await setRole(c, ed.p, "director")).statusCode).toBe(403);
    expect((await srv.inject({ method: "POST", url: `/v1/members/${ed.p}/role`, headers: CSRF, payload: { role: "owner" } })).statusCode).toBe(401);
    expect((await roleOf(ed.p))?.role).toBe("editor"); expect(boss.p).toBeTruthy();
  });
  it("will not change your own role, a machine's, another company's person's, a made-up person's, or to a role that does not exist", async () => {
    const boss = await person("q-boss", A, "owner"), other = await person("q-ed", A, "editor"), stranger = await person("q-b", B, "owner");
    const machine = (await owner.query("INSERT INTO members(tenant_id,principal_id,role,is_service,project_scope) VALUES($1,gen_random_uuid(),'editor',true,'assigned') RETURNING principal_id", [A])).rows[0].principal_id as string;
    const me = await setRole(boss.cookie, boss.p, "director");
    expect(me.statusCode).toBe(409); expect(me.json().title).toBe("You cannot change your own role");
    for (const id of [stranger.p, machine, "00000000-0000-0000-0000-000000000999", "not-an-id"]) expect((await setRole(boss.cookie, id, "director")).statusCode, id).toBe(404);
    for (const bad of ["admin", "", null, undefined, 7, ["owner"]]) expect((await setRole(boss.cookie, other.p, bad)).statusCode, String(bad)).toBe(422);
    expect((await roleOf(boss.p))?.role).toBe("owner"); expect((await roleOf(stranger.p, B))?.role).toBe("owner"); expect((await roleOf(machine))?.role).toBe("editor"); expect((await roleOf(other.p))?.role).toBe("editor");
  });
  it("does nothing, and says so, when the person already has that role", async () => {
    const boss = await person("n-boss", A, "owner"), ed = await person("n-ed", A, "editor");
    const r = await setRole(boss.cookie, ed.p, "editor");
    expect(r.statusCode).toBe(200); expect(r.json().changed).toBe(false);
  });
  it("will not change a person who has been removed", async () => {
    const boss = await person("g-boss", A, "owner"), ed = await person("g-ed", A, "editor");
    await hit(boss.cookie, "POST", `/v1/members/${ed.p}/remove`);
    expect((await setRole(boss.cookie, ed.p, "owner")).statusCode).toBe(404);
    expect(await statusOf(ed.p)).toBe("removed"); expect((await roleOf(ed.p))?.role).toBe("editor");
  });
  it("never leaves a company with no owner when two owners demote each other at the same moment", async () => {
    const t = (await owner.query("INSERT INTO tenants(name) VALUES('Two owners demote') RETURNING id")).rows[0].id as string;
    const x = await person("dem-x", t, "owner"), y = await person("dem-y", t, "owner");
    const [a, b] = await Promise.all([setRole(x.cookie, y.p, "director"), setRole(y.cookie, x.p, "director")]);
    expect([a.statusCode, b.statusCode].filter((c) => c === 200).length).toBe(1);
    expect([a.statusCode, b.statusCode].filter((c) => c !== 200).every((c) => c === 401 || c === 403 || c === 404 || c === 409)).toBe(true);
    expect((await owner.query("SELECT count(*)::int AS n FROM members WHERE tenant_id=$1 AND role='owner' AND status='active'", [t])).rows[0].n).toBe(1);
  });
  it("and a removal and a demotion at the same moment cannot empty the company of owners either", async () => {
    const t = (await owner.query("INSERT INTO tenants(name) VALUES('Remove and demote') RETURNING id")).rows[0].id as string;
    const x = await person("rd-x", t, "owner"), y = await person("rd-y", t, "owner");
    await Promise.all([hit(x.cookie, "POST", `/v1/members/${y.p}/remove`), setRole(y.cookie, x.p, "director")]);
    expect((await owner.query("SELECT count(*)::int AS n FROM members WHERE tenant_id=$1 AND role='owner' AND status='active'", [t])).rows[0].n).toBe(1);
  });
  it("is not something one company's owner can do to another's", async () => {
    const bossA = await person("x-boss-a", A, "owner"), bossB = await person("x-boss-b", B, "owner"), edB = await person("x-ed-b", B, "editor");
    expect((await setRole(bossA.cookie, edB.p, "owner")).statusCode).toBe(404); expect((await roleOf(edB.p, B))?.role).toBe("editor"); expect(bossB.p).toBeTruthy();
  });
});
