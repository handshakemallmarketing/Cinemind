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
  it("blocks non-finite, negative, fractional and unsafe amounts", () => {
    for (const bad of [NaN, -1, 0.5, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) expect(() => assertSpendAllowed(100, bad)).toThrow(BudgetExceededError);
  });
  it("fails closed when the configured cap is invalid", () => {
    for (const bad of [NaN, -1, 0.5, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => assertSpendAllowed(bad, 0)).toThrow(BudgetExceededError);
      expect(() => assertSpendAllowed(bad, 1)).toThrow(BudgetExceededError);
    }
  });
  it("accepts an exact finite safe boundary and rejects overspending", () => {
    expect(() => assertSpendAllowed(Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)).not.toThrow();
    expect(() => assertSpendAllowed(100, 101)).toThrow(BudgetExceededError);
  });
});
