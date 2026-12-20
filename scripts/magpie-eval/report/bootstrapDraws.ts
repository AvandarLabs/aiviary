import { ATTEMPT_SCHEMA } from "../evidence/schemas.ts";
import type { Attempt } from "../evidence/schemas.ts";
import { INNER_FIXTURE_IDS } from "../fixtures/fixtures.ts";
import { OUTER_TASK_IDS } from "../schedule/schedule.ts";
import type { TaskId, Tier } from "../schedule/schedule.ts";
import { cleanZero } from "../shared/primitives.ts";
import {
  BOOTSTRAP_DRAWS,
  BOOTSTRAP_SEED,
  INTERVAL_METRICS,
  summarizeBuckets,
  xorshift32Step,
} from "./bootstrapStats.ts";
import type {
  Interval,
  IntervalMetric,
  MetricDrawBuckets,
  OmittedInterval,
} from "./bootstrapStats.ts";
import { validateStandaloneRowChronology } from "./chronology.ts";
import { normalizePairRows } from "./pairNormalize.ts";
import type { NormalizedPair } from "./pairNormalize.ts";

const UINT32_MODULO = 4294967296;

type PushJointMetricOptions = {
  sumA: number;
  sumB: number;
  numJointPairs: number;
  deltaKey: IntervalMetric;
  relKey: IntervalMetric;
  buckets: MetricDrawBuckets;
};

/** Appends one efficiency metric delta and nonzero-A relative % for a draw. */
function _pushJointMetric(options: Readonly<PushJointMetricOptions>): void {
  const meanA = options.sumA / options.numJointPairs;
  const meanB = options.sumB / options.numJointPairs;
  const delta = meanB - meanA;
  options.buckets[options.deltaKey].push(cleanZero(delta));
  if (meanA > 0) {
    options.buckets[options.relKey].push(cleanZero((delta / meanA) * 100));
  }
}

/** Sums wall, call, and output-token totals across jointly solved pairs. */
function _sumJointPairs(jointPairs: readonly NormalizedPair[]): {
  wallA: number;
  wallB: number;
  callsA: number;
  callsB: number;
  tokensA: number;
  tokensB: number;
} {
  return jointPairs.reduce(
    (acc, pair) => {
      return {
        wallA: acc.wallA + pair.wallMsA,
        wallB: acc.wallB + pair.wallMsB,
        callsA: acc.callsA + pair.requestedCallsA,
        callsB: acc.callsB + pair.requestedCallsB,
        tokensA: acc.tokensA + pair.outputTokensA,
        tokensB: acc.tokensB + pair.outputTokensB,
      };
    },
    { wallA: 0, wallB: 0, callsA: 0, callsB: 0, tokensA: 0, tokensB: 0 },
  );
}

/** Records one draw's joint-solve efficiency stats into `buckets`. */
function _recordJointDrawStats(
  jointPairs: readonly NormalizedPair[],
  buckets: MetricDrawBuckets,
): void {
  const numJointPairs = jointPairs.length;
  if (numJointPairs === 0) {
    return;
  }
  const totals = _sumJointPairs(jointPairs);
  const specs: ReadonlyArray<
    readonly [number, number, IntervalMetric, IntervalMetric]
  > = [
    [totals.wallA, totals.wallB, "wallMsDelta", "wallMsRelativePct"],
    [
      totals.callsA,
      totals.callsB,
      "requestedCallsDelta",
      "requestedCallsRelativePct",
    ],
    [
      totals.tokensA,
      totals.tokensB,
      "outputTokensDelta",
      "outputTokensRelativePct",
    ],
  ];
  specs.forEach(([sumA, sumB, deltaKey, relKey]) => {
    _pushJointMetric({
      sumA,
      sumB,
      numJointPairs,
      deltaKey,
      relKey,
      buckets,
    });
  });
}

/** Executes 10,000 clustered draws for one tier's task buckets. */
function _runTierBootstrapDraws(
  taskBuckets: ReadonlyArray<{ task: TaskId; pairs: NormalizedPair[] }>,
  computeJoint: boolean,
): MetricDrawBuckets {
  const buckets: MetricDrawBuckets = {
    passRateDeltaPp: [],
    wallMsDelta: [],
    wallMsRelativePct: [],
    requestedCallsDelta: [],
    requestedCallsRelativePct: [],
    outputTokensDelta: [],
    outputTokensRelativePct: [],
  };
  const taskCount = taskBuckets.length;
  let state = BOOTSTRAP_SEED >>> 0;
  Array.from({ length: BOOTSTRAP_DRAWS }).forEach(() => {
    const sampled: NormalizedPair[] = [];
    Array.from({ length: taskCount }).forEach(() => {
      state = xorshift32Step(state);
      const index = Math.floor((state / UINT32_MODULO) * taskCount);
      taskBuckets[index]!.pairs.forEach((pair) => {
        sampled.push(pair);
      });
    });
    const aPass = sampled.filter((pair) => {
      return pair.aTimedPass;
    }).length;
    const bPass = sampled.filter((pair) => {
      return pair.bTimedPass;
    }).length;
    buckets.passRateDeltaPp.push(
      cleanZero(((bPass - aPass) / sampled.length) * 100),
    );
    if (computeJoint) {
      const joint = sampled.filter((pair) => {
        return pair.jointSolve;
      });
      _recordJointDrawStats(joint, buckets);
    }
  });
  return buckets;
}

