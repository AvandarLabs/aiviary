import { describe, expect, it } from "vitest";
import { verifyCounts } from "../inputIntegrity.ts";

describe("verifyCounts", () => {
  it("enforces exact relative and absolute floor truncation boundaries", () => {
    const truncatedAtRelative = verifyCounts({
      estimate: 10000,
      raw: 7000,
      usage: { input: 5000, cacheRead: 1500, cacheWrite: 500 },
    });
    expect(truncatedAtRelative.kind).toBe("possible input truncation");
    expect(truncatedAtRelative).toMatchObject({
      estimate: 10000,
      raw: 7000,
      reported: 7000,
      shortfall: 3000,
      threshold: 3000,
    });

    const verifiedAboveRelative = verifyCounts({
      estimate: 10000,
      raw: 7001,
      usage: { input: 5001, cacheRead: 1500, cacheWrite: 500 },
    });
    expect(verifiedAboveRelative.kind).toBe("verified");
    expect(verifiedAboveRelative).toEqual({
      kind: "verified",
      estimate: 10000,
      raw: 7001,
      reported: 7001,
      shortfall: 2999,
      threshold: 3000,
    });

    const truncatedAtFloor = verifyCounts({
      estimate: 5000,
      raw: 2952,
      usage: { input: 2952, cacheRead: 0, cacheWrite: 0 },
    });
    expect(truncatedAtFloor.kind).toBe("possible input truncation");
    expect(truncatedAtFloor).toMatchObject({
      estimate: 5000,
      raw: 2952,
      reported: 2952,
      shortfall: 2048,
      threshold: 2048,
    });

    const verifiedAboveFloor = verifyCounts({
      estimate: 5000,
      raw: 2953,
      usage: { input: 2953, cacheRead: 0, cacheWrite: 0 },
    });
    expect(verifiedAboveFloor.kind).toBe("verified");
    expect(verifiedAboveFloor).toEqual({
      kind: "verified",
      estimate: 5000,
      raw: 2953,
      reported: 2953,
      shortfall: 2047,
      threshold: 2048,
    });
  });

  it("enforces ceiling-rounded relative thresholds, accepts larger reports, and flags gross shortfalls", () => {
    // 6827 * 0.3 = 2048.1 -> ceil = 2049
    expect(
      verifyCounts({
        estimate: 6827,
        raw: 4778,
        usage: { input: 4778, cacheRead: 0, cacheWrite: 0 },
      }),
    ).toMatchObject({
      kind: "possible input truncation",
      shortfall: 2049,
      threshold: 2049,
    });
    expect(
      verifyCounts({
        estimate: 6827,
        raw: 4779,
        usage: { input: 4779, cacheRead: 0, cacheWrite: 0 },
      }),
    ).toEqual({
      kind: "verified",
      estimate: 6827,
      raw: 4779,
      reported: 4779,
      shortfall: 2048,
      threshold: 2049,
    });

    // 10001 * 0.3 = 3000.3 -> ceil = 3001
    expect(
      verifyCounts({
        estimate: 10001,
        raw: 7000,
        usage: { input: 7000, cacheRead: 0, cacheWrite: 0 },
      }),
    ).toMatchObject({
      kind: "possible input truncation",
      shortfall: 3001,
      threshold: 3001,
    });
    expect(
      verifyCounts({
        estimate: 10001,
        raw: 7001,
        usage: { input: 7001, cacheRead: 0, cacheWrite: 0 },
      }),
    ).toEqual({
      kind: "verified",
      estimate: 10001,
      raw: 7001,
      reported: 7001,
      shortfall: 3000,
      threshold: 3001,
    });

    // Larger report than estimate is not a truncation signal.
    expect(
      verifyCounts({
        estimate: 10000,
        raw: 14500,
        usage: { input: 14500, cacheRead: 0, cacheWrite: 0 },
      }),
    ).toEqual({
      kind: "verified",
      estimate: 10000,
      raw: 14500,
      reported: 14500,
      shortfall: -4500,
      threshold: 3000,
    });

    // Gross shortfall fails with possible input truncation.
    expect(
      verifyCounts({
        estimate: 12000,
        raw: 1,
        usage: { input: 1, cacheRead: 0, cacheWrite: 0 },
      }),
    ).toMatchObject({
      kind: "possible input truncation",
      estimate: 12000,
      raw: 1,
      reported: 1,
      shortfall: 11999,
      threshold: 3600,
    });
  });

  it("accepts fully cached inputs and ignores output token variations", () => {
    const lowOutput = verifyCounts({
      estimate: 10000,
      raw: 7001,
      usage: {
        input: 0,
        cacheRead: 7001,
        cacheWrite: 0,
        output: 1,
        totalTokens: 7002,
      },
    });
    const highOutput = verifyCounts({
      estimate: 10000,
      raw: 7001,
      usage: {
        input: 0,
        cacheRead: 7001,
        cacheWrite: 0,
        output: 32000,
        totalTokens: 39001,
      },
    });

    expect(lowOutput).toEqual({
      kind: "verified",
      estimate: 10000,
      raw: 7001,
      reported: 7001,
      shortfall: 2999,
      threshold: 3000,
    });
    expect(highOutput).toEqual(lowOutput);
  });

  it("rejects cache double counting and conflicting raw/final counts", () => {
    const doubleCount = verifyCounts({
      estimate: 10000,
      raw: 7001,
      usage: { input: 7001, cacheRead: 1500, cacheWrite: 500 },
    });
    expect(doubleCount.kind).toBe("input unverified");
    expect(doubleCount.raw).toBe(7001);
    expect(doubleCount.reported).toBe(9001);

    const conflicting = verifyCounts({
      estimate: 10000,
      raw: 7001,
      usage: { input: 7000, cacheRead: 0, cacheWrite: 0 },
    });
    expect(conflicting.kind).toBe("input unverified");
    expect(conflicting.raw).toBe(7001);
    expect(conflicting.reported).toBe(7000);
  });

  it("rejects zero, unsafe, negative, string, fractional, and missing counts", () => {
    const invalidCases: Array<{
      label: string;
      estimate: unknown;
      raw: unknown;
      usage: unknown;
    }> = [
      {
        label: "zero total",
        estimate: 5000,
        raw: 0,
        usage: { input: 0, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "unsafe reconstructed sum",
        estimate: 5000,
        raw: Number.MAX_SAFE_INTEGER,
        usage: { input: Number.MAX_SAFE_INTEGER, cacheRead: 1, cacheWrite: 0 },
      },
      {
        label: "unsafe sum across all three counters",
        estimate: 5000,
        raw: Number.MAX_SAFE_INTEGER,
        usage: {
          input: Number.MAX_SAFE_INTEGER - 1,
          cacheRead: 1,
          cacheWrite: 1,
        },
      },
      {
        label: "negative raw",
        estimate: 5000,
        raw: -1,
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "negative cacheRead compensating input",
        estimate: 10000,
        raw: 7001,
        usage: { input: 7002, cacheRead: -1, cacheWrite: 0 },
      },
      {
        label: "negative cacheWrite",
        estimate: 10000,
        raw: 7001,
        usage: { input: 7002, cacheRead: 0, cacheWrite: -1 },
      },
      {
        label: "string raw",
        estimate: 5000,
        raw: "5000",
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "string input",
        estimate: 5000,
        raw: 5000,
        usage: { input: "5000", cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "fractional raw",
        estimate: 5000,
        raw: 5000.5,
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "fractional counters summing to integer",
        estimate: 10000,
        raw: 7001,
        usage: { input: 7000.5, cacheRead: 0.5, cacheWrite: 0 },
      },
      {
        label: "missing raw",
        estimate: 5000,
        raw: undefined,
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "missing usage",
        estimate: 5000,
        raw: 5000,
        usage: undefined,
      },
      {
        label: "missing cacheWrite",
        estimate: 5000,
        raw: 5000,
        usage: { input: 5000, cacheRead: 0 },
      },
      {
        label: "missing estimate",
        estimate: undefined,
        raw: 5000,
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "non-positive estimate",
        estimate: 0,
        raw: 5000,
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "unsafe raw integer",
        estimate: 5000,
        raw: Number.MAX_SAFE_INTEGER + 1,
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "NaN raw",
        estimate: 5000,
        raw: Number.NaN,
        usage: { input: 5000, cacheRead: 0, cacheWrite: 0 },
      },
      {
        label: "Infinity input",
        estimate: 5000,
        raw: Number.POSITIVE_INFINITY,
        usage: { input: Number.POSITIVE_INFINITY, cacheRead: 0, cacheWrite: 0 },
      },
    ];

    invalidCases.forEach((testCase) => {
      const result = verifyCounts({
        estimate: testCase.estimate,
        raw: testCase.raw,
        usage: testCase.usage,
      });
      expect(result.kind, testCase.label).toBe("input unverified");
    });
  });
});
