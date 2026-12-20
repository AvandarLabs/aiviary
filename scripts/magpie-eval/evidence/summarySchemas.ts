import { z } from "zod";
import {
  ARM_SCHEMA,
  PAIR_ID_SCHEMA,
  PAIR_ORDER_SCHEMA,
  ROUND_SCHEMA,
  SLOT_ORDER_SCHEMA,
  TASK_ID_SCHEMA,
  TIER_SCHEMA,
} from "../schedule/schedule.ts";
import {
  DIGEST_SCHEMA,
  EVIDENCE_SCHEMA_VERSION,
  NONNEG_INT_SCHEMA,
  REASON_CODE_SCHEMA,
  RUN_ID_SCHEMA,
  SHA256_SCHEMA,
} from "./baseSchemas.ts";

const FINITE_NUMBER_SCHEMA = z.number().finite();
const NULLABLE_FINITE_SCHEMA = z.union([FINITE_NUMBER_SCHEMA, z.null()]);
const INTERVAL_METRIC_SCHEMA = z.enum([
  "passRateDeltaPp",
  "wallMsDelta",
  "wallMsRelativePct",
  "requestedCallsDelta",
  "requestedCallsRelativePct",
  "outputTokensDelta",
  "outputTokensRelativePct",
]);

const INTERVAL_SCHEMA = z.strictObject({
  tier: z.enum(["inner", "outer"]),
  metric: INTERVAL_METRIC_SCHEMA,
  seed: z.literal(20261218),
  draws: z.literal(10000),
  usableDraws: NONNEG_INT_SCHEMA,
  contributingTasks: NONNEG_INT_SCHEMA,
  lower: FINITE_NUMBER_SCHEMA,
  upper: FINITE_NUMBER_SCHEMA,
});

const OMITTED_INTERVAL_SCHEMA = z.strictObject({
  tier: z.enum(["inner", "outer"]),
  metric: INTERVAL_METRIC_SCHEMA,
  contributingTasks: NONNEG_INT_SCHEMA,
  usableDraws: NONNEG_INT_SCHEMA,
  reason: z.enum(["insufficient_source_tasks", "no_usable_draws"]),
});

const PAIRED_METRIC_POINT_SCHEMA = z.strictObject({
  pairId: PAIR_ID_SCHEMA,
  task: TASK_ID_SCHEMA,
  round: ROUND_SCHEMA,
  a: FINITE_NUMBER_SCHEMA,
  b: FINITE_NUMBER_SCHEMA,
  deltaBMinusA: FINITE_NUMBER_SCHEMA,
  magnitude: FINITE_NUMBER_SCHEMA,
});

const EFFICIENCY_METRIC_SCHEMA = z.strictObject({
  available: z.boolean(),
  unit: z.enum(["ms", "calls", "tokens"]),
  meanA: NULLABLE_FINITE_SCHEMA,
  meanB: NULLABLE_FINITE_SCHEMA,
  meanDeltaBMinusA: NULLABLE_FINITE_SCHEMA,
  magnitude: NULLABLE_FINITE_SCHEMA,
  relativeChangePct: NULLABLE_FINITE_SCHEMA,
  pairs: z.array(PAIRED_METRIC_POINT_SCHEMA).max(11),
});

const ARM_TIER_COUNTS_SCHEMA = z.strictObject({
  arm: ARM_SCHEMA,
  timedPasses: NONNEG_INT_SCHEMA,
  attempts: NONNEG_INT_SCHEMA,
  passRatePp: NULLABLE_FINITE_SCHEMA,
  timeouts: NONNEG_INT_SCHEMA,
  successAfterTimeout: NONNEG_INT_SCHEMA,
  guardAborts: NONNEG_INT_SCHEMA,
  measuredFailures: NONNEG_INT_SCHEMA,
  coverageComplete: NONNEG_INT_SCHEMA,
});

const PAIR_OBSERVATION_SCHEMA = z.strictObject({
  pairId: PAIR_ID_SCHEMA,
  task: TASK_ID_SCHEMA,
  digest: DIGEST_SCHEMA,
  round: ROUND_SCHEMA,
  pairOrder: PAIR_ORDER_SCHEMA,
  attemptGroup: z.number().int().min(1).max(1000),
  aTimedPass: z.boolean(),
  bTimedPass: z.boolean(),
  aSuccessAfterTimeout: z.boolean(),
  bSuccessAfterTimeout: z.boolean(),
  aTimeout: z.boolean(),
  bTimeout: z.boolean(),
  aGuardAbort: z.boolean(),
  bGuardAbort: z.boolean(),
  jointSolve: z.boolean(),
  raw: z.strictObject({
    wallMs: z.tuple([NONNEG_INT_SCHEMA, NONNEG_INT_SCHEMA]),
    requestedCalls: z.tuple([NONNEG_INT_SCHEMA, NONNEG_INT_SCHEMA]),
    outputTokens: z.tuple([NONNEG_INT_SCHEMA, NONNEG_INT_SCHEMA]),
    firstPromptTokens: z.tuple([NONNEG_INT_SCHEMA, NONNEG_INT_SCHEMA]),
  }),
});

