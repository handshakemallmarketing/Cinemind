import pg from "pg";

// A pool that survives the database going away and coming back. Without an error handler, node treats a lost idle connection as an
// unhandled error and ends the whole process; with one, the pool drops the dead connection and the next request gets a fresh one.
export function createPool(url: string, opts: { max?: number; onProblem?: (sentence: string) => void } = {}): pg.Pool {
  const pool = new pg.Pool({ connectionString: url, max: opts.max ?? 10, connectionTimeoutMillis: 5000, idleTimeoutMillis: 30000 });
  // The pool listens for errors only on connections that are IDLE in the pool. A connection that is checked out (inside a transaction, between two statements) and then
  // cut by the server has no listener at all, and node ends the whole process on an unhandled 'error' event. This listens for the whole life of every connection. The
  // statement that was using it gets its own error when it next runs (and when it is released with an error, the pool throws the connection away), so nothing is hidden.
  pool.on("connect", (client) => { client.on("error", (e) => (opts.onProblem ?? ((s) => console.error(s)))(`A database connection in use was lost (${(e as { code?: string }).code ?? "unknown"}).`)); });
  pool.on("error", (e) => (opts.onProblem ?? ((s) => console.error(s)))(`The database connection was lost (${(e as { code?: string }).code ?? "unknown"}). The next request will reconnect.`));
  return pool;
}

export class DatabaseUnavailable extends Error {}

// Waits a bounded time for the database to answer, so a start never hangs and never runs against a database that is not there.
// The sentence says what was tried and never repeats the connection string, which holds a password.
export async function waitForDatabase(url: string, opts: { attempts?: number; delayMs?: number; sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
  const attempts = opts.attempts ?? 15, delayMs = opts.delayMs ?? 2000, sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let last = "no answer";
  for (let i = 1; i <= attempts; i++) {
    const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
    c.on("error", () => {});
    try { await c.connect(); await c.query("SELECT 1"); await c.end(); return; }
    catch (e) { last = (e as { code?: string }).code ?? "no answer"; try { await c.end(); } catch { /* already closed */ } }
    if (i < attempts) await sleep(delayMs);
  }
  throw new DatabaseUnavailable(`The database did not answer after ${attempts} tries (${last}). Check that it is running and that the address is right.`);
}

// One quick yes or no for a health check. It touches no company data.
export async function databaseAnswers(pool: pg.Pool, ms = 2000): Promise<boolean> {
  try {
    await Promise.race([pool.query("SELECT 1"), new Promise((_, no) => setTimeout(() => no(new Error("slow")), ms))]);
    return true;
  } catch { return false; }
}
