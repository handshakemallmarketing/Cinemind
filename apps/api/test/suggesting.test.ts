import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { withTenant } from "../../../packages/db/src/withTenant";
import { buildServer } from "../src/server";
import { exposure } from "../src/gateway/budget";
import { startSuggestion, runSuggestion, REASON } from "../src/suggesting/runner";
import { SimulatedShotWriter } from "../src/suggesting/provider";
import { insertShot } from "../src/routes/shots";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", ED = "00000000-0000-0000-0000-0000000000a2", DIR = "00000000-0000-0000-0000-0000000000a3", OB = "00000000-0000-0000-0000-0000000000b1";
const SECRET = "ZEBRA-SECRET-LINE";
const SCENES = [
  { heading: "INT. KITCHEN - DAY", beats: [{ purpose: "Ama cooks", action: `Ama stirs a pot. ${SECRET}` }, { purpose: "Kofi arrives", action: "Kofi waits at the door." }] },
  { heading: "EXT. YARD - NIGHT", beats: [{ purpose: "A quiet moment" }] },
];
let n = 0;
const key = () => `sugg-key-${++n}-${Math.random().toString(36).slice(2, 8)}`;
const call = (m: "GET" | "POST", url: string, who = OWN, payload?: unknown, headers: Record<string, string> = {}, t = A) =>
  srv.inject({ method: m, url, headers: { authorization: `Bearer test:${t}:${who}`, ...headers }, payload: payload as never });
const count = async (sql: string, args: unknown[] = []) => Number((await owner.query(sql, args)).rows[0].n);
const spend = () => withTenant(app, A, (c) => exposure(c));
const ceiling = (v: number) => owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1,$2) ON CONFLICT (tenant_id) DO UPDATE SET ceiling_micros=excluded.ceiling_micros", [A, v]);
const switchOn = (on = true, who = OWN) => call("POST", "/v1/features/shot-suggestions", who, { on });

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES ($1,$2,'owner','all'),($1,$3,'editor','assigned'),($1,$4,'director','all'),($5,$6,'owner','all')", [A, OWN, ED, DIR, B, OB]);
  await ceiling(100_000_000);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

async function film(scenes: object[] = SCENES) {
  const id = (await call("POST", "/v1/projects", OWN, { brief: "suggest" })).json().id as string;
  if (scenes.length) expect((await call("POST", `/v1/projects/${id}/screenplay/revisions`, OWN, { base_revision: 0, scenes })).statusCode).toBe(201);
  return id;
}
const board = async (id: string) => (await call("GET", `/v1/projects/${id}/shots`)).json().shots as { shot_id: string; scene_id: string; duration_frames: number; suggested: boolean }[];
const sceneIds = async (id: string) => (await call("GET", `/v1/projects/${id}/screenplay`)).json().scenes.map((s: { scene_id: string }) => s.scene_id) as string[];
const suggest = (id: string, who = OWN, extra: Record<string, unknown> = {}, k = key()) => call("POST", `/v1/projects/${id}/shots/suggestions`, who, extra, { "idempotency-key": k });
const handShot = (sceneId: string) => call("POST", `/v1/scenes/${sceneId}/shots`, OWN, { duration_frames: 48 });
const instructions = async (id: string) => (await owner.query("SELECT sv.instructions FROM shot_versions sv JOIN shots sh ON sh.tenant_id=sv.tenant_id AND sh.id=sv.shot_id JOIN scenes sc ON sc.tenant_id=sh.tenant_id AND sc.id=sh.scene_id WHERE sc.project_id=$1 ORDER BY sc.position, sh.position", [id])).rows.map((r) => r.instructions as string);

