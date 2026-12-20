import { describe, expect, it } from "vitest";
import { bootstrap } from "../bootstrap.ts";
import { buildReport } from "../report.ts";
import {
  buildFullCampaignAttempts,
  makeAttempt,
  makeCampaign,
  makeResources,
  slotsForPair,
} from "./fixtures.ts";

describe("report chronology enforcement (I16 and R6)", () => {
  it("I16: rejects duplicate ordinals and interleaved pairs", () => {
    const campaign = makeCampaign();
    const resources = makeResources();
    const pair1 = slotsForPair("inner-r1-01-inclusive-date-filter");
    const pair2 = slotsForPair("outer-r1-01-constraints-scheduling");

    const dupOrdinalFull = buildFullCampaignAttempts((slot) => {
      const firstArm = slot.pairOrder === "AB" ? "bare-pi" : "magpie-legacy";
      return { outcome: "pass", actualOrder: slot.arm === firstArm ? 1 : 2 };
    });
    const dupSummary = buildReport({
      campaign,
      resources,
      attempts: dupOrdinalFull,
    });
    expect(dupSummary.complete).toBe(false);
    expect(dupSummary.status).toBe("fault");
    expect(dupSummary.completedPairs).toBe(0);
    expect(dupSummary.reasonCodes).toContain("pin_mismatch");
    expect(bootstrap(dupOrdinalFull)).toEqual([]);

    const interleaved = [
      makeAttempt({ slot: pair1[0], outcome: "pass", actualOrder: 1 }),
      makeAttempt({ slot: pair2[0], outcome: "pass", actualOrder: 2 }),
      makeAttempt({ slot: pair1[1], outcome: "pass", actualOrder: 3 }),
      makeAttempt({ slot: pair2[1], outcome: "pass", actualOrder: 4 }),
    ];
    const interleavedSummary = buildReport({
      campaign,
      resources,
      attempts: interleaved,
    });
    expect(interleavedSummary.complete).toBe(false);
    expect(interleavedSummary.status).toBe("fault");
    expect(interleavedSummary.completedPairs).toBe(0);
    expect(interleavedSummary.reasonCodes).toContain("pin_mismatch");
  });

  it("I16: rejects out-of-order retries and out-of-sequence smoke", () => {
    const campaign = makeCampaign();
    const resources = makeResources();
    const pair1 = slotsForPair("inner-r1-01-inclusive-date-filter");
    const pair2 = slotsForPair("outer-r1-01-constraints-scheduling");
    const pair3 = slotsForPair("inner-r1-02-stable-dedupe");

    const badHistories = [
      [
        makeAttempt({
          slot: pair1[0],
          outcome: "pass",
          attemptGroup: 2,
          actualOrder: 1,
        }),
        makeAttempt({
          slot: pair1[1],
          outcome: "pass",
          attemptGroup: 2,
          actualOrder: 2,
        }),
        makeAttempt({
          slot: pair1[0],
          outcome: "interrupted_incomplete",
          attemptGroup: 1,
          actualOrder: 3,
        }),
      ],
      [
        makeAttempt({
          slot: pair1[0],
          outcome: "interrupted_incomplete",
          attemptGroup: 1,
          actualOrder: 1,
        }),
        makeAttempt({ slot: pair2[0], outcome: "pass", actualOrder: 2 }),
        makeAttempt({ slot: pair2[1], outcome: "pass", actualOrder: 3 }),
        makeAttempt({
          slot: pair1[0],
          outcome: "pass",
          attemptGroup: 2,
          actualOrder: 4,
        }),
        makeAttempt({
          slot: pair1[1],
          outcome: "pass",
          attemptGroup: 2,
          actualOrder: 5,
        }),
      ],
      [
        makeAttempt({ slot: pair2[0], outcome: "pass", actualOrder: 1 }),
        makeAttempt({ slot: pair2[1], outcome: "pass", actualOrder: 2 }),
        makeAttempt({ slot: pair1[0], outcome: "pass", actualOrder: 3 }),
        makeAttempt({ slot: pair1[1], outcome: "pass", actualOrder: 4 }),
      ],
      [
        makeAttempt({ slot: pair1[0], outcome: "pass", actualOrder: 1 }),
        makeAttempt({ slot: pair1[1], outcome: "pass", actualOrder: 2 }),
        makeAttempt({ slot: pair3[0], outcome: "pass", actualOrder: 3 }),
        makeAttempt({ slot: pair3[1], outcome: "pass", actualOrder: 4 }),
      ],
    ];
    badHistories.forEach((attempts) => {
      const summary = buildReport({ campaign, resources, attempts });
      expect(summary.complete).toBe(false);
      expect(summary.completedPairs).toBe(0);
      expect(summary.reasonCodes).toContain("pin_mismatch");
    });
  });

  it("R6: rejects second arm after invalid first arm but allows group-2 retry", () => {
    const campaign = makeCampaign();
    const resources = makeResources();
    const pair1 = slotsForPair("inner-r1-01-inclusive-date-filter");

    const validRetry = buildReport({
      campaign,
      resources,
      attempts: [
        makeAttempt({
          slot: pair1[0],
          outcome: "interrupted_incomplete",
          attemptGroup: 1,
          actualOrder: 1,
        }),
        makeAttempt({
          slot: pair1[0],
          outcome: "pass",
          attemptGroup: 2,
          actualOrder: 2,
        }),
        makeAttempt({
          slot: pair1[1],
          outcome: "pass",
          attemptGroup: 2,
          actualOrder: 3,
        }),
      ],
    });
    expect(validRetry.completedPairs).toBe(1);
    expect(validRetry.reasonCodes).not.toContain("pin_mismatch");

    const illegalSecondArm = [
      makeAttempt({
        slot: pair1[0],
        outcome: "interrupted_incomplete",
        attemptGroup: 1,
        actualOrder: 1,
      }),
      makeAttempt({
        slot: pair1[1],
        outcome: "pass",
        attemptGroup: 1,
        actualOrder: 2,
      }),
      makeAttempt({
        slot: pair1[0],
        outcome: "pass",
        attemptGroup: 2,
        actualOrder: 3,
      }),
      makeAttempt({
        slot: pair1[1],
        outcome: "pass",
        attemptGroup: 2,
        actualOrder: 4,
      }),
    ];
    const rejected = buildReport({
      campaign,
      resources,
      attempts: illegalSecondArm,
    });
    expect(rejected.complete).toBe(false);
    expect(rejected.status).toBe("fault");
    expect(rejected.completedPairs).toBe(0);
    expect(rejected.reasonCodes).toContain("pin_mismatch");
    expect(bootstrap(illegalSecondArm)).toEqual([]);

    const validSecondFault = buildReport({
      campaign,
      resources,
      attempts: [
        makeAttempt({
          slot: pair1[0],
          outcome: "pass",
          attemptGroup: 1,
          actualOrder: 1,
        }),
        makeAttempt({
          slot: pair1[1],
          outcome: "interrupted_incomplete",
          attemptGroup: 1,
          actualOrder: 2,
        }),
        makeAttempt({
          slot: pair1[0],
          outcome: "pass",
          attemptGroup: 2,
          actualOrder: 3,
        }),
        makeAttempt({
          slot: pair1[1],
          outcome: "pass",
          attemptGroup: 2,
          actualOrder: 4,
        }),
      ],
    });
    expect(validSecondFault.completedPairs).toBe(1);
    expect(validSecondFault.reasonCodes).not.toContain("pin_mismatch");
  });
});
