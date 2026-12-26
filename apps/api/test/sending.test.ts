import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { withTenant } from "../../../packages/db/src/withTenant";
import { buildServer } from "../src/server";
import { exposure } from "../src/gateway/budget";
import { startDraft, runDraft, sweepStaleDrafts, REASON } from "../src/drafting/runner";
import { SimulatedWriter } from "../src/drafting/provider";
import type { DraftScenario } from "../src/drafting/provider";
import { startSuggestion, runSuggestion, sweepStaleSuggestions, REASON as SREASON } from "../src/suggesting/runner";
import { SimulatedShotWriter, type SuggestScenario } from "../src/suggesting/provider";

// A request goes to a writer at most once. What is certain not to have been sent costs nothing; whatever may have been sent, or was
// answered, is counted at the estimate. These tests use only the stand-in writer.
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string;
const OWN = "00000000-0000-0000-0000-0000000000a1";
const SECRET = "ZEBRA-SECRET-LINE";
const SCRIPT = `INT. KITCHEN - DAY\nAma stirs a pot. ${SECRET}\nEXT. YARD - NIGHT\nKofi waits.`;
let n = 0;
const key = () => `send-key-${++n}-${Math.random().toString(36).slice(2, 8)}`;
const call = (m: "GET" | "POST", url: string, payload?: unknown) => srv.inject({ method: m, url, headers: { authorization: `Bearer test:${A}:${OWN}` }, payload: payload as never });
const spend = () => withTenant(app, A, (c) => exposure(c));

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES ($1,$2,'owner','all')", [A, OWN]);
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 100000000)", [A]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

async function scriptFilm() {
  const id = (await call("POST", "/v1/projects", { brief: "sending" })).json().id as string;
  expect((await call("POST", `/v1/projects/${id}/scripts`, { content: SCRIPT, base_revision: 0 })).statusCode).toBe(201);
  return id;
}
const charges = async (table: string, col: string, id: string) =>
  (await owner.query(`SELECT amount_micros::int AS a FROM ${table} WHERE ${col}=$1 AND kind='charge'`, [id])).rows.map((r) => r.a as number);

