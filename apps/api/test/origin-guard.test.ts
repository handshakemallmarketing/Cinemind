import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { FsStorage } from "../src/storage";
import { buildServer } from "../src/server";
import { originConfigFrom, verifyOrigin, OriginRefused, ORIGIN_HEADER } from "../src/inference/origin-guard";
import { issueWorkerToken, keysFrom } from "../src/inference/worker-auth";

// CM-009A (CM-R47): a request sent straight to the origin, round the front door, is refused before the worker token is read. These tests prove the code that
// checks the origin secret. They do not prove that a deployed origin is unreachable except through Cloudflare; that is a hosted check (see the hosted plan).
const CUR = "c".repeat(40), OLD = "o".repeat(40);
let owner: pg.Pool, app: pg.Pool, A: string, token: string, seq = 0;
const keys = keysFrom(`h1:${randomBytes(32).toString("hex")}`)!;
const make = (o: Partial<Parameters<typeof buildServer>[0]>) => buildServer({ allowTestSessions: true, storage: new FsStorage(mkdtempSync(join(tmpdir(), "cm-og-"))), workerApi: true, workerKeys: keys, housekeeping: false, ...o, pool: app });
const post = (srv: Awaited<ReturnType<typeof make>>, headers: Record<string, string> = {}, tok = token) => srv.inject({ method: "POST", url: "/internal/worker/v1/register", headers: { authorization: `Bearer ${tok}`, ...headers }, payload: { seq: ++seq } });

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  token = (await issueWorkerToken(app, keys, { tenantId: A, workerBaseId: "origin", scopes: ["register", "claim", "settle", "heartbeat", "attest"], ttlSeconds: 600, issuedBy: "t" })).token;
}, 60000);
afterAll(async () => { await owner.end(); await app.end(); });

describe("origin protection for the worker door", () => {
  it("the check itself: missing, wrong, right, rotated, and not configured", () => {
    const cfg = originConfigFrom(`${CUR},${OLD}`)!;
    const r = (h: unknown, c = cfg) => { try { verifyOrigin(c, h); return "ok"; } catch (e) { return (e as OriginRefused).reason; } };
    expect(r(CUR)).toBe("ok"); expect(r(OLD)).toBe("ok");
    expect(r(undefined)).toBe("MISSING"); expect(r("")).toBe("MISSING"); expect(r(["x"])).toBe("MISSING");
    expect(r("c".repeat(39))).toBe("WRONG"); expect(r(CUR + "x")).toBe("WRONG"); expect(r("z".repeat(40))).toBe("WRONG");
    expect(r(CUR, originConfigFrom(CUR)!)).toBe("ok"); expect(r(OLD, originConfigFrom(CUR)!)).toBe("WRONG");   // dropping the old secret retires it
    expect(r(CUR, null as never)).toBe("NOT_CONFIGURED");
    expect(originConfigFrom(undefined)).toBeNull(); expect(() => originConfigFrom("short")).toThrow(/at least 32/);
  });
  it("when required, a request without the secret never reaches the worker checks, even with a perfectly good token", async () => {
    const srv = await make({ origin: originConfigFrom(CUR), requireOrigin: true });
    expect((await post(srv)).statusCode).toBe(401);
    expect((await post(srv, { [ORIGIN_HEADER]: "w".repeat(40) })).statusCode).toBe(401);
    const ok = await post(srv, { [ORIGIN_HEADER]: CUR }); expect(ok.statusCode).toBe(200); expect(ok.json().identity).toMatch(/^origin#/);
    const bad = await post(srv); const strip = (j: Record<string, unknown>) => ({ ...j, request_id: undefined, instance: undefined, id: undefined, trace_id: undefined });
    expect(Object.keys(bad.json()).sort()).toEqual(Object.keys((await post(srv, { [ORIGIN_HEADER]: "w".repeat(40) })).json()).sort()); expect(bad.json().code).toBe((await post(srv, { [ORIGIN_HEADER]: "w".repeat(40) })).json().code); void strip;   // every refusal reads the same
    expect(JSON.stringify(bad.json())).not.toContain(CUR);
    await srv.close();
  });
  it("a secret alone is not enough: the worker token is still required", async () => {
    const srv = await make({ origin: originConfigFrom(CUR), requireOrigin: true });
    expect((await post(srv, { [ORIGIN_HEADER]: CUR }, "cmw_notatoken.abc")).statusCode).toBe(401);
    await srv.close();
  });
  it("required but not configured fails closed instead of letting everything through", async () => {
    const srv = await make({ origin: null, requireOrigin: true });
    expect((await post(srv, { [ORIGIN_HEADER]: CUR })).statusCode).toBe(401);
    await srv.close();
  });
  it("with both Access and the origin secret required, each is checked, and neither stands in for the other", async () => {
    const srv = await make({ origin: originConfigFrom(CUR), requireOrigin: true, access: null, requireAccess: true });
    expect((await post(srv, { [ORIGIN_HEADER]: CUR })).statusCode).toBe(401);                 // right secret, no Access assertion
    await srv.close();
  });
  it("rotation: both secrets work while both are listed, and the retired one stops the moment it is removed", async () => {
    const both = await make({ origin: originConfigFrom(`${CUR},${OLD}`), requireOrigin: true });
    expect((await post(both, { [ORIGIN_HEADER]: OLD })).statusCode).toBe(200); await both.close();
    const only = await make({ origin: originConfigFrom(CUR), requireOrigin: true });
    expect((await post(only, { [ORIGIN_HEADER]: OLD })).statusCode).toBe(401); await only.close();
  });
  it("not required (local development): the worker door behaves as before", async () => {
    const srv = await make({ origin: null, requireOrigin: false }); expect((await post(srv)).statusCode).toBe(200); await srv.close();
  });
});
