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
  // NaN, negatives and fractions are refused outright: comparison alone would let NaN through.
  if (!Number.isInteger(requestedMinor) || requestedMinor < 0 || requestedMinor > capMinor) throw new BudgetExceededError(capMinor, requestedMinor);
}
