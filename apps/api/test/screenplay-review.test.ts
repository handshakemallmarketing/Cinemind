import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";

// "I have checked every scene": a person says an AI draft or a pasted screenplay has been read. Saving edits never says it for them.
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", ED = "00000000-0000-0000-0000-0000000000a2", ED2 = "00000000-0000-0000-0000-0000000000a5", DIR = "00000000-0000-0000-0000-0000000000a3", OB = "00000000-0000-0000-0000-0000000000b1";
const call = (m: "GET" | "POST", url: string, who = OWN, payload?: unknown, t = A) => srv.inject({ method: m, url, headers: { authorization: `Bearer test:${t}:${who}` }, payload: payload as never });
const SCENES = [{ heading: "INT. KITCHEN - DAY", beats: [{ purpose: "Ama cooks", action: "Ama stirs a pot." }] }];
beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES($1,$2,'owner','all'),($1,$3,'editor','assigned'),($1,$4,'director','all'),($1,$5,'editor','all'),($6,$7,'owner','all')", [A, OWN, ED, DIR, ED2, B, OB]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

const film = async () => (await call("POST", "/v1/projects", OWN, { brief: "review" })).json().id as string;
const pasted = async () => { const id = await film(); expect((await call("POST", `/v1/projects/${id}/screenplay/import`, OWN, { text: JSON.stringify({ scenes: SCENES }) })).statusCode).toBe(201); return id; };
const get = async (id: string, who = OWN) => (await call("GET", `/v1/projects/${id}/screenplay`, who)).json();
const review = (id: string, who = OWN, t = A) => call("POST", `/v1/projects/${id}/screenplay/review`, who, {}, t);
const edit = async (id: string) => {
  const cur = await get(id);
  return call("POST", `/v1/projects/${id}/screenplay/revisions`, OWN, { base_revision: cur.revision, scenes: cur.scenes.map((s: { id: string; beats: { id: string; purpose: string; action?: string }[] }) => ({ id: s.id, heading: `INT. KITCHEN - NIGHT ${cur.revision}`, beats: s.beats.map((b) => ({ id: b.id, purpose: b.purpose, action: b.action })) })) });
};
const count = async (sql: string, args: unknown[] = []) => Number((await owner.query(sql, args)).rows[0].n);

describe("reviewing a draft or pasted screenplay", () => {
  it("a pasted screenplay starts not reviewed, and a person can say they checked it", async () => {
    const id = await pasted();
    expect((await get(id)).provenance).toMatchObject({ source: "imported", revision_no: 1, reviewed: false, reviewed_at: null, can_review: true });
    const r = await review(id);
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ source: "imported", reviewed: true, reviewed_by_you: true });
    expect((await get(id)).provenance).toMatchObject({ reviewed: true, reviewed_by_you: true });
  });

  it("saving an edit never counts as a review: the mark stays after any number of saves", async () => {
    const id = await pasted();
    expect((await edit(id)).statusCode).toBe(201);
    expect((await edit(id)).statusCode).toBe(201);
    const s = await get(id);
    expect(s.source).toBe("manual"); // the latest revision was typed by a person
    expect(s.provenance).toMatchObject({ source: "imported", revision_no: 1, reviewed: false });
    expect(await count("SELECT count(*) n FROM screenplay_reviews WHERE project_id=$1", [id])).toBe(0);
  });

  it("a review stays after later edits, and pressing again changes nothing", async () => {
    const id = await pasted();
    const first = (await review(id)).json();
    expect((await edit(id)).statusCode).toBe(201);
    const again = await review(id);
    expect(again.statusCode).toBe(200);
    expect(again.json().reviewed_at).toBe(first.reviewed_at);
    expect((await get(id)).provenance).toMatchObject({ reviewed: true });
    expect(await count("SELECT count(*) n FROM screenplay_reviews WHERE project_id=$1", [id])).toBe(1);
  });

  it("works for an AI draft too", async () => {
    await owner.query("INSERT INTO tenant_features(tenant_id, screenplay_drafting) VALUES ($1,true) ON CONFLICT (tenant_id) DO UPDATE SET screenplay_drafting=true", [A]);
    await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 100000000) ON CONFLICT (tenant_id) DO UPDATE SET ceiling_micros=excluded.ceiling_micros", [A]);
    const id = await film();
    expect((await call("POST", `/v1/projects/${id}/scripts`, OWN, { content: "INT. KITCHEN - DAY\nAma stirs a pot.", base_revision: 0 })).statusCode).toBe(201);
    const d = await srv.inject({ method: "POST", url: `/v1/projects/${id}/screenplay/drafts`, headers: { authorization: `Bearer test:${A}:${OWN}`, "idempotency-key": "review-draft-key-1" }, payload: {} });
    expect(d.json().status).toBe("succeeded");
    expect((await get(id)).provenance).toMatchObject({ source: "ai_draft", reviewed: false });
    expect((await review(id)).json()).toMatchObject({ source: "ai_draft", reviewed: true });
  });

  it("a screenplay a person wrote has nothing to review", async () => {
    const id = await film();
    expect((await call("POST", `/v1/projects/${id}/screenplay/revisions`, OWN, { base_revision: 0, scenes: SCENES })).statusCode).toBe(201);
    expect((await get(id)).provenance).toBeNull();
    const r = await review(id);
    expect(r.statusCode).toBe(409);
    expect(r.json().code).toBe("NOTHING_TO_REVIEW");
  });

  it("an owner or any editor on the film may review, a director may not, and strangers cannot see the film", async () => {
    const id = await pasted();
    expect((await get(id, DIR)).provenance.can_review).toBe(false);
    expect((await review(id, DIR)).statusCode).toBe(403);
    expect((await review(id, ED)).statusCode).toBe(404); // an editor not assigned to this film
    expect((await review(id, OB, B)).statusCode).toBe(404);
    expect(await count("SELECT count(*) n FROM screenplay_reviews WHERE project_id=$1", [id])).toBe(0);
    expect((await review(id, ED2)).statusCode).toBe(200);
    expect((await get(id, OWN)).provenance).toMatchObject({ reviewed: true, reviewed_by_you: false });
  });

  it("approves nothing and adds no revision", async () => {
    const id = await pasted();
    const before = await count("SELECT count(*) n FROM screenplay_revisions WHERE project_id=$1", [id]);
    await review(id);
    expect(await count("SELECT count(*) n FROM screenplay_revisions WHERE project_id=$1", [id])).toBe(before);
    expect(await count("SELECT count(*) n FROM approvals")).toBe(0);
  });

  it("another company cannot see a review", async () => {
    const id = await pasted();
    await review(id);
    expect((await app.query("SELECT 1")).rowCount).toBe(1);
    const c = await app.connect();
    try { await c.query("BEGIN"); await c.query("SELECT set_config('app.tenant_id', $1, true)", [B]); expect((await c.query("SELECT 1 FROM screenplay_reviews")).rowCount).toBe(0); await c.query("ROLLBACK"); } finally { c.release(); }
  });
});
