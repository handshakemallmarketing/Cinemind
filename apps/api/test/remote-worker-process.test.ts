import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import pg from "pg";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freshDb } from "../../../packages/db/test/helpers";
import { reviewers, syntheticCheckpoint, type Fixture } from "../../../packages/db/test/registry-fixture";
import { FsStorage } from "../src/storage";
import { buildServer } from "../src/server";
import { submit, cancel, suspendInference, resumeInference, escalateCancellations, type Submission } from "../src/inference/gateway";
import { Housekeeping } from "../src/inference/housekeeping";
import { issueWorkerToken, keysFrom, type Scope } from "../src/inference/worker-auth";
import { loadWorkerConfig, ConfigRefused } from "../src/inference/remote-worker-config";
import { childEnv } from "../src/inference/supervised-run";
import { stopReport } from "../src/inference/worker-jobs";

// CM-009A (CM-R44, CM-R45, CM-R49): the ACTUAL executables are started as operating-system processes and talk to a real listening API over HTTP. The worker
// process is given no database address. Stops are real signals to real processes. What this proves is local: the processes behave; it does not prove a hosted
// host's process supervision, and the child's termination is what this machine observed, which the API records as a report and never as proof.
const root = mkdtempSync(join(tmpdir(), "cm-rwp-"));
const store = new FsStorage(root);
const USER = "00000000-0000-0000-0000-0000000000a1";
let owner: pg.Pool, app: pg.Pool, srv: Awaited<ReturnType<typeof buildServer>>, url = "", A: string, PA: string, video: Fixture, n = 0;
const keys = keysFrom(`h1:${randomBytes(32).toString("hex")}`)!;
const kids: ChildProcess[] = [];
const jobProcesses = () => String(spawnSync("pgrep", ["-f", "job-child.ts"], { encoding: "utf8" }).stdout).split("\n").filter(Boolean).map(Number);
const sub = (o: Partial<Submission> = {}): Submission => ({ tenantId: A, principalId: USER, projectId: PA, kind: "text_to_video", role: "preview", checkpointId: video.id, manifestSha256: video.manifest, mode: "simulation", territory: "GH", use: "internal_testing", idempotencyKey: `rwp-${++n}-${randomBytes(4).toString("hex")}`, payload: { seconds: 1 }, ...o });
const row = async (id: string) => (await owner.query("SELECT * FROM inference_requests WHERE id=$1", [id])).rows[0];
const until = async (f: () => Promise<boolean> | boolean, ms = 30000, what = "condition") => { const t = Date.now(); while (Date.now() - t < ms) { if (await f()) return; await new Promise((r) => setTimeout(r, 100)); } throw new Error(`timed out waiting for ${what}`); };
// A stubborn job process creates this file once its SIGTERM handler is in place; the tests wait for it so they never stop it before it is stubborn.
const readyFile = (name: string) => join(root, `ready-${name}`);
const stubborn = (name: string) => sub({ payload: { seconds: 1, ready_file: readyFile(name) } });
const exited = (p: ChildProcess) => new Promise<{ code: number | null; signal: string | null }>((r) => { if (p.exitCode !== null || p.signalCode) return r({ code: p.exitCode, signal: p.signalCode }); p.once("exit", (code, signal) => r({ code, signal })); });
const scopes: Scope[] = ["register", "heartbeat", "claim", "settle", "attest"];
async function token(name: string, ttl = 600) { const t = await issueWorkerToken(app, keys, { tenantId: A, workerBaseId: name, scopes, ttlSeconds: ttl, issuedBy: "rwp" }); const f = join(root, `${name}.token`); writeFileSync(f, t.token, { mode: 0o600 }); return { ...t, file: f }; }
async function start(name: string, o: { scenario?: string; env?: Record<string, string>; ttl?: number } = {}) {
  const t = await token(name, o.ttl);
  const env: Record<string, string> = { PATH: process.env.PATH!, HOME: process.env.HOME ?? "/root", CM_CONTROL_URL: url, CM_ALLOW_LOOPBACK_HTTP: "1", CM_WORKER_TOKEN_FILE: t.file, CM_WORKER_NAME: name, CM_TEST_SCENARIOS: "1", CM_TEST_FS_STORAGE_DIR: root,
    CM_HEARTBEAT_MS: "300", CM_IDLE_MS: "100", CM_POLL_MS: "200", CM_TERM_GRACE_MS: "500", CM_KILL_GRACE_MS: "1500", CM_SHUTDOWN_MS: "1500", CM_WORKER_SCENARIO: o.scenario ?? "ok", ...o.env };
  const p = spawn("node", ["--import", "tsx", "apps/api/src/inference/remote-worker-main.ts"], { env, detached: true });
  const log: string[] = []; p.stdout!.on("data", (d) => log.push(String(d))); p.stderr!.on("data", (d) => log.push(String(d)));
  kids.push(p); return Object.assign(p, { log, token: t.token, name });
}
type Worker = Awaited<ReturnType<typeof start>>;
const lines = (w: Worker) => w.log.join("").split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l) as Record<string, any>);

