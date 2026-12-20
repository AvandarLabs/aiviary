import type { Attempt, ReasonCode } from "../evidence/schemas.ts";
import type { TaskId, Tier } from "../schedule/schedule.ts";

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

/**
 * Recomputes timed pass and diagnostic flags directly from execution and
 * grade fields without trusting a precomputed boolean alone.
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

/** Checks observed basic timing, taskBytes, and timeout flags on a row. */
function _hasObservedBasics(row: Readonly<Attempt>): boolean {
  return (
    typeof row.reloaded === "boolean" &&
    typeof row.startedAtUtc === "string" &&
    typeof row.elapsedMs === "number" &&
    typeof row.taskBytes === "number" &&
    typeof row.pairedOverheadInputs.taskBytes === "number" &&
    row.pairedOverheadInputs.taskBytes === row.taskBytes &&
    typeof row.execution.supervisorTimeout === "boolean" &&
    typeof row.execution.nativeTimeout === "boolean"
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
    _hasObservedBasics(row) &&
    typeof row.fixtureOrInstructionHash === "string" &&
    typeof row.verifierHash === "string" &&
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
  if (
    !_hasObservedBasics(row) ||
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
