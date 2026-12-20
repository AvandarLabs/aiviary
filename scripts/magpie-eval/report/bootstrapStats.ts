import type { Tier } from "../schedule/schedule.ts";
import { cleanZero } from "../shared/primitives.ts";

/** Pinned xorshift32 seed used independently for each tier. */
export const BOOTSTRAP_SEED = 20261218 as const;

/** Number of clustered bootstrap resamples per tier. */
export const BOOTSTRAP_DRAWS = 10000 as const;

const LOWER_QUANTILE = 0.025;
const UPPER_QUANTILE = 0.975;

/** Ordered list of descriptive 95% bootstrap interval metrics. */
export const INTERVAL_METRICS = [
  "passRateDeltaPp",
  "wallMsDelta",
  "wallMsRelativePct",
  "requestedCallsDelta",
  "requestedCallsRelativePct",
  "outputTokensDelta",
  "outputTokensRelativePct",
] as const;

/** Enumerated metric identifier for a descriptive 95% bootstrap interval. */
export type IntervalMetric = (typeof INTERVAL_METRICS)[number];

/** Descriptive 95% clustered bootstrap interval for one tier and metric. */
export type Interval = {
  tier: Tier;
  metric: IntervalMetric;
  seed: typeof BOOTSTRAP_SEED;
  draws: typeof BOOTSTRAP_DRAWS;
  usableDraws: number;
  contributingTasks: number;
  lower: number;
  upper: number;
};

/** Metadata explaining why a bootstrap interval was omitted for a metric. */
export type OmittedInterval = {
  tier: Tier;
  metric: IntervalMetric;
  contributingTasks: number;
  usableDraws: number;
  reason: "insufficient_source_tasks" | "no_usable_draws";
};

/** Per-metric arrays of bootstrap draw statistics. */
export type MetricDrawBuckets = Record<IntervalMetric, number[]>;

type BuildMetricIntervalOptions = {
  tier: Tier;
  metric: IntervalMetric;
  values: readonly number[];
  contributingTasks: number;
};

/** Options accepted by `summarizeBuckets`. */
export type SummarizeBucketsOptions = {
  tier: Tier;
  buckets: Readonly<MetricDrawBuckets>;
  passTasks: number;
  jointTasks: number;
};

/**
 * Advances one xorshift32 state using unsigned shifts 13 left, 17 right, and
 * 5 left with XOR in sequence.
 *
 * @param state Current 32-bit unsigned PRNG state.
 * @returns Next 32-bit unsigned state in `[0, 2^32 - 1]`.
 */
export function xorshift32Step(state: number): number {
  let value = state >>> 0;
  value = (value ^ (value << 13)) >>> 0;
  value = (value ^ (value >>> 17)) >>> 0;
  value = (value ^ (value << 5)) >>> 0;
  return value;
}

/** Computes linear interpolation percentile at `(n - 1) * prob`. */
function _linearPercentile(sorted: readonly number[], prob: number): number {
  if (sorted.length === 1) {
    return cleanZero(sorted[0]!);
  }
  const position = (sorted.length - 1) * prob;
  const lowIndex = Math.floor(position);
  const highIndex = Math.ceil(position);
  const weight = position - lowIndex;
  const lowValue = sorted[lowIndex]!;
  const highValue = sorted[highIndex]!;
  return cleanZero(lowValue + (highValue - lowValue) * weight);
}

/** Builds either a computed `Interval` or an `OmittedInterval` for a metric. */
function _buildMetricInterval(options: Readonly<BuildMetricIntervalOptions>): {
  interval?: Interval;
  omitted?: OmittedInterval;
} {
  const { tier, metric, values, contributingTasks } = options;
  if (contributingTasks < 2) {
    return {
      omitted: {
        tier,
        metric,
        contributingTasks,
        usableDraws: values.length,
        reason: "insufficient_source_tasks",
      },
    };
  }
  if (values.length === 0) {
    return {
      omitted: {
        tier,
        metric,
        contributingTasks,
        usableDraws: 0,
        reason: "no_usable_draws",
      },
    };
  }
  const sorted = [...values].sort((left, right) => {
    return left - right;
  });
  return {
    interval: {
      tier,
      metric,
      seed: BOOTSTRAP_SEED,
      draws: BOOTSTRAP_DRAWS,
      usableDraws: sorted.length,
      contributingTasks,
      lower: _linearPercentile(sorted, LOWER_QUANTILE),
      upper: _linearPercentile(sorted, UPPER_QUANTILE),
    },
  };
}

/**
 * Summarizes draw buckets into computed intervals and omitted-interval
 * metadata for every metric in `INTERVAL_METRICS`.
 *
 * @param options Tier, draw buckets, and contributing task counts.
 * @returns Computed intervals and omitted-interval metadata.
 */
export function summarizeBuckets(options: Readonly<SummarizeBucketsOptions>): {
  intervals: Interval[];
  omittedIntervals: OmittedInterval[];
} {
  const intervals: Interval[] = [];
  const omittedIntervals: OmittedInterval[] = [];
  INTERVAL_METRICS.forEach((metric) => {
    const contributingTasks =
      metric === "passRateDeltaPp" ? options.passTasks : options.jointTasks;
    const entry = _buildMetricInterval({
      tier: options.tier,
      metric,
      values: options.buckets[metric],
      contributingTasks,
    });
    if (entry.interval !== undefined) {
      intervals.push(entry.interval);
    } else if (entry.omitted !== undefined) {
      omittedIntervals.push(entry.omitted);
    }
  });
  return { intervals, omittedIntervals };
}
