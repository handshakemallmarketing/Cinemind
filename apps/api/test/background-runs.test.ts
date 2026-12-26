import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";

// The server here runs drafts and suggestions behind the reply, with a stand-in writer that takes 600 ms to answer.
const DELAY = 600;
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string;
const OWN = "00000000-0000-0000-0000-0000000000a1";
const SECRET = "ZEBRA-SECRET-LINE";
const SCRIPT = `INT. KITCHEN - DAY\nAma stirs a pot. ${SECRET}\n\nEXT. YARD - NIGHT\nA quiet moment.`;
const SCENES = [{ heading: "INT. KITCHEN - DAY", beats: [{ purpose: "Ama cooks", action: `Ama stirs a pot. ${SECRET}` }] }, { heading: "EXT. YARD - NIGHT", beats: [{ purpose: "A quiet moment" }] }];
let n = 0;
const key = () => `bg-key-${++n}-${Math.random().toString(36).slice(2, 8)}`;
const call = (m: "GET" | "POST", url: string, payload?: unknown, headers: Record<string, string> = {}) =>
  srv.inject({ method: m, url, headers: { authorization: `Bearer test:${A}:${OWN}`, ...headers }, payload: payload as never });
const count = async (sql: string, args: unknown[] = []) => Number((await owner.query(sql, args)).rows[0].n);
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES ($1,$2,'owner','all')", [A, OWN]);
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 100000000)", [A]);
  srv = await buildServer({ pool: app, allowTestSessions: true, runInBackground: true, simulatedWriterDelayMs: DELAY });
  await call("POST", "/v1/features/screenplay-drafting", { on: true });
  await call("POST", "/v1/features/shot-suggestions", { on: true });
});
afterEach(async () => { await srv.idle(); }); // a failed test must not leave a job running into the next one
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

const scriptFilm = async () => {
  const id = (await call("POST", "/v1/projects", { brief: "bg" })).json().id as string;
  expect((await call("POST", `/v1/projects/${id}/scripts`, { content: SCRIPT, base_revision: 0 })).statusCode).toBe(201);
  return id;
};
const sceneFilm = async () => {
  const id = (await call("POST", "/v1/projects", { brief: "bg" })).json().id as string;
  expect((await call("POST", `/v1/projects/${id}/screenplay/revisions`, { base_revision: 0, scenes: SCENES })).statusCode).toBe(201);
  return id;
};
const draft = (id: string, k = key()) => call("POST", `/v1/projects/${id}/screenplay/drafts`, {}, { "idempotency-key": k });
const suggest = (id: string, k = key()) => call("POST", `/v1/projects/${id}/shots/suggestions`, {}, { "idempotency-key": k });
const status = async (url: string) => (await call("GET", url)).json();
// A cancelled job settles at zero, so only a charge of real money counts here.
const charges = (table: string, col: string, id: string) => count(`SELECT count(*) n FROM ${table} WHERE ${col}=$1 AND kind='charge' AND amount_micros > 0`, [id]);

describe("a draft behind the reply", () => {
  it("replies at once with a queued job, finishes later, saves the revision and charges once", async () => {
    const id = await scriptFilm();
    const t = Date.now(); const r = await draft(id);
    expect(Date.now() - t).toBeLessThan(DELAY - 150);
    expect(r.statusCode).toBe(202);
    expect(["queued", "running"]).toContain(r.json().status);
    expect(await count("SELECT count(*) n FROM screenplay_revisions WHERE project_id=$1", [id])).toBe(0);
    await srv.idle();
    expect((await status(`/v1/screenplay/drafts/${r.json().id}`)).status).toBe("succeeded");
    expect(await count("SELECT count(*) n FROM screenplay_revisions WHERE project_id=$1", [id])).toBe(1);
    expect(await charges("draft_spend_entries", "draft_id", r.json().id)).toBe(1);
  });

  it("the same key twice is one job: 202 then 200, one charge", async () => {
    const id = await scriptFilm(); const k = key();
    const [a, b] = [await draft(id, k), await draft(id, k)];
    expect([a.statusCode, b.statusCode]).toEqual([202, 200]);
    expect(b.json().id).toBe(a.json().id);
    await srv.idle();
    expect(await count("SELECT count(*) n FROM screenplay_drafts WHERE project_id=$1", [id])).toBe(1);
    expect(await charges("draft_spend_entries", "draft_id", a.json().id)).toBe(1);
  });

  it("the page can see the film's active job while it works, and none afterwards", async () => {
    const id = await scriptFilm();
    const r = await draft(id);
    const during = (await status(`/v1/projects/${id}/screenplay/drafting`)).active;
    expect(during).toMatchObject({ id: r.json().id });
    expect(["queued", "running"]).toContain(during.status);
    await srv.idle();
    expect((await status(`/v1/projects/${id}/screenplay/drafting`)).active).toBeNull();
  });

  it("a script word never reaches the logs", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {}); const warn = vi.spyOn(console, "log").mockImplementation(() => {});
    const id = await scriptFilm(); await draft(id); await srv.idle();
    expect(JSON.stringify([...log.mock.calls, ...warn.mock.calls])).not.toContain(SECRET);
    log.mockRestore(); warn.mockRestore();
  });
});

