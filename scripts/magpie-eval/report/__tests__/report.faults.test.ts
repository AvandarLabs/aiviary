import { describe, expect, it } from "vitest";
import { ATTEMPT_SCHEMA } from "../../evidence/schemas.ts";
import type { Attempt } from "../../evidence/schemas.ts";
import { isCompleteMeasuredRow, normalizePairRows } from "../bootstrap.ts";
import { buildReport } from "../report.ts";
import {
  ALL_SLOTS,
  buildFullCampaignAttempts,
  DIG_A,
  DIG_B,
  makeAttempt,
  makeCampaign,
  makeResources,
  slotsForPair,
} from "./fixtures.ts";

describe("report pin validation, fault handling, and field invariants", () => {
  it("flags mismatched hashes, duplicate groups, wrong order, and retries", () => {
    const campaign = makeCampaign();
    const resources = makeResources();
    const pair1 = slotsForPair("inner-r1-01-inclusive-date-filter");
    const outerSmoke = slotsForPair("outer-r1-01-constraints-scheduling");

    const mismatchHash = buildReport({
      campaign,
      resources,
      attempts: [
        makeAttempt({
          slot: pair1[0],
          outcome: "pass",
          fixtureOrInstructionHash: DIG_A,
        }),
        makeAttempt({
          slot: pair1[1],
          outcome: "pass",
          fixtureOrInstructionHash: DIG_B,
        }),
      ],
    });
    expect(mismatchHash.complete).toBe(false);
    expect(mismatchHash.completedPairs).toBe(0);
    expect(mismatchHash.reasonCodes).toContain("pin_mismatch");

    const dupGroup = buildReport({
      campaign,
      resources,
      attempts: [
        makeAttempt({
          slot: pair1[0],
          outcome: "fail",
          attemptGroup: 1,
          actualOrder: 1,
        }),
        makeAttempt({
          slot: pair1[1],
          outcome: "fail",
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
    expect(dupGroup.completedPairs).toBe(0);
    expect(dupGroup.reasonCodes).toContain("pin_mismatch");

    const wrongOrder = buildReport({
      campaign,
      resources,
      attempts: [
        makeAttempt({ slot: pair1[0], outcome: "pass", actualOrder: 2 }),
        makeAttempt({ slot: pair1[1], outcome: "pass", actualOrder: 1 }),
      ],
    });
    expect(wrongOrder.completedPairs).toBe(0);
    expect(wrongOrder.reasonCodes).toContain("pin_mismatch");

    const repaired = buildReport({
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
        makeAttempt({
          slot: outerSmoke[0],
          outcome: "interrupted_incomplete",
          attemptGroup: 1,
          actualOrder: 4,
        }),
      ],
    });
    expect(repaired.completedPairs).toBe(1);
    expect(repaired.invalidGroups.length).toBe(2);
    expect(repaired.reasonCodes).toContain("drain_failed");
  });

  it("flags schedule, arm, config, campaign, and budget violations", () => {
    const campaign = makeCampaign();
    const resources = makeResources();
    const pair1 = slotsForPair("inner-r1-01-inclusive-date-filter");

    const badSchedule = buildReport({
      campaign: makeCampaign({ scheduleId: "f".repeat(64) }),
      resources,
      attempts: buildFullCampaignAttempts(() => {
        return { outcome: "pass" };
      }),
    });
    expect(badSchedule.complete).toBe(false);
    expect(badSchedule.reasonCodes).toContain("pin_mismatch");

    const badCases = [
      [
        makeAttempt({ slot: pair1[0], outcome: "pass" }),
        makeAttempt({ slot: pair1[0], outcome: "pass" }),
        makeAttempt({ slot: pair1[1], outcome: "pass" }),
      ],
      [
        makeAttempt({
          slot: pair1[0],
          outcome: "pass",
          configId: "9".repeat(64),
        }),
        makeAttempt({ slot: pair1[1], outcome: "pass" }),
      ],
      [
        makeAttempt({
          slot: pair1[0],
          outcome: "pass",
          campaignId: "run-other99",
        }),
        makeAttempt({ slot: pair1[1], outcome: "pass" }),
      ],
    ];
    badCases.forEach((attempts) => {
      const summary = buildReport({ campaign, resources, attempts });
      expect(summary.completedPairs).toBe(0);
      expect(summary.reasonCodes).toContain("pin_mismatch");
    });

    const overBudget = buildReport({
      campaign,
      resources,
      attempts: [
        makeAttempt({
          slot: pair1[0],
          outcome: "pass",
          elapsedMs: pair1[0].agentSeconds * 1000 + 1,
        }),
        makeAttempt({ slot: pair1[1], outcome: "pass" }),
      ],
    });
    expect(overBudget.tiers.inner.armA.timedPasses).toBe(0);
    expect(overBudget.tiers.inner.armB.timedPasses).toBe(1);
  });

  it("flags missing arm pins and foreign or unscheduled rows", () => {
    const campaign = makeCampaign();
    const resources = makeResources();
    const pair1 = slotsForPair("inner-r1-01-inclusive-date-filter");
    const fullAttempts = buildFullCampaignAttempts(() => {
      return { outcome: "pass" };
    });

    for (const resList of [
      [],
      resources.filter((item) => {
        return item.arm === "bare-pi";
      }),
    ]) {
      const summary = buildReport({
        campaign,
        resources: resList,
        attempts: fullAttempts,
      });
      expect(summary.complete).toBe(false);
      expect(summary.completedPairs).toBe(0);
      expect(summary.reasonCodes).toContain("pin_mismatch");
    }

    const extraRows = [
      makeAttempt({
        slot: pair1[0],
        outcome: "pass",
        campaignId: "run-foreign99",
        attemptGroup: 9,
        actualOrder: 99,
      }),
      makeAttempt({
        slot: {
          ...ALL_SLOTS[2]!,
          pairId: "outer-r2-01-constraints-scheduling",
          round: 2,
        },
        outcome: "pass",
        attemptGroup: 1,
        actualOrder: 100,
      }),
    ];
    for (const extraRow of extraRows) {
      const summary = buildReport({
        campaign,
        resources,
        attempts: [...fullAttempts, extraRow],
      });
      expect(summary.complete).toBe(false);
      expect(summary.status).toBe("fault");
      expect(summary.reasonCodes).toContain("pin_mismatch");
    }
  });

  it("N7 & N2: rejects unknown/mismatched fields on valid rows only", () => {
    const campaign = makeCampaign();
    const resources = makeResources();
    const fullAttempts = buildFullCampaignAttempts(() => {
      return { outcome: "pass" };
    });
    const pair1 = slotsForPair("inner-r1-01-inclusive-date-filter");
    const validA = makeAttempt({
      slot: pair1[0],
      outcome: "pass",
      actualOrder: 1,
    });
    const validB = makeAttempt({
      slot: pair1[1],
      outcome: "pass",
      actualOrder: 2,
    });
    const unknownVal = {
      status: "unknown" as const,
      reason: "unobserved" as const,
    };

    const unknownPairedBytesRow = {
      ...validA,
      pairedOverheadInputs: {
        ...validA.pairedOverheadInputs,
        taskBytes: unknownVal,
      },
    } as Attempt;
    expect(isCompleteMeasuredRow(unknownPairedBytesRow)).toBe(false);
    expect(normalizePairRows([unknownPairedBytesRow, validB]).ok).toBe(false);
    expect(ATTEMPT_SCHEMA.safeParse(unknownPairedBytesRow).success).toBe(false);
    expect(() => {
      buildReport({
        campaign,
        resources,
        attempts: [unknownPairedBytesRow, ...fullAttempts.slice(1)],
      });
    }).toThrow();

    const mismatchedRow: Attempt = {
      ...validA,
      pairedOverheadInputs: {
        ...validA.pairedOverheadInputs,
        taskBytes: Number(validA.taskBytes) + 1,
      },
    };
    expect(isCompleteMeasuredRow(mismatchedRow)).toBe(false);
    expect(normalizePairRows([mismatchedRow, validB]).ok).toBe(false);
    expect(ATTEMPT_SCHEMA.safeParse(mismatchedRow).success).toBe(false);

    const invalidValidRows: unknown[] = [
      {
        ...validA,
        execution: { ...validA.execution, supervisorTimeout: unknownVal },
      },
      {
        ...validA,
        execution: { ...validA.execution, nativeTimeout: unknownVal },
      },
      { ...validA, startedAtUtc: unknownVal },
      { ...validA, reloaded: unknownVal },
    ];
    invalidValidRows.forEach((candidate) => {
      expect(ATTEMPT_SCHEMA.safeParse(candidate).success).toBe(false);
      expect(isCompleteMeasuredRow(candidate as Attempt)).toBe(false);
    });

    const faultRow = {
      ...makeAttempt({
        slot: pair1[0],
        outcome: "interrupted_incomplete",
        actualOrder: 1,
      }),
      valid: false,
      reloaded: unknownVal,
      startedAtUtc: unknownVal,
      reservedAtUtc: "2026-12-19T05:00:00.000Z",
      taskBytes: unknownVal,
      pairedOverheadInputs: {
        ...validA.pairedOverheadInputs,
        taskBytes: unknownVal,
      },
      execution: {
        ...validA.execution,
        supervisorTimeout: unknownVal,
        nativeTimeout: unknownVal,
        lastObservedPhase: "dispatching" as const,
      },
    };
    expect(ATTEMPT_SCHEMA.safeParse(faultRow).success).toBe(true);
    expect(isCompleteMeasuredRow(faultRow as Attempt)).toBe(false);
  });
});
