import type { Arm } from "../barePi/barePi.ts";
import type { Tier } from "../schedule/schedule.ts";
import { cleanZero } from "../shared/primitives.ts";
import { makeTierBootstrapFromPairs } from "./bootstrap.ts";
import type { NormalizedPair } from "./bootstrap.ts";
import type {
  ArmTierCounts,
  EfficiencyMetricSummary,
  PairedMetricPoint,
  PairObservation,
  TierEfficiency,
  TierSummary,
} from "./reportTypes.ts";

type BuildEfficiencyMetricOptions = {
  jointPairs: readonly NormalizedPair[];
  unit: "ms" | "calls" | "tokens";
  pickA: (pair: Readonly<NormalizedPair>) => number;
  pickB: (pair: Readonly<NormalizedPair>) => number;
};

/** Computes one arm's counts within a tier from its validated pairs. */
function _buildArmTierCounts(
  arm: Arm,
  pairs: readonly NormalizedPair[],
): ArmTierCounts {
  const attempts = pairs.length;
  const timedPasses = pairs.filter((pair) => {
    return arm === "bare-pi" ? pair.aTimedPass : pair.bTimedPass;
  }).length;
  const timeouts = pairs.filter((pair) => {
    return arm === "bare-pi" ? pair.aTimeout : pair.bTimeout;
  }).length;
  const successAfterTimeout = pairs.filter((pair) => {
    return arm === "bare-pi"
      ? pair.aSuccessAfterTimeout
      : pair.bSuccessAfterTimeout;
  }).length;
  const guardAborts = pairs.filter((pair) => {
    return arm === "bare-pi" ? pair.aGuardAbort : pair.bGuardAbort;
  }).length;
  return {
    arm,
    timedPasses,
    attempts,
    passRatePp:
      attempts === 0 ? null : cleanZero((timedPasses / attempts) * 100),
    timeouts,
    successAfterTimeout,
    guardAborts,
    measuredFailures: attempts - timedPasses,
    coverageComplete: attempts,
  };
}

/** Returns an empty unavailable efficiency metric summary for `unit`. */
function _unavailableEfficiencyMetric(
  unit: "ms" | "calls" | "tokens",
): EfficiencyMetricSummary {
  return {
    available: false,
    unit,
    meanA: null,
    meanB: null,
    meanDeltaBMinusA: null,
    magnitude: null,
    relativeChangePct: null,
    pairs: [],
  };
}

/** Computes arithmetic mean of a non-empty numeric list, normalizing `-0`. */
function _mean(values: readonly number[]): number {
  const total = values.reduce((sum, item) => {
    return sum + item;
  }, 0);
  return cleanZero(total / values.length);
}

/** Maps one joint pair into a `PairedMetricPoint` for a chosen metric. */
function _toMetricPoint(
  pair: Readonly<NormalizedPair>,
  pickA: (pair: Readonly<NormalizedPair>) => number,
  pickB: (pair: Readonly<NormalizedPair>) => number,
): PairedMetricPoint {
  const a = pickA(pair);
  const b = pickB(pair);
  const delta = cleanZero(b - a);
  return {
    pairId: pair.pairId,
    task: pair.task,
    round: pair.round,
    a,
    b,
    deltaBMinusA: delta,
    magnitude: cleanZero(Math.abs(delta)),
  };
}

/** Computes paired efficiency summary for one metric on joint solves. */
function _buildEfficiencyMetric(
  options: Readonly<BuildEfficiencyMetricOptions>,
): EfficiencyMetricSummary {
  const { jointPairs, unit, pickA, pickB } = options;
  if (jointPairs.length === 0) {
    return _unavailableEfficiencyMetric(unit);
  }
  const points = jointPairs.map((pair) => {
    return _toMetricPoint(pair, pickA, pickB);
  });
  const meanA = _mean(
    points.map((item) => {
      return item.a;
    }),
  );
  const meanB = _mean(
    points.map((item) => {
      return item.b;
    }),
  );
  const meanDelta = cleanZero(meanB - meanA);
  return {
    available: true,
    unit,
    meanA,
    meanB,
    meanDeltaBMinusA: meanDelta,
    magnitude: cleanZero(Math.abs(meanDelta)),
    relativeChangePct: meanA > 0 ? cleanZero((meanDelta / meanA) * 100) : null,
    pairs: points,
  };
}