beforeAll(async () => {
  ({ owner, app } = await freshDb()); app.on("error", () => undefined); app.on("connect", (c) => { c.on("error", () => undefined); });
  A = (await owner.query("INSERT INTO tenants(name) VALUES('A') RETURNING id")).rows[0].id;
  PA = (await owner.query("INSERT INTO projects(tenant_id, brief) VALUES ($1,'p') RETURNING id", [A])).rows[0].id;
  await owner.query("INSERT INTO spend_ceilings(tenant_id, ceiling_micros) VALUES ($1, 1000000000)", [A]);
  await owner.query("SELECT provision_simulated_node('sim-48', 'Simulated 48GB', 48, 1)");
  const { reviewer } = await reviewers(owner);
  video = await syntheticCheckpoint(owner, reviewer, "rwp-video", { family: "wan", role: "preview", modes: ["text_to_video", "text"], vram: 12 });
  srv = await buildServer({ pool: app, allowTestSessions: true, storage: store, workerApi: true, workerKeys: keys, housekeeping: false });
  await srv.listen({ port: 0, host: "127.0.0.1" }); url = `http://127.0.0.1:${(srv.server.address() as { port: number }).port}`;
}, 90000);
beforeEach(async () => { await resumeInference(app, A, USER).catch(() => undefined); for (const r of (await owner.query("SELECT id FROM inference_requests WHERE tenant_id=$1 AND status IN ('queued','running','quarantined')", [A])).rows) await cancel(app, A, r.id).catch(() => undefined); });
afterEach(async () => { for (const k of kids.splice(0)) { if (k.exitCode === null && !k.signalCode) { try { process.kill(-k.pid!, "SIGKILL"); } catch { k.kill("SIGKILL"); } await exited(k); } } for (const pid of jobProcesses()) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } } });
afterAll(async () => { await srv.close(); await owner.end(); await app.end(); });

