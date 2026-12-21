import { describe, expect, it } from "vitest";
import { makeTimeoutSecondsFromBudget } from "./makeTimeoutSecondsFromBudget.ts";

describe("makeTimeoutSecondsFromBudget", () => {
  it("defaults to 120 seconds when requested is undefined or omitted", () => {
    expect(
      makeTimeoutSecondsFromBudget({
        requested: undefined,
        remainingMs: 900_000,
      }),
    ).toBe(120);
    expect(makeTimeoutSecondsFromBudget({ remainingMs: 900_000 })).toBe(120);
  });

  it("caps excessive requested seconds at 600 and preserves exact 600", () => {
    expect(
      makeTimeoutSecondsFromBudget({ requested: 600, remainingMs: 900_000 }),
    ).toBe(600);
    expect(
      makeTimeoutSecondsFromBudget({ requested: 900, remainingMs: 900_000 }),
    ).toBe(600);
    expect(
      makeTimeoutSecondsFromBudget({
        requested: Number.MAX_VALUE,
        remainingMs: 900_000,
      }),
    ).toBe(600);
  });

  it("preserves smaller fractional seconds and clamps to remaining ms after approval", () => {
    expect(
      makeTimeoutSecondsFromBudget({ requested: 0.25, remainingMs: 900_000 }),
    ).toBe(0.25);
    expect(
      makeTimeoutSecondsFromBudget({ requested: 8, remainingMs: 1_250 }),
    ).toBe(1.25);
    expect(
      makeTimeoutSecondsFromBudget({
        requested: undefined,
        remainingMs: 45_500,
      }),
    ).toBe(45.5);
    expect(
      makeTimeoutSecondsFromBudget({ requested: 600, remainingMs: 500 }),
    ).toBe(0.5);
  });

  it("refuses zero, negative, nonfinite, wrong-type, and exhausted inputs", () => {
    expect(
      makeTimeoutSecondsFromBudget({ requested: 0, remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(
      makeTimeoutSecondsFromBudget({ requested: -0, remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(
      makeTimeoutSecondsFromBudget({ requested: -5, remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(
      makeTimeoutSecondsFromBudget({
        requested: Number.NaN,
        remainingMs: 900_000,
      }),
    ).toBeUndefined();
    expect(
      makeTimeoutSecondsFromBudget({
        requested: Number.POSITIVE_INFINITY,
        remainingMs: 900_000,
      }),
    ).toBeUndefined();
    expect(
      makeTimeoutSecondsFromBudget({
        requested: Number.NEGATIVE_INFINITY,
        remainingMs: 900_000,
      }),
    ).toBeUndefined();
    expect(
      makeTimeoutSecondsFromBudget({ requested: "30", remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(
      makeTimeoutSecondsFromBudget({ requested: null, remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(
      makeTimeoutSecondsFromBudget({ requested: true, remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(
      makeTimeoutSecondsFromBudget({ requested: {}, remainingMs: 900_000 }),
    ).toBeUndefined();
    expect(
      makeTimeoutSecondsFromBudget({ requested: 10, remainingMs: 0 }),
    ).toBeUndefined();
    expect(
      makeTimeoutSecondsFromBudget({ requested: 10, remainingMs: -500 }),
    ).toBeUndefined();
    expect(
      makeTimeoutSecondsFromBudget({ requested: 10, remainingMs: Number.NaN }),
    ).toBeUndefined();
    expect(
      makeTimeoutSecondsFromBudget({
        requested: 10,
        remainingMs: Number.POSITIVE_INFINITY,
      }),
    ).toBeUndefined();
    expect(
      makeTimeoutSecondsFromBudget({
        requested: 10,
        remainingMs: Number.MIN_VALUE,
      }),
    ).toBeUndefined();
    // Intentionally bypasses TS typing to verify Zod rejects non-number input.
    expect(
      makeTimeoutSecondsFromBudget({
        requested: 10,
        remainingMs: "900000" as unknown as number,
      }),
    ).toBeUndefined();
  });
});
