import { afterAll, beforeAll, describe, expect, it } from "vitest";
import pg from "pg";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint } from "../../../packages/db/test/registry-fixture";
import { buildServer } from "../src/server";
import { FsStorage } from "../src/storage";
import { runNext } from "../src/inference/gateway";

// CM-R11: the HTTP door. Who may submit, look at, cancel or collect an inference result is decided by the session and the project.
const storage = new FsStorage(mkdtempSync(join(tmpdir(), "cm-http-store-")));
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, A: string, B: string, P1: string, P2: string, PB: string;
const BOSS = "00000000-0000-0000-0000-0000000000a1", ASSIGNED = "00000000-0000-0000-0000-0000000000a2", OUTSIDER = "00000000-0000-0000-0000-0000000000a3", BBOSS = "00000000-0000-0000-0000-0000000000b1";
const as = (t: string, p: string) => ({ authorization: `Bearer test:${t}:${p}` });
let n = 0;
const body = (o = {}) => ({ kind: "text_to_video", territory: "GH", use: "internal_testing", payload: { seconds: 1 }, ...o });
const post = (project: string, who: Record<string, string>, o = {}, key = `http-${++n}-${Math.random().toString(36).slice(2)}`) =>
  srv.inject({ method: "POST", url: `/v1/projects/${project}/inference`, headers: { ...who, "idempotency-key": key }, payload: body(o) as never });
const get = (url: string, who: Record<string, string>) => srv.inject({ method: "GET", url, headers: who });

beforeAll(async () => {
  ({ owner, app } = await freshDb());
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id; B = (await owner.query("INSERT INTO tenants(name) VALUES('B') RETURNING id")).rows[0].id;
  await owner.query("INSERT INTO members(tenant_id,principal_id,role,project_scope) VALUES ($1,$2,'owner','all'),($1,$3,'editor','assigned'),($1,$4,'editor','assigned'),($5,$6,'owner','all')", [A, BOSS, ASSIGNED, OUTSIDER, B, BBOSS]);
  P1 = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'one') RETURNING id", [A])).rows[0].id;
  P2 = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'two') RETURNING id", [A])).rows[0].id;
  PB = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'b') RETURNING id", [B])).rows[0].id;
  await owner.query("INSERT INTO project_assignments(tenant_id, project_id, principal_id, created_by) VALUES ($1,$2,$3,$4)", [A, P1, ASSIGNED, BOSS]);
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000), ($2, 1000000000)", [A, B]);
  await owner.query("SELECT provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
  const { reviewer } = await reviewers(owner);
  await syntheticCheckpoint(owner, reviewer, "http-wan", { family: "wan", role: "preview", modes: ["text_to_video"], vram: 12 });
  srv = await buildServer({ pool: app, allowTestSessions: true, storage });
}, 60000);
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

