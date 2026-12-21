import { describe, it, expect } from "vitest";
import { assertSpendAllowed, GLOBAL_SPEND_CAP_MINOR, BudgetExceededError } from "../src/spend";

describe("zero-spend guard", () => {
  it("blocks any paid amount under the default cap", () => {
    expect(() => assertSpendAllowed(GLOBAL_SPEND_CAP_MINOR, 1)).toThrow(BudgetExceededError);
  });
  it("allows a zero request", () => {
    expect(() => assertSpendAllowed(0, 0)).not.toThrow();
  });
  it("carries the BUDGET_EXCEEDED code", () => {
    try { assertSpendAllowed(0, 5); } catch (e) { expect((e as BudgetExceededError).code).toBe("BUDGET_EXCEEDED"); }
  });
});

describe("zero-spend guard rejects nonsense amounts", () => {
  it("blocks NaN, negative and fractional amounts", () => {
    for (const bad of [NaN, -1, 0.5, Infinity]) expect(() => assertSpendAllowed(100, bad)).toThrow();
  });
});
