import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { saveEvidence } from "../../evidence/evidence.ts";
import type { Attempt } from "../../evidence/schemas.ts";
import { BOOTSTRAP_DRAWS } from "../bootstrap.ts";
import { buildReport } from "../report.ts";
import {
  buildFullCampaignAttempts,
  makeAttempt,
  makeCampaign,
  makeResources,
  slotsForPair,
} from "./fixtures.ts";

/** Builds the 4-pair inner round-1 fixture plus required outer smoke pair. */
function _buildFourPairUnitFixture(): Attempt[] {
  const pair1 = slotsForPair("inner-r1-01-inclusive-date-filter");
  const outerSmoke = slotsForPair("outer-r1-01-constraints-scheduling");
  const pair2 = slotsForPair("inner-r1-02-stable-dedupe");
  const pair3 = slotsForPair("inner-r1-03-csv-quoted-fields");
  const pair4 = slotsForPair("inner-r1-04-cli-exit-status");
  return [
    makeAttempt({
      slot: pair1[0],
      outcome: "pass",
      elapsedMs: 100,
      requestedCalls: 4,
      outputTokens: 500,
    }),
    makeAttempt({
      slot: pair1[1],
      outcome: "pass",
      elapsedMs: 80,
      requestedCalls: 2,
      outputTokens: 400,
    }),
    makeAttempt({ slot: outerSmoke[0], outcome: "fail", elapsedMs: 110 }),
    makeAttempt({ slot: outerSmoke[1], outcome: "fail", elapsedMs: 115 }),
    makeAttempt({ slot: pair2[0], outcome: "pass", elapsedMs: 120 }),
    makeAttempt({ slot: pair2[1], outcome: "timeout_reward_1" }),
    makeAttempt({ slot: pair3[0], outcome: "guard_abort", elapsedMs: 140 }),
    makeAttempt({ slot: pair3[1], outcome: "fail", elapsedMs: 160 }),
    makeAttempt({ slot: pair4[0], outcome: "fail", elapsedMs: 200 }),
    makeAttempt({ slot: pair4[1], outcome: "fail", elapsedMs: 210 }),
  ];
}