describe("CM-R44: the remote worker executable refuses to start unsafely", () => {
  const ok = (extra: Record<string, string> = {}) => { const f = join(root, "cfg.token"); writeFileSync(f, "t"); return { CM_CONTROL_URL: "https://control.example", CM_WORKER_TOKEN_FILE: f, CM_WORKER_NAME: "w-one", ...extra }; };
  it("accepts a good configuration", () => { expect(loadWorkerConfig(ok())).toMatchObject({ controlUrl: "https://control.example", name: "w-one", kinds: ["text", "image", "text_to_video"] }); });
  it("refuses a process that holds database or storage credentials, token-signing keys or a server-side secret", () => {
    for (const k of ["DATABASE_URL", "PGPASSWORD", "R2_SECRET_ACCESS_KEY", "AWS_SECRET_ACCESS_KEY", "CM_WORKER_SIGNING_KEYS", "CM_ORIGIN_SECRETS", "TENANT_ID"]) expect(() => loadWorkerConfig(ok({ [k]: "x" })), k).toThrow(ConfigRefused);
    try { loadWorkerConfig(ok({ DATABASE_URL: "postgres://u:secret-password@h/db" })); } catch (e) { expect((e as Error).message).not.toContain("secret-password"); }   // the refusal never echoes the value
  });
  it("refuses a token in the environment, plain http to anywhere but this machine, web addresses with embedded sign-in, and bad names and kinds", () => {
    expect(() => loadWorkerConfig(ok({ CM_WORKER_TOKEN: "cmw_x.y" }))).toThrow(/file/);
    expect(() => loadWorkerConfig(ok({ CM_CONTROL_URL: "http://control.example" }))).toThrow(/https/);
    expect(() => loadWorkerConfig(ok({ CM_CONTROL_URL: "http://127.0.0.1:3000" }))).toThrow(/https/);                 // loopback http needs the explicit switch
    expect(loadWorkerConfig(ok({ CM_CONTROL_URL: "http://127.0.0.1:3000", CM_ALLOW_LOOPBACK_HTTP: "1" })).controlUrl).toBe("http://127.0.0.1:3000");
    expect(() => loadWorkerConfig(ok({ CM_CONTROL_URL: "https://u:p@control.example" }))).toThrow(/sign-in/);
    expect(() => loadWorkerConfig(ok({ CM_WORKER_NAME: "Bad Name" }))).toThrow(/CM_WORKER_NAME/);
    expect(() => loadWorkerConfig(ok({ CM_WORKER_KINDS: "text,teleport" }))).toThrow(/kind/);
    expect(() => loadWorkerConfig(ok({ CM_WORKER_TOKEN_FILE: "/nonexistent/file" }))).toThrow(/cannot be read/);
    expect(() => loadWorkerConfig(ok({ CM_WORKER_SCENARIO: "stubborn" }))).toThrow(/tests/);                          // test-only behaviour is not reachable in a deployment
    expect(() => loadWorkerConfig(ok({ CM_HEARTBEAT_MS: "5" }))).toThrow(/CM_HEARTBEAT_MS/);
  });
  it("the job process is started with an almost empty environment: no token, no control address, no credential of any kind", () => {
    const saved = { ...process.env }; Object.assign(process.env, { CM_WORKER_TOKEN_FILE: "/x/y", CM_CONTROL_URL: "https://c", CM_ACCESS_CLIENT_SECRET_FILE: "/s", HOME: "/h", AWS_SECRET_ACCESS_KEY: "k" });
    try { expect(Object.keys(childEnv()).sort()).toEqual(expect.arrayContaining(["PATH"])); expect(Object.keys(childEnv()).filter((k) => /CM_WORKER|CM_CONTROL|CM_ACCESS|AWS|SECRET|TOKEN/.test(k))).toEqual([]); } finally { process.env = saved; }
  });
  it("the real process exits 2 before contacting anything when given a forbidden credential, and says why without printing it", async () => {
    const t = await token("refuse"); const p = spawn("node", ["--import", "tsx", "apps/api/src/inference/remote-worker-main.ts"], { env: { PATH: process.env.PATH!, CM_CONTROL_URL: url, CM_ALLOW_LOOPBACK_HTTP: "1", CM_WORKER_TOKEN_FILE: t.file, CM_WORKER_NAME: "refuse", DATABASE_URL: "postgres://u:hunter2-secret@h/db" } });
    let err = ""; p.stderr!.on("data", (d) => (err += d)); const r = await exited(p);
    expect(r.code).toBe(2); expect(err).toMatch(/must not hold DATABASE_URL/); expect(err).not.toContain("hunter2-secret");
    expect((await owner.query("SELECT count(*)::int n FROM worker_heartbeats WHERE worker_id LIKE 'refuse#%'")).rows[0].n).toBe(0);
  }, 30000);
});

