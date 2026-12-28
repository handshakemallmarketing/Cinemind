// Bounded exponential backoff with jitter, so a worker that cannot reach the database or storage waits longer each time instead of hammering it,
// and several workers do not all retry at the same moment. The delay never exceeds the cap.
export function backoffMs(attempt: number, o: { baseMs?: number; capMs?: number; random?: () => number } = {}): number {
  const base = o.baseMs ?? 500, cap = o.capMs ?? 30_000, rnd = o.random ?? Math.random;
  const ceiling = Math.min(cap, base * 2 ** Math.min(Math.max(attempt, 0), 20));
  return Math.round(ceiling / 2 + (rnd() * ceiling) / 2);   // between half the ceiling and the ceiling
}
