import type { Arm } from "../barePi/barePi.ts";
import { ATTEMPT_SCHEMA } from "../evidence/schemas.ts";
import type { Attempt, ReasonCode } from "../evidence/schemas.ts";
import { INNER_FIXTURE_IDS } from "../fixtures/fixtures.ts";
import { OUTER_TASK_IDS } from "../schedule/schedule.ts";
import type { SchedulePair, TaskId, Tier } from "../schedule/schedule.ts";

/** Pinned xorshift32 seed used independently for each tier. */
export const BOOTSTRAP_SEED = 20261218 as const;

/** Number of clustered bootstrap resamples per tier. */
export const BOOTSTRAP_DRAWS = 10000 as const;

const UINT32_MODULO = 4294967296;
const LOWER_QUANTILE = 0.025;
const UPPER_QUANTILE = 0.975;

/** Enumerated metric identifier for a descriptive 95% bootstrap interval. */
export type IntervalMetric =
  | "passRateDeltaPp"
  | "wallMsDelta"
  | "wallMsRelativePct"
  | "requestedCallsDelta"
  | "requestedCallsRelativePct"
  | "outputTokensDelta"
  | "outputTokensRelativePct";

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

/** Result of global chronological execution-order validation across rows. */
export type ChronologyValidationResult =
  | { ok: true }
  | { ok: false; reason: string };

/** Options accepted by `validateAttemptChronology`. */
export type ValidateAttemptChronologyOptions = {
  attempts: readonly Attempt[];
  schedulePairs: readonly SchedulePair[];
};

/** Recomputed per-attempt timed pass and diagnostic classifications. */
export type AttemptOutcome = {
  timedPass: boolean;
  successAfterTimeout: boolean;
  timeout: boolean;
  guardAbort: boolean;
  verifierPassed: boolean;
};

/** Validated pair normalized to `bare-pi` (A) and `magpie-legacy` (B). */
export type NormalizedPair = {
  pairId: string;
  tier: Tier;
  task: TaskId;
  digest: string;
  round: 1 | 2;
  pairOrder: "AB" | "BA";
  attemptGroup: number;
  aTimedPass: boolean;
  bTimedPass: boolean;
  aSuccessAfterTimeout: boolean;
  bSuccessAfterTimeout: boolean;
  aTimeout: boolean;
  bTimeout: boolean;
  aGuardAbort: boolean;
  bGuardAbort: boolean;
  jointSolve: boolean;
  wallMsA: number;
  wallMsB: number;
  requestedCallsA: number;
  requestedCallsB: number;
  outputTokensA: number;
  outputTokensB: number;
  firstPromptTokensA: number;
  firstPromptTokensB: number;
};

type MetricDrawBuckets = Record<IntervalMetric, number[]>;

const ALL_INTERVAL_METRICS: readonly IntervalMetric[] = [
  "passRateDeltaPp",
  "wallMsDelta",
  "wallMsRelativePct",
  "requestedCallsDelta",
  "requestedCallsRelativePct",
  "outputTokensDelta",
  "outputTokensRelativePct",
];

/** Normalizes IEEE-754 negative zero to positive zero for stable JSON bytes. */
function _cleanZero(value: number): number {
  return value === 0 ? 0 : value;
}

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

/**
 * Recomputes timed pass and diagnostic flags directly from execution and grade
 * fields without trusting a precomputed boolean alone.
 *
 * @param row Validated attempt record.
 * @returns Recomputed outcome flags.
 */
export function evaluateAttemptOutcome(row: Readonly<Attempt>): AttemptOutcome {
  const timeoutsObserved =
    typeof row.execution.supervisorTimeout === "boolean" &&
    typeof row.execution.nativeTimeout === "boolean";
  const timeout =
    row.execution.supervisorTimeout === true ||
    row.execution.nativeTimeout === true;
  const innerFailedClear =
    row.slot.tier === "outer" ||
    row.grade.failed.status !== "observed" ||
    row.grade.failed.value === 0;
  const verifierPassed =
    row.grade.complete &&
    row.grade.outcome === "pass" &&
    row.grade.verifierStatus === "passed" &&
    row.grade.reward === 1 &&
    innerFailedClear;
  const withinBudget =
    typeof row.elapsedMs === "number" &&
    row.elapsedMs <= row.slot.agentSeconds * 1000;
  const cleanStop =
    row.execution.exitCode === 0 &&
    row.execution.signal === null &&
    row.execution.terminalReason === "normal_stop" &&
    timeoutsObserved &&
    !timeout &&
    withinBudget &&
    row.execution.coverage === "complete";
  return {
    timedPass: cleanStop && verifierPassed,
    successAfterTimeout: timeout && verifierPassed,
    timeout,
    guardAbort: row.execution.terminalReason === "guard_abort",
    verifierPassed,
  };
}

