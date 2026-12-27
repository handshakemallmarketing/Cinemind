import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { withTenant } from "../../../packages/db/src/withTenant";
import { buildServer } from "../src/server";
import { exposure, reserve } from "../src/gateway/budget";
import { startDraft, runDraft, REASON } from "../src/drafting/runner";
import { SimulatedWriter } from "../src/drafting/provider";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>;
let A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", ED = "00000000-0000-0000-0000-0000000000a2", DIR = "00000000-0000-0000-0000-0000000000a3", ED2 = "00000000-0000-0000-0000-0000000000a4", OB = "00000000-0000-0000-0000-0000000000b1";
const auth = (t: string, p: string) => ({ authorization: `Bearer test:${t}:${p}` });
const SECRET = "ZEBRA-SECRET-LINE";
const SCRIPT = `INT. KITCHEN - DAY\nAma stirs a pot. ${SECRET}\nEXT. YARD - NIGHT\nKofi waits.`;
let n = 0;
const key = () => `draft-key-${++n}-${Math.random().toString(36).slice(2, 8)}`;

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES ('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner'),($1,$3,'editor'),($1,$4,'director'),($1,$5,'editor'),($6,$7,'owner')", [A, OWN, ED, DIR, ED2, B, OB]);
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 100000000)", [A]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

const call = (method: "GET" | "POST" | "PUT", url: string, who: string, payload?: unknown, headers: Record<string, string> = {}, t = A) =>
  srv.inject({ method, url, headers: { ...auth(t, who), ...headers }, payload: payload as never });
async function film(script: string | null = SCRIPT) {
  const p = (await call("POST", "/v1/projects", OWN, { brief: "a short film" })).json() as { id: string };
  if (script !== null) expect((await call("POST", `/v1/projects/${p.id}/scripts`, OWN, { content: script, base_revision: 0 })).statusCode).toBe(201);
  return p.id;
}
const switchOn = (on = true) => call("POST", "/v1/features/screenplay-drafting", OWN, { on });
const draft = (id: string, who = OWN, extra: Record<string, unknown> = {}, k = key()) => call("POST", `/v1/projects/${id}/screenplay/drafts`, who, extra, { "idempotency-key": k });
const count = async (sql: string, args: unknown[] = []) => Number((await owner.query(sql, args)).rows[0].n);
const spend = () => withTenant(app, A, (c) => exposure(c));