describe("shot suggestions behind the reply", () => {
  it("replies at once, then saves the shots and charges once", async () => {
    const id = await sceneFilm();
    const t = Date.now(); const r = await suggest(id);
    expect(Date.now() - t).toBeLessThan(DELAY - 150);
    expect(r.statusCode).toBe(202);
    expect(await count("SELECT count(*) n FROM shots sh JOIN scenes sc ON sc.tenant_id=sh.tenant_id AND sc.id=sh.scene_id WHERE sc.project_id=$1", [id])).toBe(0);
    await srv.idle();
    expect((await status(`/v1/shots/suggestions/${r.json().id}`)).status).toBe("succeeded");
    expect(await count("SELECT count(*) n FROM suggested_shots WHERE suggestion_id=$1", [r.json().id])).toBeGreaterThan(0);
    expect(await charges("suggestion_spend_entries", "suggestion_id", r.json().id)).toBe(1);
  });

  it("the same key twice is one job, and the info route shows it as active meanwhile", async () => {
    const id = await sceneFilm(); const k = key();
    const a = await suggest(id, k), b = await suggest(id, k);
    expect([a.statusCode, b.statusCode]).toEqual([202, 200]);
    expect((await status(`/v1/projects/${id}/shots/suggesting`)).active).toMatchObject({ id: a.json().id });
    await srv.idle();
    expect(await count("SELECT count(*) n FROM shot_suggestions WHERE project_id=$1", [id])).toBe(1);
    expect((await status(`/v1/projects/${id}/shots/suggesting`)).active).toBeNull();
  });
});

describe("the cap, cancelling and closing", () => {
  it("runs at most two at once; the third waits as queued, can be cancelled, and never runs or charges", async () => {
    const films = [await scriptFilm(), await scriptFilm(), await scriptFilm()];
    const jobs = [] as { id: string }[];
    for (const f of films) jobs.push((await draft(f)).json());
    await sleep(250);
    const states = await Promise.all(jobs.map(async (j) => (await status(`/v1/screenplay/drafts/${j.id}`)).status));
    expect(states.filter((s) => s === "running")).toHaveLength(2);
    expect(states.filter((s) => s === "queued")).toHaveLength(1);
    const waiting = jobs[states.indexOf("queued")]!;
    const c = await call("POST", `/v1/screenplay/drafts/${waiting.id}/cancel`);
    expect(c.statusCode).toBe(200); expect(c.json().status).toBe("cancelled");
    await srv.idle();
    expect((await status(`/v1/screenplay/drafts/${waiting.id}`)).status).toBe("cancelled");
    expect(await charges("draft_spend_entries", "draft_id", waiting.id)).toBe(0);
    for (const j of jobs.filter((x) => x !== waiting)) expect((await status(`/v1/screenplay/drafts/${j.id}`)).status).toBe("succeeded");
  });

  it("closing the server waits for a job that is running", async () => {
    const s2 = await buildServer({ pool: app, allowTestSessions: true, runInBackground: true, simulatedWriterDelayMs: DELAY });
    const id = await scriptFilm();
    const r = await s2.inject({ method: "POST", url: `/v1/projects/${id}/screenplay/drafts`, headers: { authorization: `Bearer test:${A}:${OWN}`, "idempotency-key": key() }, payload: {} });
    expect(r.statusCode).toBe(202);
    await sleep(150);
    await s2.close();
    expect((await owner.query("SELECT status FROM screenplay_drafts WHERE id=$1", [r.json().id])).rows[0].status).toBe("succeeded");
  });
});