/** Verifies an outer attempt row proves actual Harbor verifier execution. */
function _hasCompleteOuterVerifier(row: Readonly<Attempt>): boolean {
  if (row.slot.tier !== "outer") {
    return true;
  }
  return (
    row.grade.reward !== null &&
    row.grade.nativeGradeOrTrialId !== null &&
    row.grade.collected.status === "observed" &&
    row.grade.collected.value > 0
  );
}

/**
 * Checks whether a single attempt row carries complete valid execution and
 * grading telemetry suitable for paired reduction.
 *
 * @param row Candidate attempt row.
 * @returns `true` iff the row is valid and complete.
 */
export function isCompleteMeasuredRow(row: Readonly<Attempt>): boolean {
  const { execution, grade } = row;
  return (
    row.valid &&
    row.invalidationReasons.length === 0 &&
    typeof row.reloaded === "boolean" &&
    typeof row.startedAtUtc === "string" &&
    typeof row.elapsedMs === "number" &&
    typeof row.taskBytes === "number" &&
    typeof row.pairedOverheadInputs.taskBytes === "number" &&
    row.pairedOverheadInputs.taskBytes === row.taskBytes &&
    typeof row.fixtureOrInstructionHash === "string" &&
    typeof row.verifierHash === "string" &&
    typeof execution.supervisorTimeout === "boolean" &&
    typeof execution.nativeTimeout === "boolean" &&
    execution.coverage === "complete" &&
    execution.counterSource !== "none" &&
    execution.requestedCalls.status === "observed" &&
    execution.outputTokens.status === "observed" &&
    execution.firstPromptTokens.status === "observed" &&
    grade.complete &&
    grade.verifierStatus !== "missing" &&
    grade.verifierStatus !== "skipped" &&
    grade.verifierStatus !== "error" &&
    grade.outcome !== "incomplete" &&
    grade.outcome !== "fault" &&
    _hasCompleteOuterVerifier(row)
  );
}

/** Collects safe reason codes explaining why one row is unusable. */
function _collectRowFaults(row: Readonly<Attempt>): ReasonCode[] {
  const reasons = new Set<ReasonCode>(row.invalidationReasons);
  const hasObservedBasics =
    typeof row.reloaded === "boolean" &&
    typeof row.startedAtUtc === "string" &&
    typeof row.elapsedMs === "number" &&
    typeof row.taskBytes === "number" &&
    typeof row.pairedOverheadInputs.taskBytes === "number" &&
    row.pairedOverheadInputs.taskBytes === row.taskBytes &&
    typeof row.execution.supervisorTimeout === "boolean" &&
    typeof row.execution.nativeTimeout === "boolean";
  if (
    !hasObservedBasics ||
    row.execution.coverage !== "complete" ||
    row.execution.counterSource === "none" ||
    row.execution.requestedCalls.status !== "observed" ||
    row.execution.outputTokens.status !== "observed" ||
    row.execution.firstPromptTokens.status !== "observed"
  ) {
    reasons.add("accounting_incomplete");
  }
  if (!row.grade.complete) {
    row.grade.reasonCodes.forEach((code) => {
      if (code !== "ok") {
        reasons.add(code);
      }
    });
    if (reasons.size === 0) {
      reasons.add("missing_grade");
    }
  }
  if (!_hasCompleteOuterVerifier(row)) {
    const hasTests =
      row.grade.collected.status === "observed" &&
      row.grade.collected.value > 0;
    reasons.add(hasTests ? "missing_reward" : "no_tests_collected");
  }
  if (!row.valid && reasons.size === 0) {
    reasons.add("unknown_fault");
  }
  return [...reasons];
}

