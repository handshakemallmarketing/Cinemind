import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { withTenant } from "../../../packages/db/src/withTenant";
import { buildServer } from "../src/server";
import { exposure } from "../src/gateway/budget";
import { startDraft, runDraft, REASON } from "../src/drafting/runner";
import { startSuggestion, runSuggestion, REASON as SREASON } from "../src/suggesting/runner";
import { LiveDraftWriter, LiveShotWriter, liveGate, GATE_SENTENCE } from "../src/live-writer";
import { SimulatedWriter } from "../src/drafting/provider";

// The live writer's gates. No live writer exists: the placeholder refuses before anything is sent. The key here is a made-up value
// that is checked never to appear anywhere.
// Built from pieces so no key-shaped text sits in the source: this is a made-up value, never a real key.
const KEY = ["made-up", "test", "value", "0123456789abcdef"].join("-");
let owner: pg.Pool, app: pg.Pool, withKey: Awaited<ReturnType<typeof buildServer>>, noKey: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", ED = "00000000-0000-0000-0000-0000000000a2", DIR = "00000000-0000-0000-0000-0000000000a3", OB = "00000000-0000-0000-0000-0000000000b1";
const auth = (t: string, p: string) => ({ authorization: `Bearer test:${t}:${p}` });
const SCRIPT = "INT. KITCHEN - DAY\nAma stirs a pot.\nEXT. YARD - NIGHT\nKofi waits.";
let n = 0;
const key = () => `live-key-${++n}-${Math.random().toString(36).slice(2, 8)}`;
const seen: string[] = [];

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner'),($1,$3,'editor'),($1,$4,'director'),($5,$6,'owner')", [A, OWN, ED, DIR, B, OB]);
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 100000000)", [A]);
  await owner.query("INSERT INTO tenant_features(tenant_id, screenplay_drafting, shot_suggestions) VALUES ($1,true,true)", [A]);
  withKey = await buildServer({ pool: app, allowTestSessions: true, writerKey: KEY });
  noKey = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await withKey.close(); await noKey.close(); await owner.end(); await app.end(); });

type Srv = typeof withKey;
const call = async (srv: Srv, method: "GET" | "POST", url: string, who: string, payload?: unknown, headers: Record<string, string> = {}, t = A) => {
  const r = await srv.inject({ method, url, headers: { ...auth(t, who), ...headers }, payload: payload as never });
  seen.push(r.body); return r;
};
async function film(srv: Srv = withKey, withScenes = false) {
  const id = (await call(srv, "POST", "/v1/projects", OWN, { brief: "live" })).json().id as string;
  expect((await call(srv, "POST", `/v1/projects/${id}/scripts`, OWN, { content: SCRIPT, base_revision: 0 })).statusCode).toBe(201);
  if (withScenes) expect((await call(srv, "POST", `/v1/projects/${id}/screenplay/revisions`, OWN, { base_revision: 0, scenes: [{ heading: "INT. KITCHEN - DAY", beats: [{ purpose: "Ama cooks", action: "Ama stirs a pot." }] }] })).statusCode).toBe(201);
  return id;
}
const company = (on: boolean) => owner.query("INSERT INTO tenant_features(tenant_id, live_writer) VALUES ($1,$2) ON CONFLICT (tenant_id) DO UPDATE SET live_writer=$2", [A, on]);
const mark = (id: string, on: boolean) => owner.query("UPDATE projects SET live_writer_ok=$2 WHERE id=$1", [id, on]);
const draftLive = (srv: Srv, id: string, extra: Record<string, unknown> = { writer: "live" }) => call(srv, "POST", `/v1/projects/${id}/screenplay/drafts`, OWN, extra, { "idempotency-key": key() });
const suggestLive = (srv: Srv, id: string, extra: Record<string, unknown> = { writer: "live" }) => call(srv, "POST", `/v1/projects/${id}/shots/suggestions`, OWN, extra, { "idempotency-key": key() });
const jobs = async (id: string) => Number((await owner.query("SELECT (SELECT count(*) FROM screenplay_drafts WHERE project_id=$1) + (SELECT count(*) FROM shot_suggestions WHERE project_id=$1) AS n", [id])).rows[0].n);
const charges = async (table: string, col: string, id: string) => (await owner.query(`SELECT amount_micros::int AS a FROM ${table} WHERE ${col}=$1 AND kind='charge'`, [id])).rows.map((r) => r.a as number);

