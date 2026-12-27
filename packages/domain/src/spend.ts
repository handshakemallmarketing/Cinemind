// Default cap is zero so no paid work can happen until an owner raises it on purpose.
export const GLOBAL_SPEND_CAP_MINOR = 0;

export class BudgetExceededError extends Error {
  readonly code = "BUDGET_EXCEEDED";
  readonly status = 409;
  constructor(readonly capMinor: number, readonly requestedMinor: number) {
    super(`Requested ${requestedMinor} exceeds cap ${capMinor}`);
  }
}

export function assertSpendAllowed(capMinor: number, requestedMinor: number): void {
  // Both inputs must be safe non-negative whole minor units. A corrupt cap
  // (for example NaN, Infinity, or an unsafe integer) must fail closed.
  if (!Number.isSafeInteger(capMinor) || capMinor < 0 || !Number.isSafeInteger(requestedMinor) || requestedMinor < 0 || requestedMinor > capMinor) throw new BudgetExceededError(capMinor, requestedMinor);
}