describe("suggested shots", () => {
  it("is off until an owner switches it on, and the server refuses a suggestion meanwhile", async () => {
    const id = await film();
    expect((await call("GET", `/v1/projects/${id}/shots/suggesting`)).json().enabled).toBe(false);
    const r = await suggest(id);
    expect(r.statusCode).toBe(403);
    expect(r.json().code).toBe("SUGGESTING_OFF");
    expect(await count("SELECT count(*) n FROM shot_suggestions WHERE project_id=$1", [id])).toBe(0);
    expect((await switchOn()).statusCode).toBe(200);
    expect((await suggest(id)).statusCode).toBe(201);
  });

  it("only an owner can switch it, and the switch needs a yes or no", async () => {
    expect((await switchOn(true, ED)).statusCode).toBe(403);
    expect((await switchOn(true, DIR)).statusCode).toBe(403);
    expect((await call("POST", "/v1/features/shot-suggestions", OWN, { on: "yes" })).statusCode).toBe(422);
    expect((await switchOn(true)).json()).toEqual({ enabled: true });
  });

  it("shows what is sent, the simulated writer, the quote and the ceiling before anything happens", async () => {
    await switchOn();
    const id = await film();
    const info = (await call("GET", `/v1/projects/${id}/shots/suggesting`)).json();
    expect(info).toMatchObject({ enabled: true, can_suggest: true, can_switch: true, provider: "simulated_writer", simulated: true, sends: ["scenes", "instruction", "shot_shape"], scene_count: 2, blocked_reason: null });
    expect(info.quote_micros).toBeGreaterThan(0);
    expect(info.ceiling_available_micros).toBeGreaterThan(0);
    expect(await count("SELECT count(*) n FROM shot_suggestions WHERE project_id=$1", [id])).toBe(0);
  });

  it("creates one shot per beat with the framing in the note, marks them suggested, links them, and charges the quote once", async () => {
    await switchOn();
    const id = await film();
    const before = await spend();
    const r = await suggest(id);
    expect(r.statusCode).toBe(201);
    expect(r.json()).toMatchObject({ status: "succeeded", simulated: true, shots_added: 3 });
    const shots = await board(id);
    expect(shots).toHaveLength(3);
    expect(shots.every((s) => s.suggested && s.duration_frames === 120)).toBe(true);
    const notes = await instructions(id);
    expect(notes[0]).toMatch(/^[A-Z][a-z ]+, [a-z ]+, [a-z ]+\. Ama stirs a pot\./);
    expect(await count("SELECT count(*) n FROM suggested_shots WHERE suggestion_id=$1", [r.json().id])).toBe(3);
    const after = await spend();
    expect(after.committed - before.committed).toBe(r.json().quote_micros);
    expect(after.reserved).toBe(before.reserved);
    expect(await count("SELECT count(*) n FROM suggestion_spend_entries WHERE suggestion_id=$1 AND kind='charge'", [r.json().id])).toBe(1);
  });

  it("with the ceiling at zero refuses, writes nothing and reserves nothing", async () => {
    await switchOn();
    const id = await film();
    await ceiling(0);
    try {
      const r = await suggest(id);
      expect(r.statusCode).toBe(409);
      expect(r.json().code).toBe("BUDGET_EXCEEDED");
      expect(await count("SELECT count(*) n FROM shot_suggestions WHERE project_id=$1", [id])).toBe(0);
      expect(await board(id)).toHaveLength(0);
    } finally { await ceiling(100_000_000); }
  });

  it("sends only the scenes that have no shots, and never touches the others", async () => {
    await switchOn();
    const id = await film();
    const [first] = await sceneIds(id);
    expect((await handShot(first!)).statusCode).toBe(201);
    const info = (await call("GET", `/v1/projects/${id}/shots/suggesting`)).json();
    expect(info.scene_count).toBe(1);
    const r = await suggest(id);
    expect(r.json().shots_added).toBe(1);
    const shots = await board(id);
    expect(shots.filter((s) => s.scene_id === first)).toHaveLength(1);
    expect(shots.filter((s) => s.scene_id === first)[0]!.suggested).toBe(false);
    const sent = (await owner.query("SELECT scene_ids FROM shot_suggestions WHERE id=$1", [r.json().id])).rows[0].scene_ids as string[];
    expect(sent).toHaveLength(1);
    expect(sent).not.toContain(first);
  });

  it("refuses before quoting when there is nothing to suggest for, and reserves nothing", async () => {
    await switchOn();
    const none = await film([]);
    const r0 = await suggest(none);
    expect(r0.statusCode).toBe(409);
    expect(r0.json().code).toBe("NOTHING_TO_SUGGEST");
    const id = await film();
    expect((await call("POST", `/v1/projects/${id}/shots/starter`, OWN, {})).statusCode).toBe(201);
    const r1 = await suggest(id);
    expect(r1.statusCode).toBe(409);
    expect(r1.json().code).toBe("NOTHING_TO_SUGGEST");
    expect((await call("GET", `/v1/projects/${id}/shots/suggesting`)).json().blocked_reason).toMatch(/already has shots|no scenes/i);
    expect(await count("SELECT count(*) n FROM shot_suggestions WHERE project_id IN ($1,$2)", [none, id])).toBe(0);
  });

  it("makes one job and one charge for the same key, and refuses the key for a different film", async () => {
    await switchOn();
    const id = await film(), other = await film();
    const k = key();
    const a = await suggest(id, OWN, {}, k);
    const b = await suggest(id, OWN, {}, k);
    expect(a.statusCode).toBe(201);
    expect(b.statusCode).toBe(200);
    expect(b.json().id).toBe(a.json().id);
    expect(await board(id)).toHaveLength(3);
    expect(await count("SELECT count(*) n FROM suggestion_spend_entries WHERE suggestion_id=$1 AND kind='charge'", [a.json().id])).toBe(1);
    const c = await suggest(other, OWN, {}, k);
    expect(c.statusCode).toBe(409);
    expect(c.json().code).toBe("IDEMPOTENCY_CONFLICT");
    expect((await call("POST", `/v1/projects/${id}/shots/suggestions`, OWN, {})).statusCode).toBe(422);
  });

  it("an answer that is not usable saves nothing and counts the estimate; a writer never reached charges nothing", async () => {
    await switchOn();
    for (const scenario of ["malformed", "too_big", "zero_shots", "always_fail"]) {
      const id = await film();
      const before = await spend();
      const r = await suggest(id, OWN, { scenario });
      expect(r.statusCode, scenario).toBe(201);
      expect(r.json().status, scenario).toBe("failed");
      // The writer answered (so the estimate is counted) except when it was never reached (so nothing is charged).
      expect(r.json().last_error, scenario).toMatch(scenario === "always_fail" ? /nothing was charged/ : /counted as spent/);
      expect(await board(id), scenario).toHaveLength(0);
      const after = await spend();
      expect(after.committed, scenario).toBe(before.committed + (scenario === "always_fail" ? 0 : Number(r.json().quote_micros)));
      expect(after.reserved, scenario).toBe(before.reserved);
    }
  });

  it("a writer that refuses once is tried again and charges once; one that loses its answer is never asked again", async () => {
    await switchOn();
    const id = await film();
    const r = await suggest(id, OWN, { scenario: "fail_once" });
    expect(r.json().status).toBe("succeeded");
    expect(r.json().attempts).toBe(2);
    expect(await count("SELECT count(*) n FROM suggestion_spend_entries WHERE suggestion_id=$1 AND kind='charge'", [r.json().id])).toBe(1);
    expect(await board(id)).toHaveLength(3);
    const lost = (await suggest(await film(), OWN, { scenario: "lose_result" })).json();
    expect(lost).toMatchObject({ status: "failed", attempts: 1, outcome_unknown: true });
    expect(lost.last_error).toBe(REASON.unknown);
  });

  it("a scene that gains a shot by hand while the writer works is skipped, never added to", async () => {
    await switchOn();
    const id = await film();
    const writer = new SimulatedShotWriter();
    const made = await withTenant(app, A, (c) => startSuggestion(c, A, OWN, id, { key: key() }, writer));
    const [first, second] = await sceneIds(id);
    expect((await handShot(first!)).statusCode).toBe(201);
    await runSuggestion(app, A, made.id, writer);
    const shots = await board(id);
    expect(shots.filter((s) => s.scene_id === first)).toHaveLength(1);
    expect(shots.filter((s) => s.scene_id === second)).toHaveLength(1);
    expect(shots.filter((s) => s.scene_id === first)[0]!.suggested).toBe(false);
  });

  it("if every scene gained shots meanwhile, nothing is saved but the estimate is counted because the writer was asked", async () => {
    await switchOn();
    const id = await film();
    const writer = new SimulatedShotWriter();
    const made = await withTenant(app, A, (c) => startSuggestion(c, A, OWN, id, { key: key() }, writer));
    for (const s of await sceneIds(id)) await handShot(s);
    await runSuggestion(app, A, made.id, writer);
    const row = (await owner.query("SELECT status, last_error FROM shot_suggestions WHERE id=$1", [made.id])).rows[0];
    expect(row.status).toBe("failed");
    expect(row.last_error).toBe(REASON.changed);
    expect(await count("SELECT count(*) n FROM suggested_shots WHERE suggestion_id=$1", [made.id])).toBe(0);
    expect(await count("SELECT count(*) n FROM suggestion_spend_entries WHERE suggestion_id=$1 AND kind='charge' AND amount_micros>0", [made.id])).toBe(1);
  });

  it("an edit to a suggested shot takes the mark off", async () => {
    await switchOn();
    const id = await film();
    await suggest(id);
    const s = (await board(id))[0]!;
    expect(s.suggested).toBe(true);
    expect((await call("POST", `/v1/shots/${s.shot_id}/versions`, OWN, { base_version: 1, duration_frames: 72, instructions: "Changed by a person." })).statusCode).toBe(201);
    const after = await board(id);
    expect(after.find((x) => x.shot_id === s.shot_id)!.suggested).toBe(false);
    expect(after.filter((x) => x.suggested)).toHaveLength(2);
  });

  it("a person who is not on the film, a director's switch, and another company are all refused", async () => {
    await switchOn();
    const id = await film();
    expect((await suggest(id, ED)).statusCode).toBe(404);
    expect((await call("GET", `/v1/projects/${id}/shots/suggesting`, ED)).statusCode).toBe(404);
    expect((await suggest(id, OB, {}, key())).statusCode).toBe(403); // not a member of this company at all
    expect((await call("POST", `/v1/projects/${id}/shots/suggestions`, OB, {}, { "idempotency-key": key() }, B)).statusCode).toBe(404);
    expect(await board(id)).toHaveLength(0);
    expect((await suggest(id, DIR)).statusCode).toBe(201);
  });

  it("can be cancelled before it starts, giving back what was reserved, and not afterwards", async () => {
    await switchOn();
    const id = await film();
    const before = await spend();
    const made = await withTenant(app, A, (c) => startSuggestion(c, A, OWN, id, { key: key() }, new SimulatedShotWriter()));
    expect((await spend()).reserved).toBeGreaterThan(before.reserved);
    const c1 = await call("POST", `/v1/shots/suggestions/${made.id}/cancel`);
    expect(c1.statusCode).toBe(200);
    expect(c1.json().status).toBe("cancelled");
    expect((await spend()).reserved).toBe(before.reserved);
    expect((await call("POST", `/v1/shots/suggestions/${made.id}/cancel`)).statusCode).toBe(409);
    expect((await call("GET", `/v1/shots/suggestions/${made.id}`, OB, undefined, {}, B)).statusCode).toBe(404);
  });

  it("starts no video job and creates no take", async () => {
    await switchOn();
    const id = await film();
    await suggest(id);
    expect(await count("SELECT count(*) n FROM gen_jobs")).toBe(0);
    expect(await count("SELECT count(*) n FROM takes")).toBe(0);
  });

  it("no response, log line or error contains the scene text", async () => {
    await switchOn();
    const seen: string[] = [];
    const orig = { out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr) };
    process.stdout.write = ((s: string | Uint8Array) => { seen.push(String(s)); return true; }) as never;
    process.stderr.write = ((s: string | Uint8Array) => { seen.push(String(s)); return true; }) as never;
    // Vitest collects console output itself before it reaches the stream, so the console is watched as well.
    const levels = ["log", "info", "warn", "error", "debug"] as const;
    const saved = levels.map((l) => [l, console[l]] as const);
    for (const l of levels) console[l] = ((...a: unknown[]) => { seen.push(a.map(String).join(" ")); }) as never;
    const bodies: string[] = [];
    try {
      const ok = await film(), bad = await film();
      for (const [id, scenario] of [[ok, "succeed"], [bad, "malformed"]] as const) {
        const r = await suggest(id, OWN, { scenario });
        bodies.push(r.body, (await call("GET", `/v1/shots/suggestions/${r.json().id}`)).body);
      }
      bodies.push((await call("GET", `/v1/projects/${ok}/shots/suggesting`)).body);
    } finally { process.stdout.write = orig.out as never; process.stderr.write = orig.err as never; for (const [l, f] of saved) console[l] = f as never; }
    // The saved shots do hold the person's own words; only responses about the job and the logs must not.
    expect(bodies.join("\n")).not.toContain(SECRET);
    expect(seen.join("\n")).not.toContain(SECRET);
    expect((await owner.query("SELECT last_error FROM shot_suggestions WHERE last_error IS NOT NULL")).rows.map((r) => r.last_error).join("\n")).not.toContain(SECRET);
  });
});

