import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { freshDb } from "../../../packages/db/test/helpers";
import { buildServer } from "../src/server";

let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>;
let A: string;
const OWN = "00000000-0000-0000-0000-0000000000a1", DIR = "00000000-0000-0000-0000-0000000000a3";
const SECRET = "ZEBRA-SECRET-LINE";
const SCRIPT = `INT. KITCHEN - DAY\nAma stirs a pot. ${SECRET}`;
const auth = (p: string) => ({ authorization: `Bearer test:${A}:${p}` });

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES ('A') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role) VALUES ($1,$2,'owner'),($1,$3,'director')", [A, OWN, DIR]);
  srv = await buildServer({ pool: app, allowTestSessions: true });
});
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

const call = (method: "GET" | "POST", url: string, who: string, payload?: unknown) => srv.inject({ method, url, headers: auth(who), payload: payload as never });
async function film(script: string | null = SCRIPT) {
  const p = (await call("POST", "/v1/projects", OWN, { brief: "a short film" })).json() as { id: string };
  if (script !== null) await call("POST", `/v1/projects/${p.id}/scripts`, OWN, { content: script, base_revision: 0 });
  return p.id;
}
const imp = (id: string, text: unknown, who = OWN) => call("POST", `/v1/projects/${id}/screenplay/import`, who, { text });
const GOOD = JSON.stringify({ scenes: [{ heading: "INT. KITCHEN - DAY", beats: [{ purpose: "Ama cooks", dialogue: [{ speaker: "AMA", text: "Soon." }] }] }] });

describe("copy a request, and paste a screenplay from elsewhere", () => {
  it("copy-a-request gives the script, the instruction and the shape, and records nothing sent anywhere", async () => {
    const id = await film();
    const r = await call("GET", `/v1/projects/${id}/screenplay/request-text`, OWN);
    expect(r.statusCode).toBe(200);
    const t = r.json().text as string;
    expect(t).toContain(SECRET); expect(t).toMatch(/Shape:/); expect(t).toMatch(/Reply with the screenplay structure only/);
    expect(Number((await owner.query("SELECT count(*) n FROM screenplay_drafts")).rows[0].n)).toBe(0);
    expect(Number((await owner.query("SELECT count(*) n FROM draft_spend_entries")).rows[0].n)).toBe(0);
    expect((await call("GET", `/v1/projects/${await film(null)}/screenplay/request-text`, OWN)).statusCode).toBe(422);
  });
  it("a pasted screenplay that fits is saved as imported, with fresh identities and without keeping the pasted text", async () => {
    const id = await film();
    const r = await imp(id, GOOD);
    expect(r.statusCode).toBe(201);
    expect(r.json().revision_no).toBe(1);
    const rev = (await owner.query("SELECT source, source_meta FROM screenplay_revisions WHERE project_id=$1", [id])).rows[0];
    expect(rev.source).toBe("imported");
    expect(JSON.stringify(rev.source_meta)).not.toContain("Soon.");
    const withIds = JSON.stringify({ scenes: [{ id: "11111111-1111-1111-1111-111111111111", heading: "H" }] });
    expect((await imp(await film(), withIds)).statusCode).toBe(201);
  });
  it("text that is not JSON, or does not fit the shape, saves nothing and lists what is wrong", async () => {
    const id = await film();
    const notJson = await imp(id, "INT. KITCHEN - DAY. Ama cooks.");
    expect(notJson.statusCode).toBe(422);
    expect(notJson.json().code).toBe("INVALID_SCREENPLAY");
    expect(notJson.json().problems[0].message).toMatch(/not valid JSON/);
    const bad = await imp(id, JSON.stringify({ scenes: [{ heading: "" }, { nope: 1 }] }));
    expect(bad.statusCode).toBe(422);
    expect(bad.json().problems.length).toBeGreaterThan(1);
    expect((await imp(id, JSON.stringify({ scenes: [] }))).statusCode).toBe(422);
    expect((await imp(id, 42)).statusCode).toBe(422);
    expect(Number((await owner.query("SELECT count(*) n FROM screenplay_revisions WHERE project_id=$1", [id])).rows[0].n)).toBe(0);
  });
  it("an import onto a film that already has scenes is refused", async () => {
    const id = await film();
    expect((await imp(id, GOOD)).statusCode).toBe(201);
    const again = await imp(id, GOOD);
    expect(again.statusCode).toBe(409);
    expect(again.json().code).toBe("SCREENPLAY_HAS_SCENES");
  });
  it("a director cannot import or copy a request", async () => {
    const id = await film();
    expect((await imp(id, GOOD, DIR)).statusCode).toBe(403);
    expect((await call("GET", `/v1/projects/${id}/screenplay/request-text`, DIR)).statusCode).toBe(403);
  });
  it("import text over the size limit is refused", async () => {
    const id = await film();
    const r = await imp(id, "x".repeat(600_001));
    expect(r.statusCode).toBe(422);
    expect(r.json().code).toBe("IMPORT_TOO_LONG");
  });
  it("reading the screenplay says where its latest revision came from", async () => {
    const id = await film();
    expect((await call("GET", `/v1/projects/${id}/screenplay`, OWN)).json().source).toBe("manual");
    await imp(id, GOOD);
    expect((await call("GET", `/v1/projects/${id}/screenplay`, OWN)).json().source).toBe("imported");
    const r = await call("POST", `/v1/projects/${id}/screenplay/revisions`, OWN, { base_revision: 1, scenes: [{ heading: "BY HAND" }] });
    expect(r.statusCode).toBe(201);
    expect((await call("GET", `/v1/projects/${id}/screenplay`, OWN)).json().source).toBe("manual");
  });
});
