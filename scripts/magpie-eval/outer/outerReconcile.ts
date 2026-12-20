import {
  ATTEMPT_SCHEMA,
  EVIDENCE_SCHEMA_VERSION,
  GRADE_SCHEMA,
} from "../evidence/schemas.ts";
import type {
  Attempt,
  Execution,
  Grade,
  ObservedCount,
  ReasonCode,
} from "../evidence/schemas.ts";
import type { Slot } from "../schedule/schedule.ts";
import type { RunSlotResult } from "../supervisor/supervisor.ts";
import type { NativeTrialEvidence } from "./nativeEvidence.ts";
import { DEFAULT_CAMPAIGN_ID, DEFAULT_CONFIG_ID } from "./outerTypes.ts";
import type {
  OuterProcessResult,
  RunOuterOptions,
  VerifierTestCounts,
} from "./outerTypes.ts";

/** Inputs required to assemble and validate a final outer `Attempt` row. */
export type AssembleOuterAttemptOptions = {
  options: Readonly<RunOuterOptions>;
  slot: Readonly<Slot>;
  instructionBytes: Buffer;
  instructionSha256: string;
  verifierHash: string;
  slotResult: Readonly<RunSlotResult>;
  execution: Readonly<Execution>;
  grade: Readonly<Grade>;
};

/** Builds an observed count or tagged unknown when absent. */
function _toObserved(value: number | undefined): ObservedCount {
  return value === undefined
    ? { status: "unknown", reason: "unobserved" }
    : { status: "observed", value };
}

/** Builds an incomplete or faulted outer `Grade` record. */
function _buildNonPassingOuterGrade(options: {
  trial: Readonly<NativeTrialEvidence>;
  verifierStatus: Grade["verifierStatus"];
  outcome: "incomplete" | "fault";
  reasonCodes: readonly ReasonCode[];
}): Grade {
  return GRADE_SCHEMA.parse({
    nativeRunId: options.trial.nativeRunId,
    nativeGradeOrTrialId: options.trial.nativeTrialId,
    collected: _toObserved(options.trial.counts?.collected),
    passed: _toObserved(options.trial.counts?.passed),
    failed: _toObserved(options.trial.counts?.failed),
    verifierStatus: options.verifierStatus,
    outcome: options.outcome,
    reward: null,
    timedPass: false,
    successAfterTimeout: false,
    complete: false,
    reasonCodes: [...new Set(options.reasonCodes)],
  });
}

/** Maps a non-timeout Harbor trial exception type to a safe `ReasonCode`. */
function _mapUnexpectedHarborException(exceptionType: string): ReasonCode {
  if (exceptionType === "MagpieStopUnconfirmedError") {
    return "stop_unconfirmed";
  }
  if (exceptionType === "MagpieInstructionMismatchError") {
    return "pin_mismatch";
  }
  return "grader_failed";
}

/** Detects non-zero native Harbor exit or missing/invalid terminal record. */
function _detectProcessOrRecordFault(
  trial: Readonly<NativeTrialEvidence>,
  processResult: Readonly<OuterProcessResult>,
): Grade | undefined {
  const killedBySignal =
    processResult.signal !== null && processResult.signal !== undefined;
  if (killedBySignal || processResult.exitCode !== 0) {
    const reasons: ReasonCode[] = [
      killedBySignal ? "interrupted" : "process_error",
    ];
    if (!trial.hasValidTerminalRecord && trial.reward === null) {
      reasons.push("missing_reward");
    }
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "error",
      outcome: "fault",
      reasonCodes: reasons,
    });
  }
  if (!trial.hasValidTerminalRecord) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "error",
      outcome: "fault",
      reasonCodes:
        trial.reward === null
          ? ["grader_failed", "missing_reward"]
          : ["grader_failed"],
    });
  }
  return undefined;
}

/** Checks for native Harbor process, record, identity, or exception faults. */
function _detectOuterInfrastructureFault(
  trial: Readonly<NativeTrialEvidence>,
  processResult: Readonly<OuterProcessResult>,
): Grade | undefined {
  const baseFault = _detectProcessOrRecordFault(trial, processResult);
  if (baseFault !== undefined) {
    return baseFault;
  }
  if (trial.identityFault !== undefined) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "error",
      outcome: "fault",
      reasonCodes: [trial.identityFault],
    });
  }
  if (trial.verifierTimeout) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "timeout",
      outcome: "incomplete",
      reasonCodes: ["grader_failed"],
    });
  }
  if (trial.exceptionType !== undefined && !trial.nativeAgentTimeout) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "error",
      outcome: "fault",
      reasonCodes: [_mapUnexpectedHarborException(trial.exceptionType)],
    });
  }
  if (trial.rewardMismatch || trial.countsConflict) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "error",
      outcome: "fault",
      reasonCodes: ["grader_failed"],
    });
  }
  return undefined;
}

/** Evaluates pass/fail and timeout flags for a complete outer trial grade. */
function _buildCompleteOuterGrade(
  execution: Readonly<Execution>,
  trial: Readonly<NativeTrialEvidence>,
  reward: number,
  counts: Readonly<VerifierTestCounts>,
): Grade {
  const anyTimeout =
    execution.supervisorTimeout === true || execution.nativeTimeout === true;
  const cleanAgent =
    execution.exitCode === 0 &&
    execution.terminalReason === "normal_stop" &&
    !anyTimeout &&
    execution.coverage === "complete";
  const verifierPassed =
    reward === 1 && counts.failed === 0 && counts.passed === counts.collected;
  return GRADE_SCHEMA.parse({
    nativeRunId: trial.nativeRunId,
    nativeGradeOrTrialId: trial.nativeTrialId,
    collected: _toObserved(counts.collected),
    passed: _toObserved(counts.passed),
    failed: _toObserved(counts.failed),
    verifierStatus: verifierPassed ? "passed" : "failed",
    outcome: verifierPassed ? "pass" : "fail",
    reward,
    timedPass: verifierPassed && cleanAgent,
    successAfterTimeout: verifierPassed && anyTimeout,
    complete: true,
    reasonCodes: verifierPassed ? ["ok"] : ["task_failed"],
  });
}

