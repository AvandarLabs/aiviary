import { describe, expect, it } from "vitest";
import type { Attempt } from "../../evidence/schemas.ts";
import { BOOTSTRAP_SEED, bootstrap, xorshift32Step } from "../bootstrap.ts";
import { makeAttempt, slotsForPair } from "./fixtures.ts";

describe("clustered bootstrap PRNG and source-task multiplicity", () => {
  it("pins xorshift32 seed 20261218 and preserves draw multiplicity", () => {
    let expected = BOOTSTRAP_SEED >>> 0;
    expected = (expected ^ (expected << 13)) >>> 0;
    expected = (expected ^ (expected >>> 17)) >>> 0;
    expected = (expected ^ (expected << 5)) >>> 0;
    expect(xorshift32Step(BOOTSTRAP_SEED)).toBe(expected);

    const t1r1 = slotsForPair("inner-r1-01-inclusive-date-filter");
    const t1r2 = slotsForPair("inner-r2-01-inclusive-date-filter");
    const t2r1 = slotsForPair("inner-r1-02-stable-dedupe");
    const t2r2 = slotsForPair("inner-r2-02-stable-dedupe");
    const rows: Attempt[] = [
      makeAttempt({ slot: t1r1[0], outcome: "fail" }),
      makeAttempt({ slot: t1r1[1], outcome: "pass" }),
      makeAttempt({ slot: t1r2[0], outcome: "pass", elapsedMs: 80 }),
      makeAttempt({ slot: t1r2[1], outcome: "pass", elapsedMs: 100 }),
      makeAttempt({ slot: t2r1[0], outcome: "fail" }),
      makeAttempt({ slot: t2r1[1], outcome: "pass" }),
      makeAttempt({ slot: t2r2[0], outcome: "pass", elapsedMs: 100 }),
      makeAttempt({ slot: t2r2[1], outcome: "pass", elapsedMs: 60 }),
    ];

    const intervals = bootstrap(rows);
    const passCi = intervals.find((item) => {
      return item.tier === "inner" && item.metric === "passRateDeltaPp";
    });
    expect(passCi).toBeDefined();
    expect(passCi?.seed).toBe(20261218);
    expect(passCi?.draws).toBe(10000);
    expect(passCi?.usableDraws).toBe(10000);
    expect(passCi?.contributingTasks).toBe(2);
    expect(passCi?.lower).toBe(-50);
    expect(passCi?.upper).toBe(50);
  });

  it("omits efficiency intervals when fewer than two source tasks solve", () => {
    const t1r1 = slotsForPair("inner-r1-01-inclusive-date-filter");
    const t1r2 = slotsForPair("inner-r2-01-inclusive-date-filter");
    const t2r1 = slotsForPair("inner-r1-02-stable-dedupe");
    const t2r2 = slotsForPair("inner-r2-02-stable-dedupe");
    const singleTaskJoint: Attempt[] = [
      makeAttempt({ slot: t1r1[0], outcome: "pass", elapsedMs: 100 }),
      makeAttempt({ slot: t1r1[1], outcome: "pass", elapsedMs: 80 }),
      makeAttempt({ slot: t1r2[0], outcome: "pass", elapsedMs: 120 }),
      makeAttempt({ slot: t1r2[1], outcome: "pass", elapsedMs: 90 }),
      makeAttempt({ slot: t2r1[0], outcome: "fail" }),
      makeAttempt({ slot: t2r1[1], outcome: "fail" }),
      makeAttempt({ slot: t2r2[0], outcome: "fail" }),
      makeAttempt({ slot: t2r2[1], outcome: "fail" }),
    ];
    const singleTaskIntervals = bootstrap(singleTaskJoint);
    expect(
      singleTaskIntervals.filter((item) => {
        return item.metric !== "passRateDeltaPp";
      }),
    ).toEqual([]);
  });
});
