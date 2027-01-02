import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ConfigRefused, loadWorkerConfig } from "./remote-worker-config";
import { RemoteWorker, type Execute, type Result } from "./remote-worker";
import { runInChild } from "./supervised-run";

// The runnable remote worker. It talks to the control plane over HTTPS and holds one short-lived token. Exit codes:
//   0 stopped on request   2 refused to start (configuration)   3 replaced by a newer copy of itself   4 the control plane no longer trusts this token
//   5 could not stop its own job process, so it took itself out of service
let cfg; try { cfg = loadWorkerConfig(process.env); } catch (e) { if (e instanceof ConfigRefused) { console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", event: "cannot_start", why: e.message })); process.exit(2); } throw e; }
const secretsSeen: string[] = [];
const read = (f?: string) => { if (!f) return undefined; const v = readFileSync(f, "utf8").trim(); if (v && !secretsSeen.includes(v)) secretsSeen.push(v); return v || undefined; };
// Nothing that was read from a credential file may appear in a log line, even by accident.
const log = (level: string, event: string, extra: Record<string, unknown> = {}) => { let line = JSON.stringify({ ts: new Date().toISOString(), level, event, worker: cfg.name, ...extra }); for (const s of secretsSeen) line = line.split(s).join("[redacted]"); console.log(line); };
read(cfg.tokenFile); read(cfg.accessIdFile); read(cfg.accessSecretFile); read(cfg.originSecretFile);

let tokenInUse = read(cfg.tokenFile);
let rollSeq = 0;
// The token file was replaced (rotation). The worker's identity is bound to the credential it registered under, so the new credential is not simply sent with the old
// identity: the worker first asks the control plane to move the identity (the "rollover" call), which checks it is the same worker, the old credential was not revoked
// and the new one is newer. If that is refused, the call goes on with the new token and is refused like any other call the control plane does not trust.
let rolling: Promise<void> | null = null;
const rollover = async (token: string) => {
  const id = worker.identity; if (!id) { tokenInUse = token; return; }
  const h: Record<string, string> = { "content-type": "application/json", authorization: `Bearer ${token}` };
  const a = read(cfg.accessIdFile), sec = read(cfg.accessSecretFile), org = read(cfg.originSecretFile);
  if (a && sec) { h["cf-access-client-id"] = a; h["cf-access-client-secret"] = sec; } if (org) h["x-cm-origin-auth"] = org;
  try { const r = await fetch(`${cfg.controlUrl}/internal/worker/v1/rollover`, { method: "POST", headers: h, body: JSON.stringify({ seq: ++rollSeq, identity: id }), signal: AbortSignal.timeout(15_000) }); if (r.status === 200) { tokenInUse = token; log("info", "credential_rolled"); } else { tokenInUse = token; log("warn", "credential_rollover_refused", { status: r.status }); } } catch { /* try again on the next call */ }
};
const post = async (path: string, body: Record<string, unknown>) => {
  try {
    const now = read(cfg.tokenFile);
    if (now && now !== tokenInUse) { rolling ??= rollover(now).finally(() => { rolling = null; }); await rolling; }
    const h: Record<string, string> = { "content-type": "application/json", authorization: `Bearer ${tokenInUse}` };      // re-read each time: the token is rotated by replacing the file
    const id = read(cfg.accessIdFile), sec = read(cfg.accessSecretFile), org = read(cfg.originSecretFile);
    if (id && sec) { h["cf-access-client-id"] = id; h["cf-access-client-secret"] = sec; } if (org) h["x-cm-origin-auth"] = org;
    const r = await fetch(`${cfg.controlUrl}/internal/worker/v1/${path}`, { method: "POST", headers: h, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, any> };
  } catch { return { status: 0, body: {} }; }                              // a network problem is not a verdict; the worker decides what it means for each call
};
const put = async (url: string, bytes: Buffer, mime: string) => {
  if (cfg.testFsDir && url.startsWith("fs://put/")) { const key = url.slice("fs://put/".length).split("?")[0]!; const p = join(cfg.testFsDir, key); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, bytes); return; }   // local stand-in for the bucket, tests only
  const r = await fetch(url, { method: "PUT", headers: { "content-type": mime, "content-length": String(bytes.length) }, body: new Uint8Array(bytes), signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`the storage address refused the upload (${r.status})`);
};

let stopping = false, exitCode = 0, quarantined = false, shutdownNow = false;
// Once the shutdown time is up, a job in progress is given up (its process is stopped) and left for the control plane to recover, rather than leaving a process behind.
const execute: Execute = (job, realPoll) => { const poll = async (): Promise<Result | null> => shutdownNow ? { end: "lost_attempt", requestId: job.request_id, detail: "worker_shutdown" } : realPoll(); return runInChild<Result>({ requestId: job.request_id, requestHash: job.request_hash, kind: job.kind, payload: job.payload, scenario: cfg.scenario },
  { poll, pollMs: Math.min(cfg.pollMs, 250), termGraceMs: cfg.termGraceMs, killGraceMs: cfg.killGraceMs }); };
const worker = new RemoteWorker({ post, put, vramGb: cfg.vramGb, kinds: cfg.kinds, execute, seqStart: Date.now() * 1000 });

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { if (stopping) return; stopping = true; log("info", "stopping", { signal: sig }); setTimeout(() => { log("warn", "shutdown_time_up"); shutdownNow = true; setTimeout(() => { log("error", "shutdown_took_too_long"); process.exit(0); }, cfg.termGraceMs + cfg.killGraceMs + 3000).unref(); }, cfg.shutdownMs).unref(); });

// Register, retrying with growing waits: the control plane may not be reachable yet.
for (let tries = 0; !stopping; tries++) {
  try { await worker.start(); break; }
  catch (e) { if ((e as { untrusted?: boolean }).untrusted) { log("error", "token_not_accepted"); process.exit(4); } log("warn", "cannot_register_yet", { attempt: tries + 1 }); await sleep(Math.min(30_000, 500 * 2 ** Math.min(tries, 6)) * (0.5 + Math.random() / 2)); }
}
if (stopping) process.exit(0);
log("info", "up", { identity: worker.identity, pid: process.pid });

const pulse = setInterval(async () => {
  const r = await worker.pulse();
  if (r === "superseded") { log("warn", "superseded"); exitCode = 3; stopping = true; } else if (r === "untrusted") { log("error", "token_not_accepted"); exitCode = 4; stopping = true; } else if (r === "error") log("warn", "heartbeat_failed");
}, cfg.heartbeatMs);

while (!stopping) {
  const r = await worker.runOnce();
  if (r.end === "idle") { await sleep(cfg.idleMs); continue; }
  log(r.end === "delivered" ? "info" : "warn", "job_ended", { end: r.end, request: r.requestId, detail: r.detail, termination: r.termination });
  if (r.end === "stopped_untrusted") { exitCode = 4; break; }
  if (r.termination === "could_not_stop") { quarantined = true; exitCode = 5; break; }       // a worker that cannot stop its own job process must not take another
}
clearInterval(pulse);
if (!quarantined && exitCode !== 4) await worker.stop().catch(() => undefined);
log("info", "stopped", { exit: exitCode });
process.exit(exitCode);