describe("inference over HTTP: sessions, projects and delivery", () => {
  it("refuses a request with no session, and one without an idempotency key", async () => {
    expect((await srv.inject({ method: "POST", url: `/v1/projects/${P1}/inference`, headers: { "idempotency-key": "x".repeat(12) }, payload: body() as never })).statusCode).toBe(401);
    const r = await srv.inject({ method: "POST", url: `/v1/projects/${P1}/inference`, headers: as(A, BOSS), payload: body() as never });
    expect(r.statusCode).toBe(400); expect(r.json().code).toBe("IDEMPOTENCY_KEY_REQUIRED");
  });
  it("a member assigned to the project submits, and the answer says the work is simulated and which model was chosen", async () => {
    const r = await post(P1, as(A, ASSIGNED));
    expect(r.statusCode).toBe(202);
    expect(r.json()).toMatchObject({ status: "queued", simulated: true, model: { family: "wan", role: "preview" } });
    expect((await owner.query("SELECT created_by AS principal_id, project_id FROM inference_requests WHERE id=$1", [r.json().id])).rows[0]).toEqual({ principal_id: ASSIGNED, project_id: P1 });
  });
  it("the same key replays the same request instead of making a second one", async () => {
    const k = "http-replay-key-0001"; const a = await post(P1, as(A, BOSS), {}, k), b = await post(P1, as(A, BOSS), {}, k);
    expect(b.statusCode).toBe(200); expect(b.json()).toMatchObject({ id: a.json().id, replayed: true });
  });
  it("a member not assigned to the project, a project of another company, and a made-up project all answer 'not found', identically", async () => {
    const a = await post(P1, as(A, OUTSIDER)), b = await post(PB, as(A, BOSS)), c = await post("00000000-0000-0000-0000-00000000dead", as(A, BOSS)), d = await post("not-a-uuid", as(A, BOSS));
    for (const r of [a, b, c, d]) expect(r.statusCode).toBe(404);
    expect(await owner.query("SELECT 1 FROM inference_requests WHERE project_id=$1", [PB])).toHaveProperty("rowCount", 0);
  });
  it("a request of one project cannot be read, cancelled or collected through another project, by its id", async () => {
    const mine = (await post(P1, as(A, BOSS))).json().id as string;
    const viaP2 = `/v1/projects/${P2}/inference/${mine}`;
    expect((await get(viaP2, as(A, BOSS))).statusCode).toBe(404);
    expect((await srv.inject({ method: "POST", url: `${viaP2}/cancel`, headers: as(A, BOSS) })).statusCode).toBe(404);
    expect((await get(`${viaP2}/artifact`, as(A, BOSS))).statusCode).toBe(404);
    expect((await owner.query("SELECT status FROM inference_requests WHERE id=$1", [mine])).rows[0].status).toBe("queued");
  });
  it("an unassigned member and another company cannot read or cancel a request they know the id of", async () => {
    const mine = (await post(P1, as(A, BOSS))).json().id as string; const url = `/v1/projects/${P1}/inference/${mine}`;
    expect((await get(url, as(A, OUTSIDER))).statusCode).toBe(404);
    expect((await srv.inject({ method: "POST", url: `${url}/cancel`, headers: as(A, OUTSIDER) })).statusCode).toBe(404);
    expect((await get(url, as(B, BBOSS))).statusCode).toBe(404);
    expect((await get(`/v1/projects/${PB}/inference/${mine}`, as(B, BBOSS))).statusCode).toBe(404);
  });
  it("status shows progress and receipts; the artifact is refused until the work has succeeded, then it is a short-lived link to a real file with its checksum", async () => {
    const id = (await post(P1, as(A, BOSS))).json().id as string; const url = `/v1/projects/${P1}/inference/${id}`;
    expect((await get(`${url}/artifact`, as(A, BOSS))).statusCode).toBe(409);
    expect((await get(url, as(A, BOSS))).json()).toMatchObject({ status: "queued", artifact: null, simulated: true });
    for (let i = 0; i < 40 && (await owner.query("SELECT status FROM inference_requests WHERE id=$1", [id])).rows[0].status !== "succeeded"; i++) await runNext(app, A, { storage, workerId: "http-w" });
    const s = (await get(url, as(A, BOSS))).json();
    expect(s).toMatchObject({ status: "succeeded", progress: 100, artifact: { mime: "video/mp4", seconds: 1 } });
    expect(s.artifact.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(s.receipts.map((r: { event: string }) => r.event)).toEqual(expect.arrayContaining(["accepted", "started", "succeeded"]));
    const art = await get(`${url}/artifact`, as(A, BOSS));
    expect(art.statusCode).toBe(200); expect(art.json()).toMatchObject({ synthetic: true, mime: "video/mp4", sha256: s.artifact.sha256, expires_in: 300 });
    expect((await get(`${url}/artifact`, as(A, OUTSIDER))).statusCode).toBe(404);
  });
  it("cancelling over HTTP while a worker is really running the job wins: the worker's late result is rejected and nothing is delivered", async () => {
    const id = (await post(P1, as(A, BOSS), { payload: { seconds: 1, synthetic_scenario: "slow" } })).json().id as string; const url = `/v1/projects/${P1}/inference/${id}`;
    let release!: () => void; const gate = new Promise<void>((r) => (release = r)); let paused!: () => void; const atPause = new Promise<void>((r) => (paused = r));
    const worker = runNext(app, A, { storage, workerId: "cancel-me", sleep: async () => { paused(); await gate; } }); // the worker is inside the provider call, holding the lease
    await atPause;
    expect((await get(url, as(A, BOSS))).json().status).toBe("running");
    expect((await owner.query("SELECT count(*)::int AS n FROM gpu_reservations WHERE request_id=$1 AND state='held'", [id])).rows[0].n).toBe(1);
    const c = await srv.inject({ method: "POST", url: `${url}/cancel`, headers: as(A, BOSS) });
    expect(c.statusCode).toBe(200); expect(c.json().status).toBe("cancelled");
    release(); const done = await worker; // the provider now finishes and the worker tries to hand in its result
    expect(done?.outcome).toBe("cancelled");
    const after = (await get(url, as(A, BOSS))).json();
    expect(after).toMatchObject({ status: "cancelled", artifact: null });
    expect((await owner.query("SELECT output_key, output_sha256 FROM inference_requests WHERE id=$1", [id])).rows[0]).toEqual({ output_key: null, output_sha256: null });
    expect((await get(`${url}/artifact`, as(A, BOSS))).statusCode).toBe(409);
    expect((await owner.query("SELECT count(*)::int AS n FROM gpu_reservations WHERE request_id=$1 AND state='held'", [id])).rows[0].n).toBe(0);
    expect(after.receipts.map((r: { event: string }) => r.event)).not.toContain("succeeded");
  });
  it("cancelling over HTTP stops queued work, and an unknown kind, a live mode or a bad input is refused with a reason", async () => {
    const id = (await post(P1, as(A, BOSS))).json().id as string;
    expect((await srv.inject({ method: "POST", url: `/v1/projects/${P1}/inference/${id}/cancel`, headers: as(A, BOSS) })).json()).toMatchObject({ status: "cancelled" });
    expect((await post(P1, as(A, BOSS), { kind: "telepathy" })).statusCode).toBe(422);
    const live = await post(P1, as(A, BOSS), { mode: "live" }); expect(live.statusCode).toBe(403); expect(live.json().code).toBe("LIVE_INFERENCE_DISABLED");
    expect((await post(P1, as(A, BOSS), { inputs: [{ kind: "asset_version", id: "nope" }] })).statusCode).toBe(422);
    const noModel = await post(P1, as(A, BOSS), { kind: "text_to_video", territory: "KP" }); expect(noModel.statusCode).toBe(409); expect(noModel.json().code).toBe("NO_MODEL_AVAILABLE");
  });
});
