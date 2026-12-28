// A real worker process: claims and runs inference requests for one company until told to stop. Synthetic provider only.
// Configuration comes from the environment so a supervisor (or a test) can start, kill and restart it like any service.
import { mkdirSync } from "node:fs";
import { createPool } from "../../../../packages/db/src/pool";
import { FsStorage } from "../storage";
import { runNext, heartbeat } from "./gateway";

const need = (k: string) => { const v = process.env[k]; if (!v) { console.error(`Cannot start: ${k} is not set.`); process.exit(1); } return v; };
const url = need("DATABASE_URL"), tenantId = need("TENANT_ID"), workerId = need("WORKER_ID"), dir = need("STORAGE_DIR");
const fast = process.env.CM_WORKER_FAST === "1"; // skip the provider's waiting (for the replacement worker in recovery tests)
mkdirSync(dir, { recursive: true });
const pool = createPool(url, { max: 3 });
const storage = new FsStorage(dir);
let stop = false; for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => { stop = true; });
const pulse = () => heartbeat(pool, tenantId, workerId, process.pid).catch((e) => console.error(`heartbeat failed: ${(e as Error).message}`));
await pulse(); const timer = setInterval(pulse, Number(process.env.HEARTBEAT_MS ?? 2000));
console.log(`worker ${workerId} up (pid ${process.pid})`);
while (!stop) {
  const r = await runNext(pool, tenantId, { storage, workerId, leaseSeconds: Number(process.env.LEASE_SECONDS ?? 60), sleep: fast ? async () => undefined : undefined });
  if (r) console.log(`worker ${workerId}: ${r.id} ${r.outcome}`);
  else await new Promise((res) => setTimeout(res, 200));
}
clearInterval(timer);
await pool.end();
