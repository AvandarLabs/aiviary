import type { Attempt } from "../../evidence/schemas.ts";
import type { Slot } from "../../schedule/schedule.ts";
import { DIG_A, DIG_B, HEX_C, obs } from "./campaignTestHelpers.ts";

/** Builds synthetic execution metrics for a pass, loss, or fault attempt. */
function _buildSyntheticExecution(isFault: boolean): Attempt["execution"] {
  const unk = { status: "unknown" as const, reason: "stream_dropped" as const };
  return {
    exitCode: isFault ? 1 : 0,
    signal: null,
    supervisorTimeout: false,
    nativeTimeout: false,
    terminalReason: isFault ? "transport_error" : "normal_stop",
    turns: obs(2),
    requestedCalls: isFault ? unk : obs(2),
    callStarts: isFault ? unk : obs(2),
    callFailures: obs(0),
    errors: obs(isFault ? 1 : 0),
    guardEvents: obs(0),
    editEvents: obs(1),
    compactionEvents: obs(0),
    requests: obs(2),
    firstPromptTokens: isFault ? unk : obs(950),
    inputTokens: isFault ? unk : obs(1900),
    cacheReadTokens: isFault ? unk : obs(400),
    cacheWriteTokens: isFault ? unk : obs(0),
    outputTokens: isFault ? unk : obs(180),
    interruptedRequests: obs(0),
    drainedRequests: obs(0),
    deliveredBytes: obs(512),
    counterSource: isFault ? "none" : "relay_and_pi",
    coverage: isFault ? "partial" : "complete",
  };
}

/** Builds synthetic grade payload for a pass, loss, or fault attempt. */
function _buildSyntheticGrade(
  slot: Readonly<Slot>,
  mode: "pass" | "loss" | "fault" | "no_verifier_tests",
): Attempt["grade"] {
  const isPass = mode === "pass";
  const isFault = mode === "fault";
  const noTests = mode === "no_verifier_tests";
  const unk = { status: "unknown" as const, reason: "stream_dropped" as const };
  return {
    nativeRunId: slot.tier === "inner" ? "smevals-run-0001" : "harbor-job-0001",
    nativeGradeOrTrialId:
      isFault || noTests
        ? null
        : slot.tier === "inner"
          ? "grade-def-0001"
          : "trial-out-0001",
    collected: isFault ? unk : obs(noTests ? 0 : 4),
    passed: isFault ? unk : obs(isPass ? 4 : 0),
    failed: isFault ? unk : obs(isPass ? 0 : noTests ? 0 : 4),
    verifierStatus: isFault
      ? "missing"
      : noTests
        ? "error"
        : isPass
          ? "passed"
          : "failed",
    outcome: isFault || noTests ? "incomplete" : isPass ? "pass" : "fail",
    reward: isFault || noTests ? null : isPass ? 1 : 0,
    timedPass: isPass,
    successAfterTimeout: false,
    complete: !isFault && !noTests,
    reasonCodes: isFault
      ? ["transport_failed"]
      : noTests
        ? ["no_tests_collected"]
        : isPass
          ? ["ok"]
          : ["task_failed"],
  };
}

/** Synthesizes a valid or faulted `Attempt` for a slot execution callback. */
export function buildSyntheticAttempt(options: {
  campaignId: string;
  slot: Slot;
  configId: string;
  attemptGroup: number;
  actualOrder: number;
  mode: "pass" | "loss" | "fault" | "no_verifier_tests";
}): Attempt {
  const { slot, mode } = options;
  const isFault = mode === "fault";
  const noTests = mode === "no_verifier_tests";
  const unk = { status: "unknown" as const, reason: "stream_dropped" as const };
  return {
    schemaVersion: 1,
    campaignId: options.campaignId,
    slot,
    attemptGroup: options.attemptGroup,
    valid: !isFault && !noTests,
    invalidationReasons: isFault
      ? ["transport_failed"]
      : noTests
        ? ["no_tests_collected"]
        : [],
    fixtureOrInstructionHash: DIG_A,
    verifierHash: DIG_B,
    configId: options.configId,
    actualOrder: options.actualOrder,
    warmState: "warm",
    reloaded: false,
    startedAtUtc: "2026-12-19T06:00:00.000Z",
    elapsedMs: 120,
    terminationLatencyMs: obs(5),
    taskBytes: 256,
    firstRequestFingerprints: isFault
      ? unk
      : {
          systemPromptSha256: slot.commonId,
          systemPromptBytes: 2148,
          toolsSha256: HEX_C,
          toolsBytes: 2836,
        },
    pairedOverheadInputs: {
      calibrationStepBytes: obs(4984),
      firstPromptTokens: isFault ? unk : obs(950),
      taskBytes: 256,
    },
    execution: _buildSyntheticExecution(isFault),
    grade: _buildSyntheticGrade(slot, mode),
  };
}