describe("screenplay drafting", () => {
  it("is off until an owner switches it on, and the server refuses a draft meanwhile", async () => {
    const id = await film();
    expect((await call("GET", `/v1/projects/${id}/screenplay/drafting`, OWN)).json().enabled).toBe(false);
    const r = await draft(id);
    expect(r.statusCode).toBe(403);
    expect(r.json().code).toBe("DRAFTING_OFF");
    expect(await count("SELECT count(*) n FROM screenplay_drafts WHERE project_id=$1", [id])).toBe(0);
    expect((await switchOn()).statusCode).toBe(200);
    expect((await draft(id)).statusCode).toBe(201);
  });

  it("only an owner can switch it", async () => {
    expect((await call("POST", "/v1/features/screenplay-drafting", ED, { on: false })).statusCode).toBe(403);
    expect((await call("POST", "/v1/features/screenplay-drafting", DIR, { on: false })).statusCode).toBe(403);
    expect((await call("POST", "/v1/features/screenplay-drafting", OWN, { on: "yes" })).statusCode).toBe(422);
  });

  it("a director cannot draft; an owner and an editor can", async () => {
    await switchOn();
    expect((await draft(await film(), DIR)).statusCode).toBe(403);
    expect((await draft(await film(), OWN)).statusCode).toBe(201);
    expect((await draft(await film(), ED)).statusCode).toBe(201);
  });

  it("an editor on another film cannot draft here", async () => {
    await switchOn();
    const id = await film();
    expect((await call("PUT", `/v1/members/${ED2}/project-access`, OWN, { scope: "assigned", project_ids: [] })).statusCode).toBe(200);
    expect((await draft(id, ED2)).statusCode).toBe(404);
  });

  it("ceiling 0 gives a plain refusal and no job runs", async () => {
    await switchOn();
    const id = await film();
    await owner.query("UPDATE spend_ceilings SET ceiling_micros=0 WHERE tenant_id=$1", [A]);
    try {
      const r = await draft(id);
      expect(r.statusCode).toBe(409);
      expect(r.json().code).toBe("BUDGET_EXCEEDED");
      expect(await count("SELECT count(*) n FROM screenplay_drafts WHERE project_id=$1", [id])).toBe(0);
      expect(await count("SELECT count(*) n FROM screenplay_revisions WHERE project_id=$1", [id])).toBe(0);
    } finally { await owner.query("UPDATE spend_ceilings SET ceiling_micros=100000000 WHERE tenant_id=$1", [A]); }
  });

  it("a repeated request with one Idempotency-Key makes one job, one reservation and one revision", async () => {
    await switchOn();
    const id = await film(), k = key();
    const a = await draft(id, OWN, {}, k), b = await draft(id, OWN, {}, k);
    expect(a.statusCode).toBe(201); expect(b.statusCode).toBe(200);
    expect(b.json().id).toBe(a.json().id);
    expect(await count("SELECT count(*) n FROM screenplay_drafts WHERE project_id=$1", [id])).toBe(1);
    expect(await count("SELECT count(*) n FROM draft_spend_entries d JOIN screenplay_drafts s ON s.id=d.draft_id WHERE s.project_id=$1 AND d.kind='reservation'", [id])).toBe(1);
    expect(await count("SELECT count(*) n FROM screenplay_revisions WHERE project_id=$1", [id])).toBe(1);
    const other = await film();
    expect((await draft(other, OWN, {}, k)).statusCode).toBe(409);
  });

  it("an empty script is refused with no job", async () => {
    await switchOn();
    const none = await film(null);
    const r = await draft(none);
    expect(r.statusCode).toBe(422);
    expect(r.json().code).toBe("SCRIPT_EMPTY");
    expect(await count("SELECT count(*) n FROM screenplay_drafts WHERE project_id=$1", [none])).toBe(0);
  });

  it("a film that already has scenes is refused and its scenes stay; a film whose scenes were all removed is allowed", async () => {
    await switchOn();
    const id = await film();
    expect((await call("POST", `/v1/projects/${id}/screenplay/revisions`, OWN, { base_revision: 0, scenes: [{ heading: "MINE" }] })).statusCode).toBe(201);
    const r = await draft(id);
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe("SCREENPLAY_HAS_SCENES");
    expect(await count("SELECT count(*) n FROM screenplay_drafts WHERE project_id=$1", [id])).toBe(0);
    const g = (await call("GET", `/v1/projects/${id}/screenplay`, OWN)).json();
    expect(JSON.stringify(g)).toContain("MINE");
    expect((await call("POST", `/v1/projects/${id}/screenplay/revisions`, OWN, { base_revision: 1, scenes: [] })).statusCode).toBe(201);
    expect((await draft(id)).statusCode).toBe(201);
  });

  it("a successful draft charges its quote and marks the revision ai_draft with where it came from", async () => {
    await switchOn();
    const id = await film();
    const before = await spend();
    const r = (await draft(id)).json();
    expect(r.status).toBe("succeeded");
    const d = (await owner.query("SELECT * FROM screenplay_drafts WHERE id=$1", [r.id])).rows[0];
    expect((await spend()).committed - before.committed).toBe(Number(d.quote_micros));
    const rev = (await owner.query("SELECT source, source_meta FROM screenplay_revisions WHERE id=$1", [d.result_revision_id])).rows[0];
    expect(rev.source).toBe("ai_draft");
    const sv = (await owner.query("SELECT id FROM script_versions WHERE tenant_id=$1 AND hash IS NOT NULL ORDER BY created_at DESC LIMIT 1", [A])).rows[0].id;
    expect(rev.source_meta).toMatchObject({ provider: "simulated_writer", simulated: true, instruction_version: "screenplay-draft-v1", draft_id: r.id, script_version_id: d.script_version_id });
    expect(sv).toBeTruthy();
  });

  it("bad writer output saves nothing, says the estimate was counted, and shows no text in the error", async () => {
    await switchOn();
    for (const scenario of ["malformed", "too_big", "zero_scenes"]) {
      const id = await film();
      const before = await spend();
      const r = (await draft(id, OWN, { scenario })).json();
      expect(r.status, scenario).toBe("failed");
      expect(r.last_error).toMatch(/not a usable screenplay/);
      expect(r.last_error).toMatch(/counted as spent/);
      expect(r.last_error).not.toContain(SECRET);
      expect(await count("SELECT count(*) n FROM screenplay_revisions WHERE project_id=$1", [id])).toBe(0);
      const after = await spend();
      expect(after.reserved, scenario).toBe(before.reserved);
      // The writer did answer, so the estimate is counted, once.
      expect(after.committed, scenario).toBe(before.committed + r.quote_micros);
    }
  });

  it("a writer that fails once is tried again and charged once; one that always fails costs nothing", async () => {
    await switchOn();
    const a = await film(), b = await film();
    const before = await spend();
    const once = (await draft(a, OWN, { scenario: "fail_once" })).json();
    expect(once.status).toBe("succeeded");
    expect(Number((await owner.query("SELECT attempts FROM screenplay_drafts WHERE id=$1", [once.id])).rows[0].attempts)).toBe(2);
    const mid = await spend();
    const bad = (await draft(b, OWN, { scenario: "always_fail" })).json();
    expect(bad.status).toBe("failed");
    expect(bad.last_error).toMatch(/could not be reached/);
    const end = await spend();
    expect(end.committed).toBe(mid.committed);
    expect(mid.committed).toBeGreaterThan(before.committed);
    expect(end.reserved).toBe(before.reserved);
    // A lost answer is never sent again: the estimate is counted and the person is told.
    const lost = (await draft(await film(), OWN, { scenario: "lose_result" })).json();
    expect(lost).toMatchObject({ status: "failed", outcome_unknown: true });
    expect(lost.last_error).toBe(REASON.unknown);
  });

  it("a screenplay changed during the draft fails the draft and saves nothing, but counts the estimate", async () => {
    await switchOn();
    const id = await film();
    const before = await spend();
    const writer = new SimulatedWriter();
    const real = writer.write.bind(writer);
    writer.write = async (...a: Parameters<typeof real>) => {
      // A person saves their own screenplay while the writer is busy.
      expect((await call("POST", `/v1/projects/${id}/screenplay/revisions`, OWN, { base_revision: 0, scenes: [{ heading: "HAND WRITTEN" }] })).statusCode).toBe(201);
      return real(...a);
    };
    const made = await withTenant(app, A, (c) => startDraft(c, A, OWN, id, { key: key() }, writer));
    await runDraft(app, A, made.id, writer);
    const d = (await owner.query("SELECT status, last_error, result_revision_id FROM screenplay_drafts WHERE id=$1", [made.id])).rows[0];
    expect(d.status).toBe("failed");
    expect(d.last_error).toMatch(/changed while drafting/);
    expect(d.result_revision_id).toBeNull();
    const revs = (await owner.query("SELECT source FROM screenplay_revisions WHERE project_id=$1", [id])).rows;
    expect(revs).toEqual([{ source: "manual" }]);
    const after = await spend();
    expect(after.committed).toBe(before.committed + Number((await owner.query("SELECT quote_micros FROM screenplay_drafts WHERE id=$1", [made.id])).rows[0].quote_micros));
    expect(after.reserved).toBe(before.reserved);
  });

  it("no response, log line or error contains the script text", async () => {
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
        const r = await draft(id, OWN, { scenario });
        bodies.push(r.body);
        const g = await call("GET", `/v1/screenplay/drafts/${r.json().id}`, OWN);
        bodies.push(g.body);
      }
      bodies.push((await call("GET", `/v1/projects/${ok}/screenplay/drafting`, OWN)).body);
      bodies.push((await draft(await film(null))).body);
    } finally { process.stdout.write = orig.out as never; process.stderr.write = orig.err as never; for (const [l, f] of saved) console[l] = f as never; }
    expect(bodies.join("\n")).not.toContain(SECRET);
    expect(seen.join("\n")).not.toContain(SECRET);
    expect((await owner.query("SELECT last_error FROM screenplay_drafts WHERE last_error IS NOT NULL")).rows.map((r) => r.last_error).join("\n")).not.toContain(SECRET);
  });

  it("the drafting panel's information says what is sent, that the writer is simulated, the cost and the ceiling", async () => {
    await switchOn();
    const id = await film();
    const g = (await call("GET", `/v1/projects/${id}/screenplay/drafting`, OWN)).json();
    expect(g).toMatchObject({ enabled: true, can_draft: true, can_switch: true, provider: "simulated_writer", simulated: true, has_scenes: false, script_revision: 1 });
    expect(g.sends).toEqual(["script_text", "instruction", "screenplay_shape"]);
    expect(g.quote_micros).toBeGreaterThan(0);
    expect(g.ceiling_available_micros).toBeGreaterThan(0);
    expect((await call("GET", `/v1/projects/${id}/screenplay/drafting`, DIR)).json().can_draft).toBe(false);
    expect((await call("GET", `/v1/projects/${id}/screenplay/drafting`, ED)).json().can_switch).toBe(false);
  });

  it("another company's draft is not found", async () => {
    await switchOn();
    const d = (await draft(await film())).json();
    expect((await call("GET", `/v1/screenplay/drafts/${d.id}`, OB, undefined, {}, B)).statusCode).toBe(404);
    expect((await call("POST", `/v1/screenplay/drafts/${d.id}/cancel`, OB, {}, {}, B)).statusCode).toBe(404);
  });

  it("cancelling a queued draft releases its reservation; a finished one cannot be cancelled", async () => {
    await switchOn();
    const id = await film();
    const before = await spend();
    const writer = new SimulatedWriter();
    const made = await withTenant(app, A, (c) => startDraft(c, A, OWN, id, { key: key() }, writer));
    expect((await spend()).reserved).toBeGreaterThan(before.reserved);
    const c1 = await call("POST", `/v1/screenplay/drafts/${made.id}/cancel`, OWN, {});
    expect(c1.statusCode).toBe(200);
    expect((await spend()).reserved).toBe(before.reserved);
    expect((await call("POST", `/v1/screenplay/drafts/${made.id}/cancel`, OWN, {})).statusCode).toBe(409);
    const done = (await draft(await film())).json();
    expect((await call("POST", `/v1/screenplay/drafts/${done.id}/cancel`, OWN, {})).statusCode).toBe(409);
    void reserve;
  });
});

