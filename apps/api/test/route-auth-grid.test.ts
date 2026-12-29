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
const ID = "00000000-0000-0000-0000-00000000dead";
const fill = (p: string) => p.replace(/:[A-Za-z_]+/g, (k) => (/^:(n|no|version|revision|seq)$/i.test(k) ? "1" : ID));

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string, PA: string;
const OWNER_B = "00000000-0000-0000-0000-0000000000b1";
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id, principal_id, role, project_scope) VALUES ($1,$2,'owner','all')", [B, OWNER_B]);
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
      const res = await srv.inject({ method: r.method, url: fill(r.path), headers: { authorization: `Bearer test:${A}:${who}` }, payload: r.method === "GET" ? undefined : ({} as never) });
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
});