/** Converts a `NormalizedPair` into a sanitized `PairObservation`. */
function _pairToObservation(pair: Readonly<NormalizedPair>): PairObservation {
  return {
    pairId: pair.pairId,
    task: pair.task,
    digest: pair.digest,
    round: pair.round,
    pairOrder: pair.pairOrder,
    attemptGroup: pair.attemptGroup,
    aTimedPass: pair.aTimedPass,
    bTimedPass: pair.bTimedPass,
    aSuccessAfterTimeout: pair.aSuccessAfterTimeout,
    bSuccessAfterTimeout: pair.bSuccessAfterTimeout,
    aTimeout: pair.aTimeout,
    bTimeout: pair.bTimeout,
    aGuardAbort: pair.aGuardAbort,
    bGuardAbort: pair.bGuardAbort,
    jointSolve: pair.jointSolve,
    raw: {
      wallMs: [pair.wallMsA, pair.wallMsB],
      requestedCalls: [pair.requestedCallsA, pair.requestedCallsB],
      outputTokens: [pair.outputTokensA, pair.outputTokensB],
      firstPromptTokens: [pair.firstPromptTokensA, pair.firstPromptTokensB],
    },
  };
}

/** Computes joint-solve efficiency block for one tier. */
function _buildTierEfficiency(
  jointPairs: readonly NormalizedPair[],
): TierEfficiency {
  const contributingTasks = new Set(
    jointPairs.map((pair) => {
      return pair.task;
    }),
  ).size;
  return {
    available: jointPairs.length > 0,
    jointCount: jointPairs.length,
    contributingTasks,
    wallMs: _buildEfficiencyMetric({
      jointPairs,
      unit: "ms",
      pickA: (pair) => {
        return pair.wallMsA;
      },
      pickB: (pair) => {
        return pair.wallMsB;
      },
    }),
    requestedCalls: _buildEfficiencyMetric({
      jointPairs,
      unit: "calls",
      pickA: (pair) => {
        return pair.requestedCallsA;
      },
      pickB: (pair) => {
        return pair.requestedCallsB;
      },
    }),
    outputTokens: _buildEfficiencyMetric({
      jointPairs,
      unit: "tokens",
      pickA: (pair) => {
        return pair.outputTokensA;
      },
      pickB: (pair) => {
        return pair.outputTokensB;
      },
    }),
  };
}

/** Computes paired win/loss/both/neither counts and `B - A` pp delta. */
function _buildPairedOutcomeCounts(
  pairs: readonly NormalizedPair[],
  aPasses: number,
  bPasses: number,
): TierSummary["paired"] {
  const both = pairs.filter((pair) => {
    return pair.aTimedPass && pair.bTimedPass;
  }).length;
  const wins = pairs.filter((pair) => {
    return !pair.aTimedPass && pair.bTimedPass;
  }).length;
  const losses = pairs.filter((pair) => {
    return pair.aTimedPass && !pair.bTimedPass;
  }).length;
  const deltaPp =
    pairs.length === 0
      ? null
      : cleanZero(((bPasses - aPasses) / pairs.length) * 100);
  return {
    wins,
    losses,
    both,
    neither: pairs.length - both - wins - losses,
    deltaPp,
  };
}

/** Builds the complete per-tier report block (`inner` or `outer`). */
function _buildTierSummary(
  tier: Tier,
  pairs: readonly NormalizedPair[],
): TierSummary {
  const expectedPairs: 8 | 3 = tier === "inner" ? 8 : 3;
  const armA = _buildArmTierCounts("bare-pi", pairs);
  const armB = _buildArmTierCounts("magpie-legacy", pairs);
  const jointPairs = pairs.filter((pair) => {
    return pair.jointSolve;
  });
  const { intervals, omittedIntervals } = makeTierBootstrapFromPairs(
    tier,
    pairs,
  );
  return {
    tier,
    expectedPairs,
    expectedAttemptsPerArm: expectedPairs,
    validPairs: pairs.length,
    armA,
    armB,
    paired: _buildPairedOutcomeCounts(
      pairs,
      armA.timedPasses,
      armB.timedPasses,
    ),
    efficiency: _buildTierEfficiency(jointPairs),
    observations: pairs.map(_pairToObservation),
    intervals,
    omittedIntervals,
  };
}

/**
 * Builds both per-tier summary blocks (`inner` and `outer`) from resolved
 * valid pairs.
 *
 * @param validPairs Validated pairs across both tiers.
 * @returns Separate `inner` and `outer` tier summaries.
 */
export function buildBothTierSummaries(validPairs: readonly NormalizedPair[]): {
  inner: TierSummary;
  outer: TierSummary;
} {
  return {
    inner: _buildTierSummary(
      "inner",
      validPairs.filter((pair) => {
        return pair.tier === "inner";
      }),
    ),
    outer: _buildTierSummary(
      "outer",
      validPairs.filter((pair) => {
        return pair.tier === "outer";
      }),
    ),
  };
}