/** Verifies two arm rows match on campaign, slot contract, and order. */
function _pairPinsAndOrderMatch(
  rowA: Readonly<Attempt>,
  rowB: Readonly<Attempt>,
): boolean {
  const slotA = rowA.slot;
  const slotB = rowB.slot;
  const orderMatches =
    slotA.pairOrder === "AB"
      ? rowB.actualOrder === rowA.actualOrder + 1
      : rowA.actualOrder === rowB.actualOrder + 1;
  return (
    orderMatches &&
    rowA.campaignId === rowB.campaignId &&
    rowA.attemptGroup === rowB.attemptGroup &&
    typeof rowA.fixtureOrInstructionHash === "string" &&
    rowA.fixtureOrInstructionHash === rowB.fixtureOrInstructionHash &&
    typeof rowA.verifierHash === "string" &&
    rowA.verifierHash === rowB.verifierHash &&
    typeof rowA.taskBytes === "number" &&
    rowA.taskBytes === rowB.taskBytes &&
    slotA.commonId === slotB.commonId &&
    slotA.tier === slotB.tier &&
    slotA.task === slotB.task &&
    slotA.digest === slotB.digest &&
    slotA.round === slotB.round &&
    slotA.pairId === slotB.pairId &&
    slotA.pairOrder === slotB.pairOrder &&
    slotA.agentSeconds === slotB.agentSeconds &&
    slotA.verifierSeconds === slotB.verifierSeconds &&
    slotA.model === slotB.model &&
    slotA.clock === slotB.clock &&
    slotA.runtime === slotB.runtime &&
    slotA.smoke === slotB.smoke
  );
}

/** Extracts the numeric value of an observed counter, returning 0 otherwise. */
function _observedValue(
  counter: Attempt["execution"]["requestedCalls"],
): number {
  return counter.status === "observed" ? counter.value : 0;
}

/** Converts two validated matching arm rows into one `NormalizedPair`. */
function _buildNormalizedPair(
  rowA: Readonly<Attempt>,
  rowB: Readonly<Attempt>,
): NormalizedPair {
  const outA = evaluateAttemptOutcome(rowA);
  const outB = evaluateAttemptOutcome(rowB);
  return {
    pairId: rowA.slot.pairId,
    tier: rowA.slot.tier,
    task: rowA.slot.task,
    digest: rowA.slot.digest,
    round: rowA.slot.round,
    pairOrder: rowA.slot.pairOrder,
    attemptGroup: rowA.attemptGroup,
    aTimedPass: outA.timedPass,
    bTimedPass: outB.timedPass,
    aSuccessAfterTimeout: outA.successAfterTimeout,
    bSuccessAfterTimeout: outB.successAfterTimeout,
    aTimeout: outA.timeout,
    bTimeout: outB.timeout,
    aGuardAbort: outA.guardAbort,
    bGuardAbort: outB.guardAbort,
    jointSolve: outA.timedPass && outB.timedPass,
    wallMsA: typeof rowA.elapsedMs === "number" ? rowA.elapsedMs : 0,
    wallMsB: typeof rowB.elapsedMs === "number" ? rowB.elapsedMs : 0,
    requestedCallsA: _observedValue(rowA.execution.requestedCalls),
    requestedCallsB: _observedValue(rowB.execution.requestedCalls),
    outputTokensA: _observedValue(rowA.execution.outputTokens),
    outputTokensB: _observedValue(rowB.execution.outputTokens),
    firstPromptTokensA: _observedValue(rowA.execution.firstPromptTokens),
    firstPromptTokensB: _observedValue(rowB.execution.firstPromptTokens),
  };
}

/**
 * Validates one candidate attempt-group's rows and converts them into a
 * normalized pair when both arms exist once with complete matching evidence.
 *
 * @param pairRows Rows belonging to one `(pairId, attemptGroup)`.
 * @returns Validated `NormalizedPair` or safe fault reason codes.
 */