describe("CM-R44: the executable does real work and shuts down properly", () => {
  it("registers, claims, runs the job in a separate process, uploads, settles, and logs nothing sensitive; the request ends succeeded exactly once", async () => {
    const id = (await submit(app, sub())).id as string; const w = await start("proc-happy");
    await until(async () => (await row(id)).status === "succeeded", 40000, "the request to succeed");
    const r = await row(id); expect(r.output_sha256).toMatch(/^[a-f0-9]{64}$/); expect(r.output_key).toBe(`tenant/${A}/blobs/${r.output_sha256}`);
    expect(existsSync(join(root, r.output_key))).toBe(true);
    expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE request_id=$1 AND event='succeeded'", [id])).rows[0].n).toBe(1);
    const all = w.log.join(""); expect(all).not.toContain(w.token); expect(all).not.toMatch(/cmw_/);
    expect(lines(w).some((l) => l.event === "up" && /^proc-happy#/.test(l.identity))).toBe(true);
    process.kill(w.pid!, "SIGTERM"); expect((await exited(w)).code).toBe(0);
    expect((await owner.query("SELECT superseded_at FROM worker_heartbeats WHERE worker_id LIKE 'proc-happy#%'")).rows[0].superseded_at).not.toBeNull();   // it said goodbye
  }, 60000);

  // CM-009A review round 4 (Codex on b5ef729): replacing the token file with a newer credential must not strand the worker on an identity bound to the old one.
  it("a token file replaced with a newer credential of the same worker is rolled over: the worker keeps its identity, keeps working, and the move is recorded", async () => {
    const w = await start("proc-rotate"); await until(() => lines(w).some((l) => l.event === "up"), 20000, "worker up");
    const n = await issueWorkerToken(app, keys, { tenantId: A, workerBaseId: "proc-rotate", scopes, ttlSeconds: 600, issuedBy: "rwp" });
    writeFileSync(join(root, "proc-rotate.token"), n.token, { mode: 0o600 });
    const id = (await submit(app, sub())).id as string;
    await until(async () => (await row(id)).status === "succeeded", 30000, "request finished under the new credential");
    expect(lines(w).some((l) => l.event === "credential_rolled")).toBe(true);
    expect(lines(w).some((l) => l.event === "token_not_accepted")).toBe(false);
    expect(w.exitCode).toBeNull();
    expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE tenant_id=$1 AND event='worker_credential_rolled'", [A])).rows[0].n).toBeGreaterThan(0);
  });

  it("SIGTERM while idle exits 0 promptly and leaves nothing running", async () => {
    const w = await start("proc-idle"); await until(() => lines(w).some((l) => l.event === "up"), 30000, "it to come up");
    process.kill(w.pid!, "SIGTERM"); const t0 = Date.now(); expect((await exited(w)).code).toBe(0); expect(Date.now() - t0).toBeLessThan(5000);
    expect(jobProcesses()).toEqual([]);
  }, 40000);

  it("a token the control plane does not accept ends the process with code 4 and no job is touched", async () => {
    const id = (await submit(app, sub())).id as string; const w = await start("proc-bad", { ttl: 600 }); writeFileSync(join(root, "proc-bad.token"), "cmw_AAAA.BBBB");   // replaced by a bad one before it registers? it may already have; revoke instead
    const r = await exited(w); expect(r.code).toBe(4);
    expect((await row(id)).status).toBe("queued");
  }, 40000);

  it("a worker killed with SIGKILL while its job process is running leaves no orphan job process, and a replacement process finishes the work exactly once", async () => {
    const id = (await submit(app, sub())).id as string; const w1 = await start("proc-victim", { scenario: "stubborn" });
    await until(async () => (await row(id)).status === "running", 40000, "the job to be claimed"); await until(() => jobProcesses().length === 1, 20000, "the job process");
    process.kill(-w1.pid!, "SIGKILL"); await exited(w1);                                           // the whole group, as a lost machine would; the job process was in its own group
    await until(() => jobProcesses().length === 0, 15000, "the orphaned job process to follow its worker out");
    await owner.query("UPDATE inference_requests SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE id=$1", [id]);
    // Nobody calls recovery by hand: the application's own background job does it (review round 1, finding 9, found that this test used to).
    const hk = new Housekeeping(app, undefined, { holder: "rwp-recovery" }); await hk.prepare(); await owner.query("UPDATE housekeeping_jobs SET next_run_at = clock_timestamp() - interval '1 second' WHERE job='escalate_cancellations'");
    expect((await hk.runJob("escalate_cancellations")).outcome).toBe("ok"); expect((await row(id)).status).toBe("queued");
    const w2 = await start("proc-heir"); await until(async () => (await row(id)).status === "succeeded", 40000, "the replacement to finish");
    expect((await row(id)).attempts).toBe(2);
    expect((await owner.query("SELECT count(*)::int n FROM inference_receipts WHERE request_id=$1 AND event='succeeded'", [id])).rows[0].n).toBe(1);
    process.kill(w2.pid!, "SIGTERM"); await exited(w2);
  }, 120000);
});

describe("CM-R49: stopping running work, as seven separate facts", () => {
  it("a cancelled request: the worker's job process, which ignores SIGTERM, is killed after the grace period; the worker reports it; the API records a REPORT, not proof", async () => {
    const id = (await submit(app, stubborn("proc-cancel"))).id as string; const w = await start("proc-cancel", { scenario: "stubborn" });
    await until(() => jobProcesses().length === 1, 40000, "the job process");
    await until(() => existsSync(readyFile("proc-cancel")), 40000, "the job process to be stubborn");
    await cancel(app, A, id);
    await until(() => jobProcesses().length === 0, 20000, "the job process to be gone");
    await until(async () => (await row(id)).termination_report !== null, 20000, "the termination report");
    expect((await row(id)).termination_report).toBe("killed_after_grace");                         // SIGTERM was ignored, SIGKILL was needed
    const sr = await stopReport(app, A, id);
    expect(sr).toMatchObject({ request_status: "cancelled", cancellation_requested: true, process_termination: { state: "reported_by_worker", report: "killed_after_grace", independently_confirmed: false }, financial_reservation: "open_exposure_still_counted", provider_spending_stopped: "not_established" });
    expect(sr!.worker_quarantined).toBe(false);                                                    // it stopped; it did not need to be put out of service
    expect((await owner.query("SELECT detail FROM inference_receipts WHERE request_id=$1 AND event='termination_reported'", [id])).rows[0].detail).toMatchObject({ basis: "worker_self_report", independently_confirmed: false });
    process.kill(w.pid!, "SIGTERM"); await exited(w);
  }, 90000);

  it("a company stop: tokens are revoked so the worker cannot report; the worker still stops its own job process and ends with code 4; the API says termination is NOT reported, and escalation quarantines it", async () => {
    const id = (await submit(app, stubborn("proc-stop"))).id as string; const w = await start("proc-stop", { scenario: "stubborn" });
    await until(() => jobProcesses().length === 1, 40000, "the job process");
    await until(() => existsSync(readyFile("proc-stop")), 40000, "the job process to be stubborn");
    await suspendInference(app, A, USER, "process drill");
    expect((await exited(w)).code).toBe(4);                                                         // told by the 401, as designed
    expect(jobProcesses()).toEqual([]);                                                              // and it brought its job process down on the way out
    const before = await stopReport(app, A, id);
    expect(before).toMatchObject({ request_status: "running", cancellation_requested: true, cancellation_acknowledged_by_worker: false, process_termination: { state: "not_reported" }, worker_quarantined: false, provider_spending_stopped: "not_established" });
    await owner.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp() - interval '10 minutes' WHERE id=$1", [id]);
    expect((await escalateCancellations(app, A, 5)).cancelled).toBe(1);
    expect(await stopReport(app, A, id)).toMatchObject({ request_status: "cancelled", worker_quarantined: true, financial_reservation: "open_exposure_still_counted", process_termination: { state: "not_reported", independently_confirmed: false }, provider_spending_stopped: "not_established" });
  }, 90000);

  it("a frozen (non-responsive) worker process never acknowledges: escalation cancels, quarantines and keeps the money counted; when it thaws it is refused and stops its own job process", async () => {
    const id = (await submit(app, stubborn("proc-frozen"))).id as string; const w = await start("proc-frozen", { scenario: "stubborn" });
    await until(() => jobProcesses().length === 1, 40000, "the job process");
    await until(() => existsSync(readyFile("proc-frozen")), 40000, "the job process to be stubborn");
    process.kill(w.pid!, "SIGSTOP");                                                                // frozen: no heartbeat, no renewal, no acknowledgement
    await suspendInference(app, A, USER, "frozen drill");
    await owner.query("UPDATE inference_requests SET cancel_requested_at = clock_timestamp() - interval '10 minutes' WHERE id=$1", [id]);
    await escalateCancellations(app, A, 5);
    expect(await stopReport(app, A, id)).toMatchObject({ request_status: "cancelled", cancellation_acknowledged_by_worker: false, worker_quarantined: true, financial_reservation: "open_exposure_still_counted" });
    expect(jobProcesses().length).toBe(1);                                                          // the API cannot reach into a host; the process is still there
    process.kill(w.pid!, "SIGCONT");
    expect((await exited(w)).code).toBe(4); expect(jobProcesses()).toEqual([]);                    // it learns, stops what it started, and leaves
  }, 90000);

  it("SIGTERM to a worker whose job never ends: after the shutdown time the job process is stopped, no process is left behind, and the work goes back in the queue", async () => {
    const id = (await submit(app, stubborn("proc-shutdown"))).id as string; const w = await start("proc-shutdown", { scenario: "stubborn" });
    await until(() => jobProcesses().length === 1, 40000, "the job process");
    await until(() => existsSync(readyFile("proc-shutdown")), 40000, "the job process to be stubborn");
    process.kill(w.pid!, "SIGTERM"); expect((await exited(w)).code).toBe(0);
    expect(jobProcesses()).toEqual([]);
    const after = await row(id); expect(after.status).toBe("queued"); expect(after.attempts).toBe(1);   // its process was stopped first, then it said goodbye: the work went back in the queue, not to failed and not to succeeded
  }, 60000);
});

describe("CM-R49: a compromised worker and a replacement", () => {
  it("a worker that keeps the token and sends a late result after a cancel is refused, the refusal is recorded as such, and the worker identity is not trusted with new work once quarantined", async () => {
    const id = (await submit(app, sub())).id as string; const t = await token("proc-evil");
    let seq = 0; const post = async (p: string, b: Record<string, unknown> = {}) => srv.inject({ method: "POST", url: `/internal/worker/v1/${p}`, headers: { authorization: `Bearer ${t.token}` }, payload: { seq: ++seq, ...b } });
    const identity = (await post("register")).json().identity as string; await post("capabilities", { identity, vram_gb: 48, kinds: ["text_to_video", "text"] });
    const job = (await post("claim", { identity })).json().job; expect(job.request_id).toBe(id);
    await cancel(app, A, id);
    const up = await post("uploads", { identity, request_id: id, attempt: 1, mime: "video/mp4", bytes: 100 }); expect(up.statusCode).toBeGreaterThanOrEqual(409);
    const late = await post("settle", { identity, request_id: id, attempt: 1, upload_id: "00000000-0000-4000-8000-000000000000" }); expect(late.statusCode).toBeGreaterThanOrEqual(400);
    expect((await row(id)).status).toBe("cancelled"); expect((await row(id)).output_sha256).toBeNull();
    expect((await post("termination", { identity, request_id: id, termination: "could_not_stop" })).statusCode).toBe(200);
    expect((await stopReport(app, A, id))!.worker_quarantined).toBe(true);
    await submit(app, sub()); expect([401, 403, 409]).toContain((await post("claim", { identity })).statusCode);        // the quarantined identity gets no more work
    const other = await token("proc-other"); const claimBy = async (pth: string) => srv.inject({ method: "POST", url: "/internal/worker/v1/claim", headers: { authorization: `Bearer ${other.token}` }, payload: { seq: Date.now() * 1000, identity: pth } });
    expect((await claimBy("proc-evil#00000000")).statusCode).toBeGreaterThanOrEqual(400);           // another token cannot borrow the quarantined identity
  }, 60000);

  it("only the worker that held the work can report on its termination, and a report cannot be changed", async () => {
    const id = (await submit(app, sub())).id as string; const t1 = await token("proc-r1"), t2 = await token("proc-r2");
    const mk = (tok: string) => { let seq = 0; return (p: string, b: Record<string, unknown> = {}) => srv.inject({ method: "POST", url: `/internal/worker/v1/${p}`, headers: { authorization: `Bearer ${tok}` }, payload: { seq: ++seq, ...b } }); };
    const p1 = mk(t1.token), p2 = mk(t2.token);
    const i1 = (await p1("register")).json().identity, i2 = (await p2("register")).json().identity; for (const [p, i] of [[p1, i1], [p2, i2]] as const) await p("capabilities", { identity: i, vram_gb: 48, kinds: ["text_to_video", "text"] });
    expect((await p1("claim", { identity: i1 })).json().job.request_id).toBe(id); await cancel(app, A, id);
    expect((await p2("termination", { identity: i2, request_id: id, termination: "exited_after_request" })).statusCode).toBe(404);   // someone else's work
    expect((await p1("termination", { identity: i1, request_id: id, termination: "nonsense" })).statusCode).toBe(422);
    expect((await p1("termination", { identity: i1, request_id: id, termination: "exited_after_request" })).statusCode).toBe(200);
    expect((await p1("termination", { identity: i1, request_id: id, termination: "exited_after_request" })).statusCode).toBe(200);     // same again: nothing changes
    expect((await p1("termination", { identity: i1, request_id: id, termination: "killed_after_grace" })).statusCode).toBe(409);        // a different story is refused
  }, 60000);
});
void readdirSync;
