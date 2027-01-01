// A real worker process: claims and runs inference requests for one company until told to stop. Synthetic provider only.
// Configuration comes from the environment so a supervisor (Railway, or a test) can start, kill and restart it like any service.
//
// States it reports on its own log line, so recovery can be seen: starting, running, recovering (the database or storage is not answering; it waits
// with bounded backoff and keeps trying), superseded (a newer copy with the same name started; this one stops), stopping (told to stop; it finishes the
// request in hand, bounded by SHUTDOWN_MS). Exit codes: 0 stopped on request, 3 superseded, 1 could not start.
import { createPool } from "../../../../packages/db/src/pool";
import { openStorage, StorageConfigError } from "../storage-open";
import { runNext, heartbeat, registerWorker } from "./gateway";
import { backoffMs } from "./backoff";

const need = (k: string) => { const v = process.env[k]; if (!v) { console.error(`Cannot start: ${k} is not set.`); process.exit(1); } return v; };
const url = need("DATABASE_URL"), tenantId = need("TENANT_ID"), workerName = need("WORKER_ID");
const fast = process.env.CM_WORKER_FAST === "1"; // skip the provider's waiting (for the replacement worker in recovery tests)
let state = "starting"; const say = (s: string, why = "") => { if (s !== state) { state = s; console.log(`worker state: ${s}${why ? ` (${why})` : ""}`); } };
const wait = (ms: number) => new Promise((res) => setTimeout(res, ms));
const pool = createPool(url, { max: 3 });
let storage: Awaited<ReturnType<typeof openStorage>>["storage"]; try { storage = (await openStorage(process.env)).storage; } catch (e) { if (e instanceof StorageConfigError) { console.error(`Cannot start: ${e.message}`); process.exit(1); } throw e; }

let stop = false, superseded = false;
const shutdownMs = Number(process.env.SHUTDOWN_MS ?? 30_000);
for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { stop = true; say("stopping", sig); setTimeout(() => { console.error("shutdown took too long; leaving the request to be recovered"); process.exit(0); }, shutdownMs).unref(); });

// Register, retrying with backoff: the database may not be ready when the supervisor starts us.
let identity = "", tries = 0;
while (!identity && !stop) {
  try { identity = await registerWorker(pool, tenantId, workerName, process.pid); } catch (e) { say("recovering", `cannot register: ${(e as Error).message}`); await wait(backoffMs(tries++)); }
}
if (stop) { await pool.end().catch(() => undefined); process.exit(0); }
console.log(`worker ${identity} up (pid ${process.pid})`);

let pulseFailures = 0;
const pulse = async () => {
  try { const alive = await heartbeat(pool, tenantId, identity, process.pid); pulseFailures = 0; if (!alive) { superseded = true; stop = true; say("superseded", "a newer copy of this worker has started"); } }
  catch (e) { pulseFailures++; say("recovering", `heartbeat failed: ${(e as Error).message}`); }
};
const timer = setInterval(pulse, Number(process.env.HEARTBEAT_MS ?? 2000));

let failures = 0;
while (!stop) {
  try {
    const r = await runNext(pool, tenantId, { storage, workerId: identity, leaseSeconds: Number(process.env.LEASE_SECONDS ?? 60), sleep: fast ? async () => undefined : undefined });
    failures = 0; if (pulseFailures === 0) say("running");
    if (r) console.log(`worker ${identity}: ${r.id} ${r.outcome}`); else await wait(200);
  } catch (e) {
    failures++; say("recovering", (e as Error).message.slice(0, 120));
    const delay = backoffMs(failures);
    console.log(`worker retry ${failures} in ${delay} ms`);   // one line per retry, so an outage can be audited: the delays must grow and stay under the cap
    await wait(delay);
  }
}
clearInterval(timer);
await pool.end().catch(() => undefined);
process.exit(superseded ? 3 : 0);