export function normalizePairRows(
  pairRows: readonly Attempt[],
): { ok: true; pair: NormalizedPair } | { ok: false; reasons: ReasonCode[] } {
  const armARows = pairRows.filter((row) => {
    return row.slot.arm === "bare-pi";
  });
  const armBRows = pairRows.filter((row) => {
    return row.slot.arm === "magpie-legacy";
  });
  const reasons = new Set<ReasonCode>();
  pairRows.forEach((row) => {
    _collectRowFaults(row).forEach((code) => {
      reasons.add(code);
    });
  });
  if (armARows.length > 1 || armBRows.length > 1) {
    reasons.add("pin_mismatch");
  }
  if (armARows.length !== 1 || armBRows.length !== 1) {
    reasons.add("pair_incomplete");
    return { ok: false, reasons: [...reasons] };
  }
  const rowA = armARows[0]!;
  const rowB = armBRows[0]!;
  if (!isCompleteMeasuredRow(rowA) || !isCompleteMeasuredRow(rowB)) {
    if (reasons.size === 0) {
      reasons.add("accounting_incomplete");
    }
    return { ok: false, reasons: [...reasons] };
  }
  if (!_pairPinsAndOrderMatch(rowA, rowB)) {
    reasons.add("pin_mismatch");
    return { ok: false, reasons: [...reasons] };
  }
  return { ok: true, pair: _buildNormalizedPair(rowA, rowB) };
}

/** Verifies unique `actualOrder` values and optional 1..N contiguity. */
function _sortUniqueOrdinals(
  attempts: readonly Attempt[],
  requireContiguousFromOne: boolean,
): { ok: true; sorted: Attempt[] } | { ok: false; reason: string } {
  const seen = new Set<number>();
  const hasDuplicate = attempts.some((row) => {
    if (seen.has(row.actualOrder)) {
      return true;
    }
    seen.add(row.actualOrder);
    return false;
  });
  if (hasDuplicate) {
    return {
      ok: false,
      reason: "Duplicate actualOrder ordinal detected across attempt rows.",
    };
  }
  const sorted = [...attempts].sort((left, right) => {
    return left.actualOrder - right.actualOrder;
  });
  if (
    requireContiguousFromOne &&
    !sorted.every((row, index) => {
      return row.actualOrder === index + 1;
    })
  ) {
    return {
      ok: false,
      reason: "Non-contiguous global actualOrder sequence across attempt rows.",
    };
  }
  return { ok: true, sorted };
}

/** Groups chronologically sorted rows into non-interleaved `(pairId, group)` runs. */
function _partitionChronologicalBlocks(
  sorted: readonly Attempt[],
): { ok: true; blocks: Attempt[][] } | { ok: false; reason: string } {
  const blocks: Attempt[][] = [];
  const seenKeys = new Set<string>();
  let currentKey = "";
  let interleaved = false;
  sorted.forEach((row) => {
    const key = `${row.slot.pairId}::${row.attemptGroup}`;
    if (key === currentKey && blocks.length > 0) {
      blocks[blocks.length - 1]!.push(row);
      return;
    }
    if (seenKeys.has(key)) {
      interleaved = true;
      return;
    }
    seenKeys.add(key);
    currentKey = key;
    blocks.push([row]);
  });
  if (interleaved) {
    return {
      ok: false,
      reason: "Interleaved pair or attemptGroup detected in execution order.",
    };
  }
  return { ok: true, blocks };
}

/** Checks a contiguous `(pairId, group)` block's arm cardinality and order. */
function _validateBlockArms(
  block: readonly Attempt[],
  expectedArms: readonly [Arm, Arm],
): ChronologyValidationResult {
  if (block.length < 1 || block.length > 2) {
    return {
      ok: false,
      reason: "Attempt group contains more than two rows.",
    };
  }
  if (block[0]!.slot.arm !== expectedArms[0]) {
    return {
      ok: false,
      reason: "First arm in attempt group violates canonical pairOrder.",
    };
  }
  if (block.length === 2) {
    if (!isCompleteMeasuredRow(block[0]!)) {
      return {
        ok: false,
        reason:
          "Second arm dispatched in attempt group after an invalid first arm.",
      };
    }
    if (block[1]!.slot.arm !== expectedArms[1]) {
      return {
        ok: false,
        reason: "Second arm in attempt group violates canonical pairOrder.",
      };
    }
    if (block[1]!.actualOrder !== block[0]!.actualOrder + 1) {
      return {
        ok: false,
        reason: "Second arm actualOrder is not immediately adjacent.",
      };
    }
  }
  return { ok: true };
}

type ChronologyWalkState = {
  expectedPairIndex: number;
  lastGroupByPair: Map<string, number>;
  completedPairs: Set<string>;
  error?: string;
};