describe("paired report metrics, edge cases, and determinism", () => {
  it("keeps losses and compares only joint successes", () => {
    const summary = buildReport({
      campaign: makeCampaign(),
      resources: makeResources(),
      attempts: _buildFourPairUnitFixture(),
    });
    const inner = summary.tiers.inner;
    expect([
      inner.armA.timedPasses,
      inner.armB.timedPasses,
      inner.paired.deltaPp,
      inner.efficiency.jointCount,
    ]).toEqual([1, 2, 25, 1]);
    expect(inner.armA.attempts).toBe(4);
    expect(inner.armB.attempts).toBe(4);
    expect(inner.armA.timeouts).toBe(1);
    expect(inner.armA.successAfterTimeout).toBe(1);
    expect(inner.armA.guardAborts).toBe(1);
    expect(inner.paired).toEqual({
      wins: 1,
      losses: 0,
      both: 1,
      neither: 2,
      deltaPp: 25,
    });
    expect(inner.efficiency.wallMs).toEqual({
      available: true,
      unit: "ms",
      meanA: 100,
      meanB: 80,
      meanDeltaBMinusA: -20,
      magnitude: 20,
      relativeChangePct: -20,
      pairs: [
        {
          pairId: "inner-r1-01-inclusive-date-filter",
          task: "inclusive-date-filter",
          round: 1,
          a: 100,
          b: 80,
          deltaBMinusA: -20,
          magnitude: 20,
        },
      ],
    });
    expect(inner.efficiency.requestedCalls.meanDeltaBMinusA).toBe(-2);
    expect(inner.efficiency.requestedCalls.relativeChangePct).toBe(-50);
    expect(inner.efficiency.outputTokens.meanDeltaBMinusA).toBe(-100);
    expect(inner.efficiency.outputTokens.relativeChangePct).toBe(-20);
  });

  it("reports pass interval on 4 tasks and marks partial fixture incomplete", () => {
    const summary = buildReport({
      campaign: makeCampaign(),
      resources: makeResources(),
      attempts: _buildFourPairUnitFixture(),
    });
    const inner = summary.tiers.inner;
    const passInterval = inner.intervals.find((item) => {
      return item.metric === "passRateDeltaPp";
    });
    expect(passInterval?.contributingTasks).toBe(4);
    expect(passInterval?.usableDraws).toBe(BOOTSTRAP_DRAWS);
    expect(
      inner.intervals.filter((item) => {
        return item.metric !== "passRateDeltaPp";
      }),
    ).toEqual([]);
    expect(summary.complete).toBe(false);
    expect(summary.exitCode).toBe(1);
    expect(summary.completedPairs).toBe(5);
    expect(summary.missingSlots.length).toBe(12);
  });

  it("handles all losses and disjoint wins cleanly", () => {
    const campaign = makeCampaign();
    const resources = makeResources();
    const allLosses = buildFullCampaignAttempts(() => {
      return { outcome: "fail", elapsedMs: 300 };
    });
    const lossSummary = buildReport({
      campaign,
      resources,
      attempts: allLosses,
    });
    expect(lossSummary.complete).toBe(true);
    expect(lossSummary.exitCode).toBe(0);
    expect(lossSummary.completedPairs).toBe(11);
    expect(lossSummary.missingSlots).toEqual([]);
    expect(lossSummary.tiers.inner.efficiency.available).toBe(false);
    expect(lossSummary.tiers.inner.efficiency.wallMs.meanA).toBeNull();
    expect(lossSummary.tiers.outer.efficiency.available).toBe(false);

    const disjointAttempts = buildFullCampaignAttempts((slot) => {
      if (
        slot.pairId === "inner-r1-01-inclusive-date-filter" &&
        slot.arm === "bare-pi"
      ) {
        return { outcome: "pass" };
      }
      if (
        slot.pairId === "inner-r1-02-stable-dedupe" &&
        slot.arm === "magpie-legacy"
      ) {
        return { outcome: "pass" };
      }
      return { outcome: "fail" };
    });
    const disjointSummary = buildReport({
      campaign,
      resources,
      attempts: disjointAttempts,
    });
    expect(disjointSummary.tiers.inner.paired.wins).toBe(1);
    expect(disjointSummary.tiers.inner.paired.losses).toBe(1);
    expect(disjointSummary.tiers.inner.efficiency.available).toBe(false);
    expect(disjointSummary.tiers.inner.efficiency.jointCount).toBe(0);
  });

  it("handles zero A mean with finite signed diff and null relative pct", () => {
    const zeroAMeanAttempts = buildFullCampaignAttempts((slot) => {
      if (
        slot.pairId === "inner-r1-01-inclusive-date-filter" ||
        slot.pairId === "inner-r1-02-stable-dedupe"
      ) {
        return {
          outcome: "pass",
          elapsedMs: slot.arm === "bare-pi" ? 100 : 90,
          requestedCalls: slot.arm === "bare-pi" ? 0 : 2,
          outputTokens: slot.arm === "bare-pi" ? 100 : 120,
        };
      }
      return { outcome: "fail" };
    });
    const zeroSummary = buildReport({
      campaign: makeCampaign(),
      resources: makeResources(),
      attempts: zeroAMeanAttempts,
    });
    const calls = zeroSummary.tiers.inner.efficiency.requestedCalls;
    expect(calls.available).toBe(true);
    expect(calls.meanA).toBe(0);
    expect(calls.meanB).toBe(2);
    expect(calls.meanDeltaBMinusA).toBe(2);
    expect(calls.magnitude).toBe(2);
    expect(calls.relativeChangePct).toBeNull();
    expect(
      zeroSummary.tiers.inner.intervals.find((item) => {
        return item.metric === "requestedCallsRelativePct";
      }),
    ).toBeUndefined();
    expect(
      zeroSummary.tiers.inner.intervals.find((item) => {
        return item.metric === "requestedCallsDelta";
      }),
    ).toBeDefined();
  });

  it("produces deterministic output bytes and persists via saveEvidence", async () => {
    const campaign = makeCampaign();
    const resources = makeResources();
    const ordered = buildFullCampaignAttempts((slot) => {
      return {
        outcome: slot.order % 3 === 0 ? "fail" : "pass",
        elapsedMs: 100 + slot.order * 10,
        requestedCalls: 2 + (slot.order % 3),
        outputTokens: 200 + slot.order * 5,
      };
    });
    const first = buildReport({ campaign, resources, attempts: ordered });
    const second = buildReport({
      campaign,
      resources,
      attempts: [...ordered].reverse(),
    });
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(second.summarySha256).toBe(first.summarySha256);

    const sandbox = await realpath(
      await mkdtemp(join(tmpdir(), "magpie-rep-save-")),
    );
    try {
      await saveEvidence({
        out: join(sandbox, "campaign"),
        kind: "summary",
        value: first,
      });
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  });
});