describe("each gate refuses on its own, for drafts and suggestions", () => {
  it("no key on the server", async () => {
    await company(true);
    const d = await film(noKey), s = await film(noKey, true); await mark(d, true); await mark(s, true);
    for (const r of [await draftLive(noKey, d), await suggestLive(noKey, s)]) {
      expect(r.statusCode).toBe(403);
      expect(r.json()).toMatchObject({ code: "LIVE_WRITER_CLOSED", title: GATE_SENTENCE.no_key });
    }
    expect(await jobs(d) + await jobs(s)).toBe(0);
  });
  it("company switch off", async () => {
    await company(false);
    const d = await film(), s = await film(withKey, true); await mark(d, true); await mark(s, true);
    for (const r of [await draftLive(withKey, d), await suggestLive(withKey, s)]) expect(r.json()).toMatchObject({ code: "LIVE_WRITER_CLOSED", title: GATE_SENTENCE.company_off });
    expect(await jobs(d) + await jobs(s)).toBe(0);
  });
  it("film not marked", async () => {
    await company(true);
    const d = await film(), s = await film(withKey, true);
    for (const r of [await draftLive(withKey, d), await suggestLive(withKey, s)]) { expect(r.statusCode).toBe(403); expect(r.json()).toMatchObject({ code: "LIVE_WRITER_CLOSED", title: GATE_SENTENCE.film_not_marked }); }
    expect(await jobs(d) + await jobs(s)).toBe(0);
  });
  it("a job with no writer named uses the stand-in whatever the switches say", async () => {
    await company(true);
    const d = await film(), s = await film(withKey, true); await mark(d, true); await mark(s, true);
    expect((await draftLive(withKey, d, {})).json().provider).toBe("simulated_writer");
    expect((await suggestLive(withKey, s, {})).json().provider).toBe("simulated_writer");
  });
});

describe("with every gate open the placeholder still sends nothing", () => {
  it("a live draft is refused before sending, charged nothing, and says nothing was sent", async () => {
    await company(true);
    const id = await film(); await mark(id, true);
    const r = await draftLive(withKey, id);
    expect(r.json()).toMatchObject({ provider: "live_writer", status: "failed", attempts: 3, outcome_unknown: false, last_error: REASON.notSent });
    expect(await charges("draft_spend_entries", "draft_id", r.json().id)).toEqual([0]);
  });
  it("a live suggestion is refused before sending and charged nothing", async () => {
    await company(true);
    const id = await film(withKey, true); await mark(id, true);
    const r = await suggestLive(withKey, id);
    expect(r.json()).toMatchObject({ provider: "live_writer", status: "failed", attempts: 3, outcome_unknown: false, last_error: SREASON.notSent });
    expect(await charges("suggestion_spend_entries", "suggestion_id", r.json().id)).toEqual([0]);
  });
});

describe("checked again when the job runs", () => {
  const gateFor = (id: string) => (c: Parameters<typeof liveGate>[0]) => liveGate(c, true, id);
  it("a draft whose company switch is turned off before it runs sends nothing and charges 0", async () => {
    await company(true);
    const id = await film(); await mark(id, true);
    const w = new LiveDraftWriter();
    const made = await withTenant(app, A, (c) => startDraft(c, A, OWN, id, { key: key() }, w));
    await company(false);
    await runDraft(app, A, made.id, w, gateFor(id));
    const row = (await owner.query("SELECT status, last_error, dispatched_at, outcome_unknown FROM screenplay_drafts WHERE id=$1", [made.id])).rows[0];
    expect(row).toMatchObject({ status: "failed", last_error: REASON.gateClosed, dispatched_at: null, outcome_unknown: false });
    expect(w.runs).toBe(0);
    expect(await charges("draft_spend_entries", "draft_id", made.id)).toEqual([0]);
  });
  it("a suggestion whose film mark is removed before it runs sends nothing and charges 0", async () => {
    await company(true);
    const id = await film(withKey, true); await mark(id, true);
    const w = new LiveShotWriter();
    const made = await withTenant(app, A, (c) => startSuggestion(c, A, OWN, id, { key: key() }, w));
    await mark(id, false);
    await runSuggestion(app, A, made.id, w, gateFor(id));
    const row = (await owner.query("SELECT status, last_error, dispatched_at FROM shot_suggestions WHERE id=$1", [made.id])).rows[0];
    expect(row).toMatchObject({ status: "failed", last_error: SREASON.gateClosed, dispatched_at: null });
    expect(w.runs).toBe(0);
    expect(await charges("suggestion_spend_entries", "suggestion_id", made.id)).toEqual([0]);
  });
  it("a live job run with no gate at all is closed, not sent", async () => {
    await company(true);
    const id = await film(); await mark(id, true);
    const w = new LiveDraftWriter();
    const made = await withTenant(app, A, (c) => startDraft(c, A, OWN, id, { key: key() }, w));
    await runDraft(app, A, made.id, w);
    expect(w.runs).toBe(0);
    expect((await owner.query("SELECT last_error FROM screenplay_drafts WHERE id=$1", [made.id])).rows[0].last_error).toBe(REASON.gateClosed);
  });
  it("a stand-in job is not affected by the gate", async () => {
    await company(false);
    const id = await film();
    const w = new SimulatedWriter();
    const made = await withTenant(app, A, (c) => startDraft(c, A, OWN, id, { key: key() }, w));
    await runDraft(app, A, made.id, w, async () => "company_off");
    expect((await owner.query("SELECT status FROM screenplay_drafts WHERE id=$1", [made.id])).rows[0].status).toBe("succeeded");
  });
});