/** Advances the canonical schedule chronology walk across one contiguous block. */
function _stepScheduleChronology(
  walk: ChronologyWalkState,
  block: readonly Attempt[],
  pairMetaById: ReadonlyMap<string, { index: number; pair: SchedulePair }>,
): ChronologyWalkState {
  if (walk.error !== undefined) {
    return walk;
  }
  const first = block[0]!;
  const { pairId } = first.slot;
  const meta = pairMetaById.get(pairId);
  if (meta === undefined) {
    return { ...walk, error: `Unscheduled pairId ${pairId} in history.` };
  }
  if (walk.completedPairs.has(pairId)) {
    return { ...walk, error: `Retry after valid completion for ${pairId}.` };
  }
  if (meta.index !== walk.expectedPairIndex) {
    return {
      ...walk,
      error: `Out-of-sequence execution for ${pairId} relative to smoke and remaining-pair schedule.`,
    };
  }
  const expectedGroup = (walk.lastGroupByPair.get(pairId) ?? 0) + 1;
  if (first.attemptGroup !== expectedGroup) {
    return {
      ...walk,
      error: `Out-of-order retry attemptGroup for ${pairId}.`,
    };
  }
  const armsCheck = _validateBlockArms(block, meta.pair.arms);
  if (!armsCheck.ok) {
    return { ...walk, error: armsCheck.reason };
  }
  walk.lastGroupByPair.set(pairId, first.attemptGroup);
  if (normalizePairRows(block).ok) {
    walk.completedPairs.add(pairId);
    walk.expectedPairIndex += 1;
  }
  return walk;
}

/**
 * Validates a unique global chronological execution history across all
 * persisted rows against the canonical smoke, remaining-pair, and retry
 * sequence. Rejects duplicate ordinals, gaps, interleaved pairs, wrong arm
 * ordering, post-completion retries, and out-of-order retries.
 *
 * @param options Persisted attempt rows and canonical `schedulePairs`.
 * @returns `{ ok: true }` or `{ ok: false, reason }`.
 */
export function validateAttemptChronology(
  options: Readonly<ValidateAttemptChronologyOptions>,
): ChronologyValidationResult {
  if (options.attempts.length === 0) {
    return { ok: true };
  }
  const ordinals = _sortUniqueOrdinals(options.attempts, true);
  if (!ordinals.ok) {
    return ordinals;
  }
  const partitioned = _partitionChronologicalBlocks(ordinals.sorted);
  if (!partitioned.ok) {
    return partitioned;
  }
  const pairMetaById = new Map(
    options.schedulePairs.map((pair, index) => {
      return [pair.pairId, { index, pair }] as const;
    }),
  );
  const finalWalk = partitioned.blocks.reduce<ChronologyWalkState>(
    (walk, block) => {
      return _stepScheduleChronology(walk, block, pairMetaById);
    },
    {
      expectedPairIndex: 0,
      lastGroupByPair: new Map(),
      completedPairs: new Set(),
    },
  );
  if (finalWalk.error !== undefined) {
    return { ok: false, reason: finalWalk.error };
  }
  return { ok: true };
}

/** Validates standalone row chronology (unique ordinals, non-interleaved, monotonic retries). */
function _validateStandaloneRowChronology(
  rows: readonly Attempt[],
): ChronologyValidationResult {
  if (rows.length === 0) {
    return { ok: true };
  }
  const ordinals = _sortUniqueOrdinals(rows, false);
  if (!ordinals.ok) {
    return ordinals;
  }
  const partitioned = _partitionChronologicalBlocks(ordinals.sorted);
  if (!partitioned.ok) {
    return partitioned;
  }
  const lastGroupByPair = new Map<string, number>();
  const completedPairs = new Set<string>();
  const badBlock = partitioned.blocks.find((block) => {
    const first = block[0]!;
    const expectedArms: [Arm, Arm] =
      first.slot.pairOrder === "AB"
        ? ["bare-pi", "magpie-legacy"]
        : ["magpie-legacy", "bare-pi"];
    if (!_validateBlockArms(block, expectedArms).ok) {
      return true;
    }
    const prevGroup = lastGroupByPair.get(first.slot.pairId) ?? 0;
    if (
      completedPairs.has(first.slot.pairId) ||
      first.attemptGroup <= prevGroup
    ) {
      return true;
    }
    lastGroupByPair.set(first.slot.pairId, first.attemptGroup);
    if (normalizePairRows(block).ok) {
      completedPairs.add(first.slot.pairId);
    }
    return false;
  });
  return badBlock === undefined
    ? { ok: true }
    : { ok: false, reason: "Invalid standalone row chronology." };
}