describe("a draft that was cut off", () => {
  const stale = (id: string, minutes = 30) => owner.query("UPDATE screenplay_drafts SET status='running', created_at = now() - make_interval(mins => $2) WHERE id=$1", [id, minutes]);
  const row = async (id: string) => (await owner.query("SELECT status, last_error, finished_at FROM screenplay_drafts WHERE id=$1", [id])).rows[0];

  it("is stopped and its reserved spend given back the next time anyone starts a draft", async () => {
    await switchOn();
    const before = await spend();
    const f0 = await film();
    const made = await withTenant(app, A, (c) => startDraft(c, A, OWN, f0, { key: key() }, new SimulatedWriter()));
    await stale(made.id);
    expect((await spend()).reserved).toBeGreaterThan(before.reserved);
    expect((await draft(await film())).statusCode).toBe(201);
    const r = await row(made.id);
    expect(r.status).toBe("failed");
    expect(r.last_error).toBe(REASON.stale);
    expect(r.finished_at).not.toBeNull();
    // Only the new, finished draft's charge remains: the stopped one cost nothing.
    expect((await spend()).reserved).toBe(before.reserved);
    expect(await count("SELECT count(*) n FROM draft_spend_entries WHERE draft_id=$1 AND kind='charge' AND amount_micros>0", [made.id])).toBe(0);
  });

  it("is also stopped when someone only looks at the drafting box, so the figure shown is right", async () => {
    await switchOn();
    const f = await film();
    const made = await withTenant(app, A, (c) => startDraft(c, A, OWN, f, { key: key() }, new SimulatedWriter()));
    await stale(made.id);
    const held = (await spend()).reserved;
    await call("GET", `/v1/projects/${f}/screenplay/drafting`, OWN);
    expect((await row(made.id)).status).toBe("failed");
    expect((await spend()).reserved).toBeLessThan(held);
  });

  it("leaves a draft that is still recent alone", async () => {
    await switchOn();
    const f0 = await film();
    const made = await withTenant(app, A, (c) => startDraft(c, A, OWN, f0, { key: key() }, new SimulatedWriter()));
    await stale(made.id, 2);
    await draft(await film());
    expect((await row(made.id)).status).toBe("running");
  });

  it("saves nothing if the writer answers after the draft was stopped, and the estimate is counted once because it had been sent", async () => {
    await switchOn();
    const f = await film();
    let answer!: () => void;
    const slow = new SimulatedWriter();
    const real = slow.write.bind(slow);
    slow.write = async (...a: Parameters<typeof real>) => { await new Promise<void>((res) => { answer = res; }); return real(...a); };
    const made = await withTenant(app, A, (c) => startDraft(c, A, OWN, f, { key: key() }, slow));
    const running = runDraft(app, A, made.id, slow);
    for (let i = 0; i < 50 && !answer; i++) await new Promise((r) => setTimeout(r, 20));
    await stale(made.id);
    await draft(await film());
    expect((await row(made.id)).status).toBe("failed");
    answer();
    await running;
    expect((await row(made.id)).status).toBe("failed");
    expect((await row(made.id)).last_error).toBe(REASON.staleSent);
    expect(await count("SELECT count(*) n FROM screenplay_revisions WHERE project_id=$1", [f])).toBe(0);
    expect(await count("SELECT count(*) n FROM draft_spend_entries WHERE draft_id=$1 AND kind='charge' AND amount_micros>0", [made.id])).toBe(1);
  });
});