describe("who can change the switches, and what leaks", () => {
  it("only an owner flips the company switch or marks a film", async () => {
    const id = await film();
    for (const who of [ED, DIR]) {
      expect((await call(withKey, "POST", "/v1/features/live-writer", who, { on: true })).statusCode).toBe(403);
      expect([403, 404]).toContain((await call(withKey, "POST", `/v1/projects/${id}/live-writer`, who, { allowed: true })).statusCode);
    }
    expect((await call(withKey, "POST", "/v1/features/live-writer", OWN, { on: "yes" })).statusCode).toBe(422);
    expect((await call(withKey, "POST", "/v1/features/live-writer", OWN, { on: true })).json()).toEqual({ on: true });
    expect((await call(withKey, "POST", `/v1/projects/${id}/live-writer`, OWN, { allowed: true })).json()).toEqual({ allowed: true });
    expect((await owner.query("SELECT live_writer_ok FROM projects WHERE id=$1", [id])).rows[0].live_writer_ok).toBe(true);
  });
  it("the info replies show the state and whether a key exists, for owner and editor, and never the key", async () => {
    await company(true);
    const id = await film(withKey, true);
    const o = (await call(withKey, "GET", `/v1/projects/${id}/screenplay/drafting`, OWN)).json().live_writer;
    expect(o).toEqual({ state: "film_not_marked", key_connected: true, can_switch: true, company_on: true, film_marked: false });
    const e = (await call(withKey, "GET", `/v1/projects/${id}/shots/suggesting`, ED)).json().live_writer;
    expect(e).toMatchObject({ can_switch: false, key_connected: true });
    expect((await call(noKey, "GET", `/v1/projects/${id}/screenplay/drafting`, OWN)).json().live_writer).toMatchObject({ state: "no_key", key_connected: false });
  });
  it("another company cannot mark a film or see the switch", async () => {
    const id = await film();
    expect((await call(withKey, "POST", `/v1/projects/${id}/live-writer`, OB, { allowed: true }, {}, B)).statusCode).toBe(404);
    expect((await owner.query("SELECT live_writer_ok FROM projects WHERE id=$1", [id])).rows[0].live_writer_ok).toBe(false);
  });
  it("the key appears in no reply, error or console output", async () => {
    const outputs: string[] = [];
    const levels = ["log", "info", "warn", "error", "debug"] as const;
    const saved = levels.map((l) => [l, console[l]] as const);
    const w = process.stdout.write.bind(process.stdout), e = process.stderr.write.bind(process.stderr);
    process.stdout.write = ((s: string | Uint8Array) => { outputs.push(String(s)); return true; }) as never;
    process.stderr.write = ((s: string | Uint8Array) => { outputs.push(String(s)); return true; }) as never;
    for (const l of levels) console[l] = ((...a: unknown[]) => { outputs.push(a.map(String).join(" ")); }) as never;
    try {
      await company(true);
      const id = await film(withKey, true);
      await draftLive(withKey, id); await suggestLive(withKey, id);
      await mark(id, true);
      await draftLive(withKey, id); await suggestLive(withKey, id);
      await call(withKey, "GET", `/v1/projects/${id}/screenplay/drafting`, OWN);
      await call(withKey, "GET", "/v1/gateway/providers", OWN);
    } finally { process.stdout.write = w as never; process.stderr.write = e as never; for (const [l, f] of saved) console[l] = f as never; }
    for (const s of [...seen, ...outputs]) expect(s).not.toContain(KEY);
  });
});