describe("drafts are sent once", () => {
  const draftRow = async (id: string) => (await owner.query("SELECT status, last_error, outcome_unknown, dispatched_at, attempts, quote_micros::int AS quote FROM screenplay_drafts WHERE id=$1", [id])).rows[0];
  const go = async (scenario: DraftScenario, writer = new SimulatedWriter()) => {
    const film = await scriptFilm();
    const made = await withTenant(app, A, (c) => startDraft(c, A, OWN, film, { key: key(), scenario }, writer));
    await runDraft(app, A, made.id, writer);
    return { film, id: made.id, writer, row: await draftRow(made.id) };
  };

  it("a lost answer is sent once, counted once at the estimate, and says so", async () => {
    const before = await spend();
    const { id, writer, row, film } = await go("lose_result");
    expect(writer.runs).toBe(1);
    expect(row).toMatchObject({ status: "failed", outcome_unknown: true, last_error: REASON.unknown });
    expect(await charges("draft_spend_entries", "draft_id", id)).toEqual([row.quote]);
    expect((await spend()).committed).toBe(before.committed + row.quote);
    expect((await owner.query("SELECT count(*)::int n FROM screenplay_revisions WHERE project_id=$1", [film])).rows[0].n).toBe(0);
  });

  it("the mark is already saved while the writer is working", async () => {
    let seen: unknown = "never asked", id = "";
    class Peek extends SimulatedWriter {
      async write(...a: Parameters<SimulatedWriter["write"]>) { seen = (await draftRow(id)).dispatched_at; return super.write(...a); }
    }
    const film = await scriptFilm(); const w = new Peek();
    const made = await withTenant(app, A, (c) => startDraft(c, A, OWN, film, { key: key() }, w)); id = made.id;
    await runDraft(app, A, made.id, w);
    expect(seen).toBeInstanceOf(Date);
  });

  it("a refused send is tried again; a good second attempt is charged once", async () => {
    const { id, row, writer } = await go("fail_once");
    expect(row).toMatchObject({ status: "succeeded", attempts: 2, outcome_unknown: false });
    expect(writer.runs).toBe(2);
    expect(await charges("draft_spend_entries", "draft_id", id)).toEqual([row.quote]);
  });

  it("a writer that is never reached costs nothing, says nothing was sent, and leaves no mark", async () => {
    const before = await spend();
    const { id, row, writer } = await go("always_fail");
    expect(writer.runs).toBe(3);
    expect(row).toMatchObject({ status: "failed", attempts: 3, outcome_unknown: false, dispatched_at: null, last_error: REASON.notSent });
    expect(await charges("draft_spend_entries", "draft_id", id)).toEqual([0]);
    expect((await spend()).committed).toBe(before.committed);
  });

  it("an answer that cannot be used was still paid for, so the estimate is counted", async () => {
    const { id, row } = await go("malformed");
    expect(row).toMatchObject({ status: "failed", outcome_unknown: false, last_error: REASON.output });
    expect(REASON.output).toMatch(/counted/);
    expect(await charges("draft_spend_entries", "draft_id", id)).toEqual([row.quote]);
  });

  it("a screenplay changed while the writer worked saves nothing but counts the estimate", async () => {
    const film = await scriptFilm();
    class Busy extends SimulatedWriter {
      async write(...a: Parameters<SimulatedWriter["write"]>) {
        expect((await call("POST", `/v1/projects/${film}/screenplay/revisions`, { base_revision: 0, scenes: [{ heading: "HAND WRITTEN" }] })).statusCode).toBe(201);
        return super.write(...a);
      }
    }
    const w = new Busy();
    const made = await withTenant(app, A, (c) => startDraft(c, A, OWN, film, { key: key() }, w));
    await runDraft(app, A, made.id, w);
    const row = await draftRow(made.id);
    expect(row).toMatchObject({ status: "failed", last_error: REASON.changed });
    expect(REASON.changed).toMatch(/counted/);
    expect(await charges("draft_spend_entries", "draft_id", made.id)).toEqual([row.quote]);
    expect((await owner.query("SELECT source FROM screenplay_revisions WHERE project_id=$1", [film])).rows).toEqual([{ source: "manual" }]);
  });

  it("a cut-off job that was marked is counted at the estimate; one that was never sent is free; a repeat changes nothing", async () => {
    const w = new SimulatedWriter();
    const mk = async (marked: boolean) => {
      const film = await scriptFilm();
      const made = await withTenant(app, A, (c) => startDraft(c, A, OWN, film, { key: key() }, w));
      await owner.query(`UPDATE screenplay_drafts SET status='running', created_at=now() - interval '20 minutes', dispatched_at=${marked ? "now()" : "NULL"} WHERE id=$1`, [made.id]);
      return made.id;
    };
    const sent = await mk(true), unsent = await mk(false);
    // Starting another job already sweeps, so the first may be stopped before this call; either way both are stopped by now.
    await withTenant(app, A, (c) => sweepStaleDrafts(c));
    expect(await draftRow(sent)).toMatchObject({ status: "failed", outcome_unknown: true, last_error: REASON.staleSent });
    expect(await draftRow(unsent)).toMatchObject({ status: "failed", outcome_unknown: false, last_error: REASON.stale });
    expect(await charges("draft_spend_entries", "draft_id", sent)).toEqual([(await draftRow(sent)).quote]);
    expect(await charges("draft_spend_entries", "draft_id", unsent)).toEqual([0]);
    expect(await withTenant(app, A, (c) => sweepStaleDrafts(c))).toBe(0);
    expect(await charges("draft_spend_entries", "draft_id", sent)).toHaveLength(1);
  });

  it("after an unknown outcome the ceiling shows the estimate as spent and a new job can start", async () => {
    const before = await spend();
    const { row } = await go("lose_result");
    expect((await spend()).available).toBe(before.available - row.quote);
    const again = await go("succeed");
    expect(again.row.status).toBe("succeeded");
  });

  it("no failure sentence contains the script's text", async () => {
    for (const s of ["lose_result", "always_fail", "malformed"] as DraftScenario[]) expect((await go(s)).row.last_error).not.toContain(SECRET);
    for (const r of Object.values(REASON)) expect(r).not.toContain(SECRET);
  });
});