const TIER_SUMMARY_SCHEMA = z.strictObject({
  tier: z.enum(["inner", "outer"]),
  expectedPairs: z.union([z.literal(8), z.literal(3)]),
  expectedAttemptsPerArm: z.union([z.literal(8), z.literal(3)]),
  validPairs: NONNEG_INT_SCHEMA,
  armA: ARM_TIER_COUNTS_SCHEMA,
  armB: ARM_TIER_COUNTS_SCHEMA,
  paired: z.strictObject({
    wins: NONNEG_INT_SCHEMA,
    losses: NONNEG_INT_SCHEMA,
    both: NONNEG_INT_SCHEMA,
    neither: NONNEG_INT_SCHEMA,
    deltaPp: NULLABLE_FINITE_SCHEMA,
  }),
  efficiency: z.strictObject({
    available: z.boolean(),
    jointCount: NONNEG_INT_SCHEMA,
    contributingTasks: NONNEG_INT_SCHEMA,
    wallMs: EFFICIENCY_METRIC_SCHEMA,
    requestedCalls: EFFICIENCY_METRIC_SCHEMA,
    outputTokens: EFFICIENCY_METRIC_SCHEMA,
  }),
  observations: z.array(PAIR_OBSERVATION_SCHEMA).max(8),
  intervals: z.array(INTERVAL_SCHEMA).max(7),
  omittedIntervals: z.array(OMITTED_INTERVAL_SCHEMA).max(7),
});

const MISSING_SLOT_SCHEMA = z.strictObject({
  pairId: PAIR_ID_SCHEMA,
  tier: TIER_SCHEMA,
  task: TASK_ID_SCHEMA,
  round: ROUND_SCHEMA,
  arm: ARM_SCHEMA,
  order: SLOT_ORDER_SCHEMA,
  reason: REASON_CODE_SCHEMA,
});

const INVALID_GROUP_SCHEMA = z.strictObject({
  pairId: PAIR_ID_SCHEMA,
  tier: TIER_SCHEMA,
  task: TASK_ID_SCHEMA,
  round: ROUND_SCHEMA,
  attemptGroup: z.number().int().min(1).max(1000),
  reasons: z.array(REASON_CODE_SCHEMA).min(1).max(16),
});

const PARTIAL_COUNTS_SCHEMA = z.strictObject({
  validPairs: NONNEG_INT_SCHEMA,
  expectedPairs: z.literal(11),
  innerValidPairs: NONNEG_INT_SCHEMA,
  innerExpectedPairs: z.literal(8),
  outerValidPairs: NONNEG_INT_SCHEMA,
  outerExpectedPairs: z.literal(3),
  validAttempts: NONNEG_INT_SCHEMA,
  invalidAttempts: NONNEG_INT_SCHEMA,
});

/** Strict version 1 derived `Summary` envelope schema (`summary.json`). */
export const SUMMARY_SCHEMA = z.strictObject({
  schemaVersion: z.literal(EVIDENCE_SCHEMA_VERSION),
  runId: RUN_ID_SCHEMA,
  contractId: SHA256_SCHEMA,
  scheduleId: SHA256_SCHEMA,
  complete: z.boolean(),
  completedPairs: z.number().int().min(0).max(11),
  expectedPairs: z.literal(11),
  summarySha256: SHA256_SCHEMA,
  reasonCodes: z.array(REASON_CODE_SCHEMA).max(32),
  status: z.enum(["ok", "incomplete", "fault"]).optional(),
  exitCode: z.union([z.literal(0), z.literal(1)]).optional(),
  missingSlots: z.array(MISSING_SLOT_SCHEMA).max(22).optional(),
  invalidGroups: z.array(INVALID_GROUP_SCHEMA).max(256).optional(),
  partialCounts: PARTIAL_COUNTS_SCHEMA.optional(),
  tiers: z
    .strictObject({
      inner: TIER_SUMMARY_SCHEMA,
      outer: TIER_SUMMARY_SCHEMA,
    })
    .optional(),
  descriptiveOnly: z.literal(true).optional(),
  scopeNotice: z
    .literal(
      "descriptive_local_subset_no_general_advantage_or_leaderboard_claim",
    )
    .optional(),
});

/** Strict version 1 full derived `Summary` schema emitted by `buildReport`. */
export const FULL_SUMMARY_SCHEMA = z.strictObject({
  schemaVersion: z.literal(EVIDENCE_SCHEMA_VERSION),
  runId: RUN_ID_SCHEMA,
  contractId: SHA256_SCHEMA,
  scheduleId: SHA256_SCHEMA,
  complete: z.boolean(),
  completedPairs: z.number().int().min(0).max(11),
  expectedPairs: z.literal(11),
  summarySha256: SHA256_SCHEMA,
  reasonCodes: z.array(REASON_CODE_SCHEMA).max(32),
  status: z.enum(["ok", "incomplete", "fault"]),
  exitCode: z.union([z.literal(0), z.literal(1)]),
  missingSlots: z.array(MISSING_SLOT_SCHEMA).max(22),
  invalidGroups: z.array(INVALID_GROUP_SCHEMA).max(256),
  partialCounts: PARTIAL_COUNTS_SCHEMA,
  tiers: z.strictObject({
    inner: TIER_SUMMARY_SCHEMA,
    outer: TIER_SUMMARY_SCHEMA,
  }),
  descriptiveOnly: z.literal(true),
  scopeNotice: z.literal(
    "descriptive_local_subset_no_general_advantage_or_leaderboard_claim",
  ),
});

/** Validated `Summary` envelope record. */
export type Summary = z.infer<typeof SUMMARY_SCHEMA>;