/** Returns true iff binary reward (0/1) agrees with accounted test counts. */
function _isBinaryRewardCoherentWithCounts(
  reward: number,
  counts: Readonly<VerifierTestCounts>,
): boolean {
  if (reward !== 0 && reward !== 1) {
    return false;
  }
  const skipped = counts.skipped ?? 0;
  const other = counts.other ?? 0;
  if (
    counts.collected <= 0 ||
    counts.passed < 0 ||
    counts.failed < 0 ||
    skipped < 0 ||
    other < 0 ||
    counts.passed + counts.failed + skipped + other !== counts.collected
  ) {
    return false;
  }
  if (reward === 1) {
    return counts.failed === 0 && counts.passed === counts.collected;
  }
  return counts.failed > 0;
}

/** Reconciles validated native Harbor trial results, process status, reward. */
export function reconcileOuterGrade(
  execution: Readonly<Execution>,
  trial: Readonly<NativeTrialEvidence>,
  processResult: Readonly<OuterProcessResult>,
): Grade {
  const fault = _detectOuterInfrastructureFault(trial, processResult);
  if (fault !== undefined) {
    return fault;
  }
  if (trial.reward === null) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "missing",
      outcome: "incomplete",
      reasonCodes: ["missing_reward"],
    });
  }
  if (trial.counts === undefined || trial.counts.collected <= 0) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "error",
      outcome: "incomplete",
      reasonCodes: ["no_tests_collected"],
    });
  }
  if (!_isBinaryRewardCoherentWithCounts(trial.reward, trial.counts)) {
    return _buildNonPassingOuterGrade({
      trial,
      verifierStatus: "error",
      outcome: "fault",
      reasonCodes: ["grader_failed"],
    });
  }
  return _buildCompleteOuterGrade(execution, trial, trial.reward, trial.counts);
}

/** Builds first-request fingerprints and paired overhead fields for rows. */
function _buildOuterRequestFields(
  slotResult: Readonly<RunSlotResult>,
  execution: Readonly<Execution>,
  taskBytes: number,
): Pick<Attempt, "firstRequestFingerprints" | "pairedOverheadInputs"> {
  const unknown: ObservedCount = { status: "unknown", reason: "unobserved" };
  const initial = slotResult.initial;
  return {
    firstRequestFingerprints:
      initial === undefined
        ? unknown
        : {
            systemPromptSha256: initial.systemPromptSha256,
            systemPromptBytes: initial.systemPromptBytes,
            toolsSha256: initial.toolsSha256,
            toolsBytes: initial.toolsTotalBytes,
          },
    pairedOverheadInputs: {
      calibrationStepBytes:
        initial === undefined
          ? unknown
          : {
              status: "observed",
              value: initial.resourceByteCounts.totalBytes,
            },
      firstPromptTokens: execution.firstPromptTokens,
      taskBytes,
    },
  };
}

/** Collects safe invalidation reason codes for an outer attempt. */
function _collectOuterInvalidations(
  context: Readonly<AssembleOuterAttemptOptions>,
): ReasonCode[] {
  const reasons = new Set<ReasonCode>(context.slotResult.failureReasons);
  if (!context.slotResult.stopConfirmed) {
    reasons.add("stop_unconfirmed");
  }
  if (context.execution.coverage !== "complete") {
    reasons.add("accounting_incomplete");
  }
  if (!context.grade.complete) {
    context.grade.reasonCodes.forEach((code) => {
      reasons.add(code);
    });
  }
  return [...reasons];
}

/** Assembles and validates the final outer `Attempt` row. */
export function assembleOuterAttempt(
  context: Readonly<AssembleOuterAttemptOptions>,
): Attempt {
  const reasons = _collectOuterInvalidations(context);
  const taskBytes = context.instructionBytes.byteLength;
  const requestFields = _buildOuterRequestFields(
    context.slotResult,
    context.execution,
    taskBytes,
  );
  return ATTEMPT_SCHEMA.parse({
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    campaignId: context.options.campaignId ?? DEFAULT_CAMPAIGN_ID,
    slot: context.slot,
    attemptGroup: context.options.attemptGroup ?? 1,
    valid: reasons.length === 0,
    invalidationReasons: reasons,
    fixtureOrInstructionHash: `sha256:${context.instructionSha256}`,
    verifierHash: `sha256:${context.verifierHash}`,
    configId: context.options.configId ?? DEFAULT_CONFIG_ID,
    actualOrder: context.options.actualOrder ?? context.slot.order,
    warmState: context.slotResult.warmState,
    reloaded: context.slotResult.reloaded,
    startedAtUtc: context.slotResult.startedAtUtc,
    elapsedMs: context.slotResult.elapsedMs,
    terminationLatencyMs: {
      status: "observed",
      value: context.slotResult.terminationLatencyMs,
    },
    taskBytes,
    ...requestFields,
    execution: context.execution,
    grade: context.grade,
  });
}
