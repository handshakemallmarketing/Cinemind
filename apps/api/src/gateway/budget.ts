import type { PoolClient } from "pg";
import { assertSpendAllowed, BudgetExceededError } from "../../../../packages/domain/src/spend";
import { Problem } from "../problem";

// Money is whole micro-units in a bigint column. A value that is not a safe whole number
// is a fault, never a number to work with, and spending stops.
export const micros = (v: unknown, what: string): number => {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) throw new Problem(500, "SPEND_CORRUPT", `${what} is not a safe whole number`);
  return n;
};

// Which ledger an entry belongs to. Callers pass a name, never a table, so no input can reach the SQL.
export type Ledger = "gen" | "draft" | "suggest";
const LEDGERS: Record<Ledger, { table: string; id: string }> = { gen: { table: "spend_entries", id: "job_id" }, draft: { table: "draft_spend_entries", id: "draft_id" }, suggest: { table: "suggestion_spend_entries", id: "suggestion_id" } };

export type Exposure = { ceiling: number; committed: number; reserved: number; available: number };

// What is already spoken for: money actually charged, plus reservations not yet settled.
// A reservation stays open until its job is settled, so an unresolved job keeps counting.
export async function exposure(c: PoolClient): Promise<Exposure> {
  const ceiling = micros((await c.query("SELECT COALESCE((SELECT ceiling_micros FROM spend_ceilings LIMIT 1), 0)::text AS v")).rows[0].v, "The spend ceiling");
  // Video jobs, screenplay drafts and shot suggestions spend from the same ceiling, so all three ledgers are read together.
  const r = (await c.query(
    `SELECT COALESCE(sum(chg),0)::text AS committed, COALESCE(sum(GREATEST(res - rel - LEAST(chg, res), 0)),0)::text AS reserved FROM (
       SELECT id,
         COALESCE(sum(amount_micros) FILTER (WHERE kind='reservation'),0) AS res,
         COALESCE(sum(amount_micros) FILTER (WHERE kind='release'),0) AS rel,
         COALESCE(sum(amount_micros) FILTER (WHERE kind='charge'),0) AS chg
       FROM (SELECT job_id AS id, kind, amount_micros FROM spend_entries
             UNION ALL SELECT draft_id AS id, kind, amount_micros FROM draft_spend_entries
             UNION ALL SELECT suggestion_id AS id, kind, amount_micros FROM suggestion_spend_entries) all_ledgers GROUP BY id) j`)).rows[0];
  const committed = micros(r.committed, "Committed spend"), reserved = micros(r.reserved, "Reserved spend");
  return { ceiling, committed, reserved, available: Math.max(ceiling - committed - reserved, 0) };
}

// Called inside the job's transaction; the lock lasts until it ends.
export async function reserve(c: PoolClient, jobId: string, quote: number | null, ledger: Ledger = "gen") {
  const L = LEDGERS[ledger];
  // The engine takes the tenant's spend lock itself, so no caller can forget it: two reservations
  // can never both look at the same exposure and both fit.
  await c.query("SELECT pg_advisory_xact_lock(hashtext('spend:' || current_setting('app.tenant_id')))");
  if (quote === null) throw new Problem(409, "COST_UNKNOWN", "The cost of this job is not known", "Unknown costs never run. Get a quote first.");
  const e = await exposure(c);
  try {
    // The guard rejects negative, fractional, non-finite and unsafe amounts and anything over the ceiling.
    assertSpendAllowed(e.ceiling, micros(e.committed + e.reserved + quote, "Total exposure"));
  } catch (err) {
    if (err instanceof BudgetExceededError) throw new Problem(409, "BUDGET_EXCEEDED", "This would go over the spending ceiling", `The ceiling is ${e.ceiling} micro-units, ${e.committed} is already spent, ${e.reserved} is held for other work, and this needs ${quote}.`, { ceiling_micros: e.ceiling, committed_micros: e.committed, reserved_micros: e.reserved, requested_micros: quote });
    throw err;
  }
  await c.query(`INSERT INTO ${L.table}(tenant_id, ${L.id}, kind, amount_micros) VALUES (current_setting('app.tenant_id')::uuid, $1, 'quote', $2), (current_setting('app.tenant_id')::uuid, $1, 'authorization', $2), (current_setting('app.tenant_id')::uuid, $1, 'reservation', $2)`, [jobId, quote]);
}

// Settle once: charge what was spent, give back the rest of the reservation.
export async function settle(c: PoolClient, jobId: string, charge: number, ledger: Ledger = "gen") {
  const L = LEDGERS[ledger];
  const res = micros((await c.query(`SELECT COALESCE(sum(amount_micros),0)::text v FROM ${L.table} WHERE ${L.id}=$1 AND kind='reservation'`, [jobId])).rows[0].v, "Reserved amount");
  const spent = micros(charge, "Charge");
  await c.query(`INSERT INTO ${L.table}(tenant_id, ${L.id}, kind, amount_micros) VALUES (current_setting('app.tenant_id')::uuid, $1, 'charge', $2) ON CONFLICT DO NOTHING`, [jobId, spent]);
  await c.query(`INSERT INTO ${L.table}(tenant_id, ${L.id}, kind, amount_micros) VALUES (current_setting('app.tenant_id')::uuid, $1, 'release', $2) ON CONFLICT DO NOTHING`, [jobId, Math.max(res - spent, 0)]);
}
