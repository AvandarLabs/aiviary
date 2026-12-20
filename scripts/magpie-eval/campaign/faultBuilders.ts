import {
  ATTEMPT_SCHEMA,
  EVIDENCE_SCHEMA_VERSION,
} from "../evidence/schemas.ts";
import type {
  Attempt,
  ObservedExecutionPhase,
  ReasonCode,
} from "../evidence/schemas.ts";
import type {
  BuildFaultAttemptOptions,
  ObservedResidencyInfo,
  SlotReservation,
} from "./recoverySchemas.ts";

/** Returns safe fault reason codes for an incomplete attempt row. */
export function extractSafeAttemptFaults(
  attempt: Readonly<Attempt>,
): ReasonCode[] {
  if (attempt.invalidationReasons.length > 0) {
    return [...attempt.invalidationReasons];
  }
  if (!attempt.grade.complete && attempt.grade.reasonCodes.length > 0) {
    return attempt.grade.reasonCodes.filter((code) => {
      return code !== "ok";
    });
  }
  return ["accounting_incomplete"];
}

/** Collects deduplicated primary and additional fault reason codes. */
function _collectFaultCodes(
  options: Readonly<BuildFaultAttemptOptions>,
): ReasonCode[] {
  return [
    ...new Set<ReasonCode>([
      options.faultCode,
      ...(options.additionalFaultCodes ?? []),
    ]),
  ];
}

/** Builds a sanitized typed-fault `Execution` block for an unsettled slot. */
function _buildUnsettledFaultExecution(
  isInterrupted: boolean,
  lastObservedPhase: ObservedExecutionPhase,
): Attempt["execution"] {
  const reason = isInterrupted
    ? ("process_killed" as const)
    : ("unobserved" as const);
  const unknownOutcome = { status: "unknown" as const, reason };
  const isObservedPreLaunch =
    !isInterrupted &&
    (lastObservedPhase === "pre_launch" ||
      lastObservedPhase === "provisioning");
  return {
    exitCode: null,
    signal: null,
    supervisorTimeout: isObservedPreLaunch ? false : unknownOutcome,
    nativeTimeout: isObservedPreLaunch ? false : unknownOutcome,
    terminalReason: isObservedPreLaunch ? "launch_error" : "unknown",
    lastObservedPhase,
    turns: unknownOutcome,
    requestedCalls: unknownOutcome,
    callStarts: unknownOutcome,
    callFailures: unknownOutcome,
    errors: unknownOutcome,
    guardEvents: unknownOutcome,
    editEvents: unknownOutcome,
    compactionEvents: unknownOutcome,
    requests: unknownOutcome,
    firstPromptTokens: unknownOutcome,
    inputTokens: unknownOutcome,
    cacheReadTokens: unknownOutcome,
    cacheWriteTokens: unknownOutcome,
    outputTokens: unknownOutcome,
    interruptedRequests: unknownOutcome,
    drainedRequests: unknownOutcome,
    deliveredBytes: unknownOutcome,
    counterSource: "none",
    coverage: "missing",
  };
}

/** Builds a sanitized typed-fault `Grade` block for an unsettled slot. */
function _buildUnsettledFaultGrade(
  faultCodes: readonly ReasonCode[],
): Attempt["grade"] {
  const unk = { status: "unknown" as const, reason: "unobserved" as const };
  return {
    nativeRunId: null,
    nativeGradeOrTrialId: null,
    collected: unk,
    passed: unk,
    failed: unk,
    verifierStatus: "missing",
    outcome: "fault",
    reward: null,
    timedPass: false,
    successAfterTimeout: false,
    complete: false,
    reasonCodes: [...faultCodes],
  };
}

/** Extracts observed task metadata or tagged unknowns for a fault row. */
function _getFaultTaskFields(options: Readonly<BuildFaultAttemptOptions>): {
  fixtureOrInstructionHash: Attempt["fixtureOrInstructionHash"];
  verifierHash: Attempt["verifierHash"];
  taskBytes: Attempt["taskBytes"];
  calibrationStepBytes: Attempt["pairedOverheadInputs"]["calibrationStepBytes"];
} {
  const { slot, reservation, resources, taskMetadata } = options;
  const targetLabel = slot.arm === "bare-pi" ? "bare" : "addendum";
  const matched = resources.find((item) => {
    return item.arm === slot.arm && item.calibrationLabel === targetLabel;
  });
  const unk = { status: "unknown" as const, reason: "unobserved" as const };
  return {
    fixtureOrInstructionHash:
      taskMetadata?.fixtureOrInstructionHash ??
      reservation.fixtureOrInstructionHash ??
      unk,
    verifierHash: taskMetadata?.verifierHash ?? reservation.verifierHash ?? unk,
    taskBytes: taskMetadata?.taskBytes ?? reservation.taskBytes ?? unk,
    calibrationStepBytes:
      matched !== undefined
        ? {
            status: "observed" as const,
            value: matched.resourceByteCounts.totalBytes,
          }
        : unk,
  };
}