/** Groups one tier's valid pairs by task ID in canonical schedule order. */
function _buildOrderedTaskBuckets(
  tier: Tier,
  pairs: readonly NormalizedPair[],
): Array<{ task: TaskId; pairs: NormalizedPair[] }> {
  const canonicalOrder: readonly TaskId[] =
    tier === "inner" ? INNER_FIXTURE_IDS : OUTER_TASK_IDS;
  return canonicalOrder
    .map((task) => {
      return {
        task,
        pairs: pairs.filter((pair) => {
          return pair.task === task;
        }),
      };
    })
    .filter((entry) => {
      return entry.pairs.length > 0;
    });
}

/**
 * Computes clustered 95% bootstrap intervals for one tier's validated pairs
 * using xorshift32 seed 20261218 over 10,000 draws, omitting metrics with
 * fewer than two contributing source tasks.
 *
 * @param tier Evaluation tier (`"inner"` or `"outer"`).
 * @param pairs Validated pairs belonging to `tier`.
 * @returns Computed intervals and omitted-interval metadata.
 */
export function makeTierBootstrapFromPairs(
  tier: Tier,
  pairs: readonly NormalizedPair[],
): { intervals: Interval[]; omittedIntervals: OmittedInterval[] } {
  const taskBuckets = _buildOrderedTaskBuckets(tier, pairs);
  const passTasks = taskBuckets.length;
  const jointTasks = taskBuckets.filter((bucket) => {
    return bucket.pairs.some((pair) => {
      return pair.jointSolve;
    });
  }).length;
  if (passTasks < 2) {
    return {
      intervals: [],
      omittedIntervals: INTERVAL_METRICS.map((metric) => {
        return {
          tier,
          metric,
          contributingTasks:
            metric === "passRateDeltaPp" ? passTasks : jointTasks,
          usableDraws: 0,
          reason: "insufficient_source_tasks",
        };
      }),
    };
  }
  const buckets = _runTierBootstrapDraws(taskBuckets, jointTasks >= 2);
  return summarizeBuckets({ tier, buckets, passTasks, jointTasks });
}

/** Extracts uniquely valid normalized pairs from `Attempt[]` rows. */
function _extractValidPairsFromRows(
  rows: readonly Attempt[],
): NormalizedPair[] {
  const validated = rows.map((row) => {
    return ATTEMPT_SCHEMA.parse(row);
  });
  if (!validateStandaloneRowChronology(validated).ok) {
    return [];
  }
  const byGroup = new Map<string, Attempt[]>();
  validated.forEach((row) => {
    const key = `${row.campaignId}::${row.slot.pairId}::${row.attemptGroup}`;
    const existing = byGroup.get(key) ?? [];
    existing.push(row);
    byGroup.set(key, existing);
  });
  const validByPair = new Map<string, NormalizedPair[]>();
  byGroup.forEach((groupRows) => {
    const normalized = normalizePairRows(groupRows);
    if (normalized.ok) {
      const list = validByPair.get(normalized.pair.pairId) ?? [];
      list.push(normalized.pair);
      validByPair.set(normalized.pair.pairId, list);
    }
  });
  const uniquePairs: NormalizedPair[] = [];
  validByPair.forEach((list) => {
    if (list.length === 1) {
      uniquePairs.push(list[0]!);
    }
  });
  return uniquePairs;
}

/**
 * Computes descriptive 95% clustered bootstrap intervals across validated
 * pairs per tier (`inner`, then `outer`), resetting xorshift32 seed 20261218
 * independently for each tier and omitting metrics with under two tasks.
 *
 * @param rows Validated `Attempt` rows.
 * @returns Descriptive 95% `Interval[]` across both tiers.
 */
export function bootstrap(rows: readonly Attempt[]): Interval[] {
  const pairs = _extractValidPairsFromRows(rows);
  const inner = makeTierBootstrapFromPairs(
    "inner",
    pairs.filter((pair) => {
      return pair.tier === "inner";
    }),
  );
  const outer = makeTierBootstrapFromPairs(
    "outer",
    pairs.filter((pair) => {
      return pair.tier === "outer";
    }),
  );
  return [...inner.intervals, ...outer.intervals];
}