/** Computes linear interpolation percentile at `(n - 1) * prob`. */
function _linearPercentile(sorted: readonly number[], prob: number): number {
  if (sorted.length === 1) {
    return _cleanZero(sorted[0]!);
  }
  const position = (sorted.length - 1) * prob;
  const lowIndex = Math.floor(position);
  const highIndex = Math.ceil(position);
  const weight = position - lowIndex;
  const lowValue = sorted[lowIndex]!;
  const highValue = sorted[highIndex]!;
  return _cleanZero(lowValue + (highValue - lowValue) * weight);
}

type PushJointMetricOptions = {
  sumA: number;
  sumB: number;
  count: number;
  deltaKey: IntervalMetric;
  relKey: IntervalMetric;
  buckets: MetricDrawBuckets;
};

/** Appends one efficiency metric delta and nonzero-A relative % for a draw. */
function _pushJointMetric(options: Readonly<PushJointMetricOptions>): void {
  const meanA = options.sumA / options.count;
  const meanB = options.sumB / options.count;
  const delta = meanB - meanA;
  options.buckets[options.deltaKey].push(_cleanZero(delta));
  if (meanA > 0) {
    options.buckets[options.relKey].push(_cleanZero((delta / meanA) * 100));
  }
}

/** Records one draw's joint-solve efficiency stats into `buckets`. */
function _recordJointDrawStats(
  jointPairs: readonly NormalizedPair[],
  buckets: MetricDrawBuckets,
): void {
  const count = jointPairs.length;
  if (count === 0) {
    return;
  }
  const totals = jointPairs.reduce(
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
    _pushJointMetric({ sumA, sumB, count, deltaKey, relKey, buckets });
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
      const bucket = taskBuckets[index]!;
      bucket.pairs.forEach((pair) => {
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
      _cleanZero(((bPass - aPass) / sampled.length) * 100),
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

type BuildMetricIntervalOptions = {
  tier: Tier;
  metric: IntervalMetric;
  values: readonly number[];
  contributingTasks: number;
};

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

type SummarizeBucketsOptions = {
  tier: Tier;
  buckets: Readonly<MetricDrawBuckets>;
  passTasks: number;
  jointTasks: number;
};

/** Summarizes draw buckets into intervals and omitted-interval metadata. */
function _summarizeBuckets(options: Readonly<SummarizeBucketsOptions>): {
  intervals: Interval[];
  omittedIntervals: OmittedInterval[];
} {
  const intervals: Interval[] = [];
  const omittedIntervals: OmittedInterval[] = [];
  ALL_INTERVAL_METRICS.forEach((metric) => {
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

/**
 * Computes clustered 95% bootstrap intervals for one tier's validated pairs
 * using xorshift32 seed 20261218 over 10,000 draws, omitting metrics with
 * fewer than two contributing source tasks.
 *
 * @param tier Evaluation tier (`"inner"` or `"outer"`).
 * @param pairs Validated pairs belonging to `tier`.
 * @returns Computed intervals and omitted-interval metadata.
 */
export function computeTierBootstrap(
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
      omittedIntervals: ALL_INTERVAL_METRICS.map((metric) => {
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
  return _summarizeBuckets({ tier, buckets, passTasks, jointTasks });
}

/** Extracts uniquely valid normalized pairs from `Attempt[]` rows. */
function _extractValidPairsFromRows(
  rows: readonly Attempt[],
): NormalizedPair[] {
  const validated = rows.map((row) => {
    return ATTEMPT_SCHEMA.parse(row);
  });
  if (!_validateStandaloneRowChronology(validated).ok) {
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
 * independently for each tier and omitting metrics with under two source tasks.
 *
 * @param rows Validated `Attempt` rows.
 * @returns Descriptive 95% `Interval[]` across both tiers.
 */
export function bootstrap(rows: readonly Attempt[]): Interval[] {
  const pairs = _extractValidPairsFromRows(rows);
  const inner = computeTierBootstrap(
    "inner",
    pairs.filter((pair) => {
      return pair.tier === "inner";
    }),
  );
  const outer = computeTierBootstrap(
    "outer",
    pairs.filter((pair) => {
      return pair.tier === "outer";
    }),
  );
  return [...inner.intervals, ...outer.intervals];
}