const SCENES = [{ heading: "INT. KITCHEN - DAY", beats: [{ purpose: "Ama cooks", action: `Ama stirs a pot. ${SECRET}` }] }, { heading: "EXT. YARD - NIGHT", beats: [{ purpose: "A quiet moment" }] }];

describe("suggestions are sent once", () => {
  const sceneFilm = async () => {
    const id = (await call("POST", "/v1/projects", { brief: "sending" })).json().id as string;
    expect((await call("POST", `/v1/projects/${id}/screenplay/revisions`, { base_revision: 0, scenes: SCENES })).statusCode).toBe(201);
    return id;
  };
  const row = async (id: string) => (await owner.query("SELECT status, last_error, outcome_unknown, dispatched_at, attempts, quote_micros::int AS quote FROM shot_suggestions WHERE id=$1", [id])).rows[0];
  const shotCount = async (film: string) => (await owner.query("SELECT count(*)::int n FROM shots sh JOIN scenes sc ON sc.tenant_id=sh.tenant_id AND sc.id=sh.scene_id WHERE sc.project_id=$1", [film])).rows[0].n as number;
  const go = async (scenario: SuggestScenario, writer = new SimulatedShotWriter()) => {
    const film = await sceneFilm();
    const made = await withTenant(app, A, (c) => startSuggestion(c, A, OWN, film, { key: key(), scenario }, writer));
    await runSuggestion(app, A, made.id, writer);
    return { film, id: made.id, writer, row: await row(made.id) };
  };

  it("a lost answer is sent once, counted once at the estimate, and says so", async () => {
    const before = await spend();
    const { id, writer, row: r, film } = await go("lose_result");
    expect(writer.runs).toBe(1);
    expect(r).toMatchObject({ status: "failed", outcome_unknown: true, last_error: SREASON.unknown });
    expect(await charges("suggestion_spend_entries", "suggestion_id", id)).toEqual([r.quote]);
    expect((await spend()).committed).toBe(before.committed + r.quote);
    expect(await shotCount(film)).toBe(0);
  });

  it("the mark is already saved while the writer is working", async () => {
    let seen: unknown = "never asked", id = "";
    class Peek extends SimulatedShotWriter {
      async write(...a: Parameters<SimulatedShotWriter["write"]>) { seen = (await row(id)).dispatched_at; return super.write(...a); }
    }
    const film = await sceneFilm(); const w = new Peek();
    const made = await withTenant(app, A, (c) => startSuggestion(c, A, OWN, film, { key: key() }, w)); id = made.id;
    await runSuggestion(app, A, made.id, w);
    expect(seen).toBeInstanceOf(Date);
  });

  it("a refused send is tried again; a good second attempt is charged once", async () => {
    const { id, row: r, writer } = await go("fail_once");
    expect(r).toMatchObject({ status: "succeeded", attempts: 2, outcome_unknown: false });
    expect(writer.runs).toBe(2);
    expect(await charges("suggestion_spend_entries", "suggestion_id", id)).toEqual([r.quote]);
  });

  it("a writer that is never reached costs nothing, says nothing was sent, and leaves no mark", async () => {
    const before = await spend();
    const { id, row: r, writer } = await go("always_fail");
    expect(writer.runs).toBe(3);
    expect(r).toMatchObject({ status: "failed", attempts: 3, outcome_unknown: false, dispatched_at: null, last_error: SREASON.notSent });
    expect(await charges("suggestion_spend_entries", "suggestion_id", id)).toEqual([0]);
    expect((await spend()).committed).toBe(before.committed);
  });

  it("an answer that cannot be used was still paid for, so the estimate is counted", async () => {
    const { id, row: r } = await go("malformed");
    expect(r).toMatchObject({ status: "failed", outcome_unknown: false, last_error: SREASON.output });
    expect(SREASON.output).toMatch(/counted/);
    expect(await charges("suggestion_spend_entries", "suggestion_id", id)).toEqual([r.quote]);
  });

  it("shots added by hand to every scene while the writer worked save nothing but count the estimate", async () => {
    const film = await sceneFilm();
    const scenes = (await call("GET", `/v1/projects/${film}/screenplay`)).json().scenes.map((x: { scene_id: string }) => x.scene_id) as string[];
    class Busy extends SimulatedShotWriter {
      async write(...a: Parameters<SimulatedShotWriter["write"]>) {
        for (const sc of scenes) expect((await call("POST", `/v1/scenes/${sc}/shots`, { duration_frames: 48 })).statusCode).toBe(201);
        return super.write(...a);
      }
    }
    const w = new Busy();
    const made = await withTenant(app, A, (c) => startSuggestion(c, A, OWN, film, { key: key() }, w));
    await runSuggestion(app, A, made.id, w);
    const r = await row(made.id);
    expect(r).toMatchObject({ status: "failed", last_error: SREASON.changed });
    expect(SREASON.changed).toMatch(/counted/);
    expect(await charges("suggestion_spend_entries", "suggestion_id", made.id)).toEqual([r.quote]);
  });

  it("a film that changed before the writer was asked sends nothing and charges nothing", async () => {
    const film = await sceneFilm(); const w = new SimulatedShotWriter();
    const made = await withTenant(app, A, (c) => startSuggestion(c, A, OWN, film, { key: key() }, w));
    await owner.query("UPDATE shot_suggestions SET scene_ids = scene_ids || ARRAY[gen_random_uuid()] WHERE id=$1", [made.id]);
    await runSuggestion(app, A, made.id, w);
    expect(w.runs).toBe(0);
    expect(await row(made.id)).toMatchObject({ status: "failed", outcome_unknown: false, dispatched_at: null, last_error: SREASON.changedEarly });
    expect(await charges("suggestion_spend_entries", "suggestion_id", made.id)).toEqual([0]);
  });

  it("a cut-off job that was marked is counted at the estimate; one that was never sent is free; a repeat changes nothing", async () => {
    const w = new SimulatedShotWriter();
    const mk = async (marked: boolean) => {
      const film = await sceneFilm();
      const made = await withTenant(app, A, (c) => startSuggestion(c, A, OWN, film, { key: key() }, w));
      await owner.query(`UPDATE shot_suggestions SET status='running', created_at=now() - interval '20 minutes', dispatched_at=${marked ? "now()" : "NULL"} WHERE id=$1`, [made.id]);
      return made.id;
    };
    const sent = await mk(true), unsent = await mk(false);
    await withTenant(app, A, (c) => sweepStaleSuggestions(c));
    expect(await row(sent)).toMatchObject({ status: "failed", outcome_unknown: true, last_error: SREASON.staleSent });
    expect(await row(unsent)).toMatchObject({ status: "failed", outcome_unknown: false, last_error: SREASON.stale });
    expect(await charges("suggestion_spend_entries", "suggestion_id", sent)).toEqual([(await row(sent)).quote]);
    expect(await charges("suggestion_spend_entries", "suggestion_id", unsent)).toEqual([0]);
    expect(await withTenant(app, A, (c) => sweepStaleSuggestions(c))).toBe(0);
    expect(await charges("suggestion_spend_entries", "suggestion_id", sent)).toHaveLength(1);
  });

  it("after an unknown outcome the ceiling shows the estimate as spent and a new job can start", async () => {
    const before = await spend();
    const { row: r } = await go("lose_result");
    expect((await spend()).available).toBe(before.available - r.quote);
    expect((await go("succeed")).row.status).toBe("succeeded");
  });

  it("no failure sentence contains a scene's text", async () => {
    for (const sc of ["lose_result", "always_fail", "malformed"] as SuggestScenario[]) expect((await go(sc)).row.last_error).not.toContain(SECRET);
    for (const r of Object.values(SREASON)) expect(r).not.toContain(SECRET);
  });
});