describe("a suggestion that was cut off", () => {
  const stale = (id: string) => owner.query("UPDATE shot_suggestions SET status='running', created_at = now() - interval '30 minutes' WHERE id=$1", [id]);
  const row = async (id: string) => (await owner.query("SELECT status, last_error, finished_at FROM shot_suggestions WHERE id=$1", [id])).rows[0];

  it("is stopped and its reserved spend given back the next time anyone starts one, or opens the Shots page panel", async () => {
    await switchOn();
    const f0 = await film(), f1 = await film();
    const before = await spend();
    const made = await withTenant(app, A, (c) => startSuggestion(c, A, OWN, f0, { key: key() }, new SimulatedShotWriter()));
    await stale(made.id);
    expect((await spend()).reserved).toBeGreaterThan(before.reserved);
    await call("GET", `/v1/projects/${f1}/shots/suggesting`);
    const r = await row(made.id);
    expect(r.status).toBe("failed");
    expect(r.last_error).toBe(REASON.stale);
    expect(r.finished_at).not.toBeNull();
    expect((await spend()).reserved).toBe(before.reserved);
  });

  it("a late answer from the writer after the stop saves nothing; the estimate was counted once, when it was stopped as sent", async () => {
    await switchOn();
    const id = await film();
    const writer = new SimulatedShotWriter();
    const made = await withTenant(app, A, (c) => startSuggestion(c, A, OWN, id, { key: key() }, writer));
    // The writer is slow: while it answers, the job is stopped as cut off.
    const slow = { ...writer, id: writer.id, quote: (r: never) => writer.quote(r), lookup: (k: string) => writer.lookup(k), forget: (k: string) => writer.forget(k),
      write: async (...a: Parameters<SimulatedShotWriter["write"]>) => { const out = await writer.write(...a); await stale(made.id); await withTenant(app, A, (c) => c.query("SELECT 1")); await call("GET", `/v1/projects/${id}/shots/suggesting`); return out; } };
    await runSuggestion(app, A, made.id, slow as unknown as SimulatedShotWriter);
    expect((await row(made.id)).status).toBe("failed");
    expect(await board(id)).toHaveLength(0);
    expect((await row(made.id)).last_error).toBe(REASON.staleSent);
    expect(await count("SELECT count(*) n FROM suggestion_spend_entries WHERE suggestion_id=$1 AND kind='charge' AND amount_micros>0", [made.id])).toBe(1);
  });
});

describe("a shot added by hand at the very moment the suggestion is saved", () => {
  it("is waited for, and the scene is then skipped rather than added to", async () => {
    await switchOn();
    const id = await film();
    const writer = new SimulatedShotWriter();
    const made = await withTenant(app, A, (c) => startSuggestion(c, A, OWN, id, { key: key() }, writer));
    const [first, second] = await sceneIds(id);
    let handHeld!: () => void, release!: () => void;
    const held = new Promise<void>((r) => { handHeld = r; });
    const letGo = new Promise<void>((r) => { release = r; });
    // A person's shot is half-way in: inserted, holding the scene's lock, not yet committed.
    const hand = withTenant(app, A, async (c) => { await insertShot(c, A, OWN, first!, 48, "By hand."); handHeld(); await letGo; });
    await held;
    const run = runSuggestion(app, A, made.id, writer);
    await new Promise((r) => setTimeout(r, 400)); // the save is now waiting on the lock
    release();
    await hand; await run;
    const shots = await board(id);
    expect(shots.filter((x) => x.scene_id === first)).toHaveLength(1);
    expect(shots.filter((x) => x.scene_id === first)[0]!.suggested).toBe(false);
    expect(shots.filter((x) => x.scene_id === second)).toHaveLength(1);
  });
});
