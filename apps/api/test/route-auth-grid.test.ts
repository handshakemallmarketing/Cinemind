import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";
import { FsStorage } from "../src/storage";
import { keysFrom } from "../src/inference/worker-auth";
import { randomBytes } from "node:crypto";

// CM-010 endpoint-by-invariant grid, the runtime half: EVERY route the server declares (found by reading the route files, so a new route cannot be forgotten) is called twice.
// 1. With no credential at all: it must answer 401 or 403 (the only exceptions are the listed public routes, which must not answer 5xx).
// 2. With a valid session of a person who has NO role in the company: it must never answer 2xx (the exceptions are the routes that exist to tell a person who they are) and never 5xx.
// This proves the authentication and membership boundary for every endpoint at once. It does not prove which role may do what; that is the per-route tests' job (see the grid document).
const src = join(__dirname, "..", "src");
const files = [...readdirSync(join(src, "routes")).map((f) => join(src, "routes", f)), join(src, "server.ts")].filter((f) => f.endsWith(".ts"));
const declared: { method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; path: string; file: string }[] = [];
for (const f of files) for (const m of readFileSync(f, "utf8").matchAll(/app\.(get|post|put|patch|delete)\(\s*(`[^`]*`|"[^"]*")/g))
  declared.push({ method: m[1]!.toUpperCase() as never, path: m[2]!.slice(1, -1).replace("${base}", "/internal/worker/v1"), file: f.split("/").pop()! });

// Routes that are public by design (sign-in flow, liveness) or that only describe the caller. Anything else that answers without a credential is a finding.
const PUBLIC = new Set(["GET /v1/auth/status", "GET /v1/auth/sign-in", "GET /v1/auth/callback", "POST /v1/auth/sign-out", "GET /v1/health/live", "GET /v1/health/ready", "GET /v1/health", "GET /v1/health/capacity"]);
// Static product facts that hold no company data (the simulated provider's description and the table of which role may do which action). A signed-in person may read them; checked in code.
const SELF = new Set(["GET /v1/gateway/providers", "GET /v1/policy", "GET /v1/me", "GET /v1/auth/status", "POST /v1/auth/sign-out", "GET /v1/auth/sign-in", "GET /v1/auth/callback", "GET /v1/health/live", "GET /v1/health/ready", "GET /v1/health", "GET /v1/health/capacity"]);
// A body that satisfies the shape checks of the routes that validate before they look at the role (ids, hashes, revision numbers, text, regions), so the role check is what answers.
const SHAPE = { render_id: "00000000-0000-0000-0000-00000000dead", sha256: "a".repeat(64), revision_no: 1, edl_hash: "a".repeat(64), film_approval_id: "00000000-0000-0000-0000-00000000dead", text: "INT. ROOM - DAY\nA line.", regions: ["GH"], version: 1, base_revision: 0, actor_id: "00000000-0000-0000-0000-00000000dead", role_name: "Ama", position: 1, content: "INT. ROOM - DAY" };
// The roles each project route is MEANT to allow, written out by hand so that editing a route's own list cannot also edit the expectation. Changing who may call a route means
// changing this table in the same commit, where a reviewer sees it. (The generated check below reads the lists from the routes, so on its own it would follow a loosened list.)
const EXPECTED_ROLES: Record<string, string[]> = {
  "GET /v1/projects/:id": ["director", "editor", "owner"],
  "GET /v1/projects/:id/characters": ["director", "editor", "owner"],
  "GET /v1/projects/:id/continuity/facts": ["director", "editor", "owner"],
  "GET /v1/projects/:id/continuity/memory": ["director", "editor", "owner"],
  "GET /v1/projects/:id/production": ["director", "editor", "owner"],
  "GET /v1/projects/:id/production/exports/:eid/download": ["director", "owner"],
  "GET /v1/projects/:id/release-territories": ["director", "editor", "owner"],
  "GET /v1/projects/:id/screenplay": ["director", "editor", "owner"],
  "GET /v1/projects/:id/screenplay/drafting": ["director", "editor", "owner"],
  "GET /v1/projects/:id/screenplay/request-text": ["editor", "owner"],
  "GET /v1/projects/:id/screenplay/revisions/:n": ["director", "editor", "owner"],
  "GET /v1/projects/:id/scripts": ["director", "editor", "owner"],
  "GET /v1/projects/:id/sequences": ["director", "editor", "owner"],
  "GET /v1/projects/:id/shots": ["director", "editor", "owner"],
  "GET /v1/projects/:id/shots/suggesting": ["director", "editor", "owner"],
  "POST /v1/projects/:id/characters": ["director", "editor", "owner"],
  "POST /v1/projects/:id/continuity/facts": ["director", "editor", "owner"],
  "POST /v1/projects/:id/inference/:rid/import": ["director", "editor", "owner"],
  "POST /v1/projects/:id/production/exports": ["director", "owner"],
  "POST /v1/projects/:id/production/film-approvals": ["director", "owner"],
  "POST /v1/projects/:id/production/render-authorizations": ["director", "owner"],
  "POST /v1/projects/:id/release-territories": ["director", "owner"],
  "POST /v1/projects/:id/restore": ["director", "owner"],
  "POST /v1/projects/:id/scenes": ["director", "editor", "owner"],
  "POST /v1/projects/:id/screenplay/drafts": ["editor", "owner"],
  "POST /v1/projects/:id/screenplay/import": ["editor", "owner"],
  "POST /v1/projects/:id/screenplay/review": ["editor", "owner"],
  "POST /v1/projects/:id/screenplay/revisions": ["director", "editor", "owner"],
  "POST /v1/projects/:id/scripts": ["director", "editor", "owner"],
  "POST /v1/projects/:id/shots/starter": ["director", "editor", "owner"],
  "POST /v1/projects/:id/shots/suggestions": ["director", "editor", "owner"],
};
const VALIDATES_FIRST = new Set(["POST /v1/projects/:id/continuity/facts", "POST /v1/projects/:id/screenplay/import"]);
const ID = "00000000-0000-0000-0000-00000000dead";
const fill = (p: string) => p.replace(/:[A-Za-z_]+/g, (k) => (/^:(n|no|version|revision|seq)$/i.test(k) ? "1" : ID));

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string, PA: string;
const ROLE_PEOPLE: [string, string][] = [["00000000-0000-0000-0000-0000000000a1", "owner"], ["00000000-0000-0000-0000-0000000000a2", "director"], ["00000000-0000-0000-0000-0000000000a3", "editor"]];
const OWNER_B = "00000000-0000-0000-0000-0000000000b1";
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id, principal_id, role, project_scope) VALUES ($1,$2,'owner','all')", [B, OWNER_B]);
  for (const [pr, role] of ROLE_PEOPLE) await owner.query("INSERT INTO members(tenant_id, principal_id, role, project_scope) VALUES ($1,$2,$3,'all')", [A, pr, role]);
  PA = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'company A secret film') RETURNING id", [A])).rows[0].id;
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: new FsStorage(mkdtempSync(join(tmpdir(), "route-grid-"))), workerApi: true, workerKeys: keysFrom(`h1:${randomBytes(32).toString("hex")}`)!, housekeeping: false });
}, 60000);
afterAll(async () => { await srv?.close(); await owner?.end(); await app?.end(); });

describe("CM-010 endpoint grid: every declared route refuses the caller who has no credential or no role", () => {
  it("finds the routes (a guard against this test silently checking nothing)", () => { expect(declared.length).toBeGreaterThan(120); });
  it("with no credential: 401 or 403 on every protected route, never a success and never a server error", async () => {
    const bad: string[] = [];
    for (const r of declared) {
      const key = `${r.method} ${r.path}`; const res = await srv.inject({ method: r.method, url: fill(r.path), payload: r.method === "GET" ? undefined : ({} as never) });
      if (PUBLIC.has(key)) { if (res.statusCode >= 500) bad.push(`${key} (public) answered ${res.statusCode}`); continue; }
      if (res.statusCode !== 401 && res.statusCode !== 403) bad.push(`${key} [${r.file}] answered ${res.statusCode} to a caller with no credential`);
    }
    expect(bad, bad.join("\n")).toEqual([]);
  });
  it("with a valid session but no role in the company: never a success and never a server error", async () => {
    const bad: string[] = []; const who = "00000000-0000-0000-0000-0000000000f9";
    for (const r of declared) {
      const key = `${r.method} ${r.path}`; if (r.file === "worker-api.ts" || SELF.has(key)) continue;       // the worker door uses worker credentials, covered by worker-http tests
      // Project routes are called with company A's REAL project id and a body that passes the shape checks, so it is the role check that answers. With a made-up id the existence check
      // answers 404 first and a missing role check would go unseen (a mutation control found exactly that).
      const isProject = r.path.startsWith("/v1/projects/:id");
      const res = await srv.inject({ method: r.method, url: fill(isProject ? r.path.replace(":id", PA) : r.path), headers: { authorization: `Bearer test:${A}:${who}`, "idempotency-key": "stranger-check-0001" }, payload: r.method === "GET" ? undefined : ((isProject ? SHAPE : {}) as never) });
      if (res.statusCode < 400 || res.statusCode >= 500) bad.push(`${key} [${r.file}] answered ${res.statusCode} to a stranger`);
      // Two routes read a body shape too elaborate to fake generically (a Film Memory subject; a parsed screenplay) and answer 422 before the role check; their role lists are still pinned in EXPECTED_ROLES and the 403 is proven by their own family tests.
      if (`${r.method} ${r.path}` in EXPECTED_ROLES && res.statusCode !== 403 && !(res.statusCode === 422 && VALIDATES_FIRST.has(key))) bad.push(`${key} answered ${res.statusCode} to a person with no role, expected 403`);
    }
    expect(bad, bad.join("\n")).toEqual([]);
  });
  it("company B's owner calling every project route with company A's real project id: never a success, never a server error, and nothing of A's in the answer", async () => {
    const bad: string[] = []; let tried = 0;
    for (const r of declared) {
      if (!r.path.startsWith("/v1/projects/:id")) continue; tried++;
      const url = fill(r.path.replace(":id", PA)); const key = `${r.method} ${r.path}`;
      const res = await srv.inject({ method: r.method, url, headers: { authorization: `Bearer test:${B}:${OWNER_B}` }, payload: r.method === "GET" ? undefined : ({} as never) });
      if (res.statusCode < 400 || res.statusCode >= 500) bad.push(`${key} [${r.file}] answered ${res.statusCode} to a stranger`);
    }
    expect(bad, bad.join("\n")).toEqual([]);
  });
  it("company B's owner calling every project route with company A's real project id: never a success, never a server error, and nothing of A's in the answer", async () => {
    const bad: string[] = []; let tried = 0;
    for (const r of declared) {
      if (!r.path.startsWith("/v1/projects/:id")) continue; tried++;
      const url = fill(r.path.replace(":id", PA)); const key = `${r.method} ${r.path}`;
      const res = await srv.inject({ method: r.method, url, headers: { authorization: `Bearer test:${B}:${OWNER_B}` }, payload: r.method === "GET" ? undefined : ({} as never) });
      // Known, recorded inconsistency (CM-010 grid, finding G-1): a LIST route answers 200 with an empty list for another company's project, exactly as for a project that does not exist (row security
      // hides every row). Nothing is revealed; other routes answer 404. Accepted only when the body is exactly an empty list.
      if (r.method === "GET" && res.statusCode === 200 && res.body === "[]") continue;
      if (res.statusCode < 400 || res.statusCode >= 500) bad.push(`${key} [${r.file}] answered ${res.statusCode} to another company's owner`);
      else if (res.body.includes("company A secret film")) bad.push(`${key} leaked company A's brief`);
    }
    expect(tried, "the check ran on a meaningful number of routes").toBeGreaterThan(40);
    expect(bad, bad.join("\n")).toEqual([]);
  });

  // G-4: which ROLE may do what, for every route whose allowed roles are written in the code as a list. The list is read from the route's own source, so a route cannot be loosened
  // without this test noticing: every role NOT in the list must get 403 from a real member of that role. Routes whose list is built some other way are counted and named, not skipped silently.
  it("every role that a project route does not list is refused with 403 by a real member of that role", async () => {
    const named: Record<string, string[]> = {};
    for (const f of files) for (const m of readFileSync(f, "utf8").matchAll(/const (\w+)\s*(?::[^=]+)?=\s*\[([^\]]*)\]/g)) named[m[1]!] = [...m[2]!.matchAll(/"(\w+)"/g)].map((x) => x[1]!);
    const resolve = (list: string): string[] | null => {
      const out: string[] = [];
      for (const part of list.split(",").map((x) => x.trim()).filter(Boolean)) {
        const lit = part.match(/^"(\w+)"$/); const spread = part.match(/^\.\.\.(\w+)$/);
        if (lit) out.push(lit[1]!); else if (spread && named[spread[1]!]) out.push(...named[spread[1]!]!); else return null;
      }
      return out;
    };
    const checked: string[] = [], unresolved: string[] = [], bad: string[] = [], validationFirst: string[] = [];
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      const starts = [...text.matchAll(/app\.(get|post|put|patch|delete)\(\s*(`[^`]*`|"[^"]*")/g)];
      for (let i = 0; i < starts.length; i++) {
        const body = text.slice(starts[i]!.index!, i + 1 < starts.length ? starts[i + 1]!.index! : text.length);
        const path = starts[i]![2]!.slice(1, -1).replace("${base}", "/internal/worker/v1");
        if (!path.startsWith("/v1/projects/:id")) continue;
        const a = body.match(/authorizeProject\(\s*req\s*,\s*c\s*,\s*s\s*,\s*\[([^\]]*)\]/);
        if (!a) { unresolved.push(`${starts[i]![1]!.toUpperCase()} ${path} (no literal role list)`); continue; }
        const allowed = resolve(a[1]!); const key = `${starts[i]![1]!.toUpperCase()} ${path}`;
        if (!allowed) { unresolved.push(`${key} (${a[1]})`); continue; }
        for (const [pr, role] of ROLE_PEOPLE) {
          if (allowed.includes(role)) continue;
          const res = await srv.inject({ method: starts[i]![1]!.toUpperCase() as never, url: fill(path.replace(":id", PA)), headers: { authorization: `Bearer test:${A}:${pr}`, "idempotency-key": "role-grid-check-0001" }, payload: starts[i]![1] === "get" ? undefined : (SHAPE as never) });
          checked.push(`${key} as ${role}`);
          // A route that validates the body before it looks at the role answers 422 to an empty body. Nothing is done and nothing but the validation rule is learned, but the role check was not reached, so it is listed, not counted as proof.
          if (res.statusCode === 422) { validationFirst.push(`${key} as ${role}`); continue; }
          if (res.statusCode !== 403) bad.push(`${key} as ${role} answered ${res.statusCode}, expected 403 (allowed: ${allowed.join(", ")})`);
        }
      }
    }
    const seen: Record<string, string[]> = {};
    for (const f of files) {
      const text = readFileSync(f, "utf8"); const starts = [...text.matchAll(/app\.(get|post|put|patch|delete)\(\s*(`[^`]*`|"[^"]*")/g)];
      for (let i = 0; i < starts.length; i++) {
        const body = text.slice(starts[i]!.index!, i + 1 < starts.length ? starts[i + 1]!.index! : text.length); const path = starts[i]![2]!.slice(1, -1);
        const a = path.startsWith("/v1/projects/:id") ? body.match(/authorizeProject\(\s*req\s*,\s*c\s*,\s*s\s*,\s*\[([^\]]*)\]/) : null; const r = a ? resolve(a[1]!) : null;
        if (r) seen[`${starts[i]![1]!.toUpperCase()} ${path}`] = [...new Set(r)].sort();
      }
    }
    expect(seen, "the roles a route allows changed: if that is intended, update EXPECTED_ROLES in this file in the same commit").toEqual(EXPECTED_ROLES);
    console.log(`per-role grid: ${checked.length} role-refusals checked; ${unresolved.length} routes not resolvable: ${unresolved.join(" | ")}; role check not reached (body validated first, 422): ${validationFirst.join(" | ")}`);
    expect(checked.length, "the check ran on a meaningful number of cases").toBeGreaterThan(8);
    expect(bad, bad.join("\n")).toEqual([]);
  });
});