/** Computes fault residency without contradicting an observed reload. */
function _getFaultResidency(options: {
  isInterrupted: boolean;
  isObservedPreLaunch: boolean;
  observedResidency?: Readonly<ObservedResidencyInfo>;
  reservation: Readonly<SlotReservation>;
}): {
  warmState: Attempt["warmState"];
  reloaded: Attempt["reloaded"];
} {
  const reason = options.isInterrupted
    ? ("process_killed" as const)
    : ("unobserved" as const);
  const observedReloaded =
    options.observedResidency?.reloaded ?? options.reservation.observedReloaded;
  const observedWarmState =
    options.observedResidency?.warmState ??
    options.reservation.observedWarmState;
  if (observedReloaded === true || observedWarmState === "reloaded") {
    return { warmState: "reloaded", reloaded: true };
  }
  if (
    options.isObservedPreLaunch &&
    observedWarmState === "warm" &&
    observedReloaded === false
  ) {
    return { warmState: "warm", reloaded: false };
  }
  return {
    warmState: "unknown",
    reloaded: { status: "unknown", reason },
  };
}

/** Computes phase and pre-launch status for an unsettled fault attempt. */
function _getFaultTimingContext(
  options: Readonly<BuildFaultAttemptOptions>,
  isInterrupted: boolean,
): {
  elapsedReason: "process_killed" | "unobserved";
  lastObservedPhase: ObservedExecutionPhase;
  isObservedPreLaunch: boolean;
} {
  const elapsedReason = isInterrupted ? "process_killed" : "unobserved";
  const lastObservedPhase =
    options.lastObservedPhase ??
    options.reservation.lastObservedPhase ??
    "unknown";
  const isObservedPreLaunch =
    !isInterrupted &&
    (lastObservedPhase === "pre_launch" ||
      lastObservedPhase === "provisioning");
  return { elapsedReason, lastObservedPhase, isObservedPreLaunch };
}

/** Computes timing and residency fields for an unsettled fault attempt. */
function _getFaultAttemptEnvelope(
  options: Readonly<BuildFaultAttemptOptions>,
  isInterrupted: boolean,
): {
  warmState: Attempt["warmState"];
  reloaded: Attempt["reloaded"];
  reservedAtUtc: string;
  startedAtUtc: Attempt["startedAtUtc"];
  elapsedMs: Attempt["elapsedMs"];
  lastObservedPhase: ObservedExecutionPhase;
} {
  const timing = _getFaultTimingContext(options, isInterrupted);
  const residency = _getFaultResidency({
    isInterrupted,
    isObservedPreLaunch: timing.isObservedPreLaunch,
    observedResidency: options.observedResidency,
    reservation: options.reservation,
  });
  return {
    warmState: residency.warmState,
    reloaded: residency.reloaded,
    reservedAtUtc: options.reservation.reservedAtUtc,
    startedAtUtc: {
      status: "unknown",
      reason: timing.isObservedPreLaunch
        ? "not_applicable"
        : timing.elapsedReason,
    },
    elapsedMs: { status: "unknown", reason: timing.elapsedReason },
    lastObservedPhase: timing.lastObservedPhase,
  };
}

/**
 * Constructs a schema-validated sanitized fault `Attempt` row for a durably
 * reserved slot that threw or was interrupted before normal row persistence.
 *
 * @param options Campaign ID, slot, durable reservation, resources, fault code.
 * @returns Validated invalidated `Attempt` preserving group and global ordinal.
 */
export function buildFaultAttemptFromReservation(
  options: Readonly<BuildFaultAttemptOptions>,
): Attempt {
  const { campaignId, slot, reservation } = options;
  const faultCodes = _collectFaultCodes(options);
  const isInterrupted = faultCodes.includes("interrupted");
  const unk = { status: "unknown" as const, reason: "unobserved" as const };
  const envelope = _getFaultAttemptEnvelope(options, isInterrupted);
  const fields = _getFaultTaskFields(options);
  return ATTEMPT_SCHEMA.parse({
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    campaignId,
    slot,
    attemptGroup: reservation.attemptGroup,
    valid: false,
    invalidationReasons: faultCodes,
    fixtureOrInstructionHash: fields.fixtureOrInstructionHash,
    verifierHash: fields.verifierHash,
    configId: reservation.configId,
    actualOrder: reservation.actualOrder,
    warmState: envelope.warmState,
    reloaded: envelope.reloaded,
    reservedAtUtc: envelope.reservedAtUtc,
    startedAtUtc: envelope.startedAtUtc,
    elapsedMs: envelope.elapsedMs,
    terminationLatencyMs: unk,
    taskBytes: fields.taskBytes,
    firstRequestFingerprints: unk,
    pairedOverheadInputs: {
      calibrationStepBytes: fields.calibrationStepBytes,
      firstPromptTokens: unk,
      taskBytes: fields.taskBytes,
    },
    execution: _buildUnsettledFaultExecution(
      isInterrupted,
      envelope.lastObservedPhase,
    ),
    grade: _buildUnsettledFaultGrade(faultCodes),
  });
}
