import type { AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import {
  classifyThrownBashError,
  createCallUpdateTracker,
  processResolvedCheckOutput,
  processThrownCheckOutput,
  validateResolvedBashResult,
  type CallUpdateState,
  type ValidatedResolvedBash,
} from "../checkResultHelpers/checkResultHelpers.ts";
import type { Check } from "../declarations/declarationsHelpers.ts";
import type {
  CheckResult,
  CheckSpillStatus,
} from "../recordsHelpers/recordsHelpers.ts";
import {
  admitCheckOrRecordFailure,
  revalidateAndComputeTimeout,
  scanBeforeCheck,
  tryScanTreeDigest,
} from "./checkAuthorizationHelpers.ts";
import {
  appendCheckResult,
  checkLiveAndCwd,
  checkPassLiveness,
  makeDurationMsFromInterval,
  recordIncompleteCheck,
  recordLivenessInterruption,
} from "./checkLivenessHelpers.ts";
import type {
  CheckStepContext,
  PassLoopState,
  PassRunnerContext,
} from "./runChecks.types.ts";

type ExecuteResult =
  | { kind: "resolved"; result: unknown }
  | { kind: "thrown"; error: unknown };

type FinalizeResolvedOptions = {
  step: CheckStepContext;
  beforeDigest: string;
  result: unknown;
  updateState: Readonly<CallUpdateState>;
};

type FinalizeThrownOptions = {
  step: CheckStepContext;
  beforeDigest: string;
  error: unknown;
  updateState: Readonly<CallUpdateState>;
};

type PersistOrdinaryCheckOptions = {
  step: CheckStepContext;
  beforeDigest: string;
  afterDigest: string;
  validated: ValidatedResolvedBash;
  updateState: Readonly<CallUpdateState>;
};

/** Executes one check directly via pi's `createBashTool(cwd).execute`. */
async function _executeBashDirectly(
  options: Readonly<{
    step: CheckStepContext;
    timeoutSeconds: number;
    onUpdate: AgentToolUpdateCallback<unknown>;
  }>,
): Promise<ExecuteResult> {
  const { step, timeoutSeconds, onUpdate } = options;
  try {
    const bashTool = step.runner.createBashToolFunction(
      step.runner.options.run.workspace.cwd,
    );
    const result = await bashTool.execute(
      step.toolCallId,
      { command: step.check.command, timeout: timeoutSeconds },
      step.runner.effectiveSignal,
      onUpdate,
    );
    return { kind: "resolved", result };
  } catch (error: unknown) {
    return { kind: "thrown", error };
  }
}

/** Finalizes a thrown check execution with same-call spill bridging. */
async function _finalizeThrownExecution(
  options: Readonly<FinalizeThrownOptions>,
): Promise<void> {
  const { step, beforeDigest, error, updateState } = options;
  const classified = classifyThrownBashError({
    error,
    isSignalAborted: step.runner.effectiveSignal?.aborted === true,
  });
  const processed = await processThrownCheckOutput({
    run: step.runner.options.run,
    checkShell: step.runner.checkShell,
    toolCallId: step.toolCallId,
    command: step.check.command,
    classified,
    updateState,
    declaredCommands: step.runner.declaredCommands,
  });
  await recordIncompleteCheck({
    step,
    beforeDigest,
    afterDigest: "unknown",
    failureKind: classified.failureKind,
    passFailureKind: classified.failureKind,
    reason: classified.reason,
    tail: processed.tail,
    truncated: processed.truncated,
    spill: processed.spill,
  });
}

/** Marks pass stop conditions after appending an ordinary check result. */
function _applyPostAppendStopRules(
  options: Readonly<{
    state: PassLoopState;
    afterDigest: string;
    spillStatus: CheckSpillStatus["status"];
  }>,
): void {
  if (options.spillStatus === "lost") {
    options.state.failure = {
      failureKind: "spill-lost",
      reason: "Check output spill could not be retained.",
    };
    return;
  }
  if (options.afterDigest !== options.state.passDigest) {
    options.state.failure = {
      failureKind: "drift",
      reason: "Workspace files changed during check execution.",
    };
  }
}

/** Builds one ordinary `CheckResult` record from verified check outputs. */
function _buildOrdinaryCheckResult(
  options: Readonly<{
    step: CheckStepContext;
    beforeDigest: string;
    afterDigest: string;
    exitCode: number;
    processed: { tail: string; truncated: boolean; spill: CheckSpillStatus };
  }>,
): CheckResult {
  const { step, beforeDigest, afterDigest, exitCode, processed } = options;
  return {
    phase: step.runner.options.phase,
    attempt: step.runner.options.attempt,
    id: step.check.id,
    recordedAt: step.runner.wallClock().toISOString(),
    durationMs: makeDurationMsFromInterval({
      startedAtMs: step.startedAtMs,
      endedAtMs: step.runner.now(),
    }),
    beforeDigest,
    afterDigest,
    exitCode,
    tail: processed.tail,
    truncated: processed.truncated,
    spill: processed.spill,
  };
}

/** Processes spills/output and persists one ordinary resolved check row. */
async function _persistOrdinaryCheckResult(
  options: Readonly<PersistOrdinaryCheckOptions>,
): Promise<void> {
  const { step, beforeDigest, afterDigest, validated, updateState } = options;
  const { runner, state } = step;
  const processed = await processResolvedCheckOutput({
    run: runner.options.run,
    checkShell: runner.checkShell,
    validated,
    updateState,
    declaredCommands: runner.declaredCommands,
  });
  const postSpillLiveness = checkPassLiveness(runner);
  if (!postSpillLiveness.ok) {
    await recordLivenessInterruption({
      step,
      liveness: postSpillLiveness,
      beforeDigest,
      afterDigest,
      ...processed,
    });
    return;
  }
  const result = _buildOrdinaryCheckResult({
    step,
    beforeDigest,
    afterDigest,
    exitCode: validated.exitCode,
    processed,
  });
  const appended = await appendCheckResult({ runner, state, result });
  if (!appended.ok) {
    state.failure = { failureKind: "storage-error", reason: appended.reason };
    return;
  }
  _applyPostAppendStopRules({
    state,
    afterDigest,
    spillStatus: processed.spill.status,
  });
}

/** Scans workspace tree right after check exit, or records failure. */
async function _scanAfterExecution(
  options: Readonly<{ step: CheckStepContext; beforeDigest: string }>,
): Promise<string | undefined> {
  const { step, beforeDigest } = options;
  const afterDigest = await tryScanTreeDigest(step.runner);
  const postScanLiveness = checkPassLiveness(step.runner);
  if (!postScanLiveness.ok) {
    await recordLivenessInterruption({
      step,
      liveness: postScanLiveness,
      beforeDigest,
      afterDigest: afterDigest ?? "unknown",
    });
    return undefined;
  }
  if (afterDigest === undefined) {
    await recordIncompleteCheck({
      step,
      beforeDigest,
      afterDigest: "unknown",
      failureKind: "scan-error",
      passFailureKind: "scan-error",
      reason: "Workspace tree scan failed after check execution.",
    });
    return undefined;
  }
  return afterDigest;
}

/** Validates resolved status, scans immediately after exit, then persists. */
async function _finalizeResolvedExecution(
  options: Readonly<FinalizeResolvedOptions>,
): Promise<void> {
  const { step, beforeDigest, result, updateState } = options;
  const postExecuteLiveness = checkPassLiveness(step.runner);
  if (!postExecuteLiveness.ok) {
    await recordLivenessInterruption({
      step,
      liveness: postExecuteLiveness,
      beforeDigest,
    });
    return;
  }
  const validated = validateResolvedBashResult({
    rawResult: result,
    toolCallId: step.toolCallId,
    command: step.check.command,
    updateState,
  });
  if (validated === undefined) {
    await recordIncompleteCheck({
      step,
      beforeDigest,
      afterDigest: "unknown",
      failureKind: "invalid-status",
      passFailureKind: "invalid-status",
      reason: "Check returned missing or contradictory exit status metadata.",
    });
    return;
  }
  const afterDigest = await _scanAfterExecution({ step, beforeDigest });
  if (afterDigest === undefined) {
    return;
  }
  await _persistOrdinaryCheckResult({
    step,
    beforeDigest,
    afterDigest,
    validated,
    updateState,
  });
}

/** Creates an isolated `onUpdate` bridge for one check call ID. */
function _createUpdateBridge(step: Readonly<CheckStepContext>): {
  onUpdate: AgentToolUpdateCallback<unknown>;
  snapshot: () => CallUpdateState;
} {
  const updateTracker = createCallUpdateTracker();
  const onUpdate: AgentToolUpdateCallback<unknown> = (partialResult) => {
    try {
      updateTracker.observe(partialResult);
      step.runner.checkShell.update({
        type: "tool_execution_update",
        toolCallId: step.toolCallId,
        toolName: "bash",
        args: { command: step.check.command },
        partialResult,
      });
    } catch {
      // Never allow malformed update frames to abort check execution.
    }
  };
  return { onUpdate, snapshot: updateTracker.snapshot };
}

/** Executes one admitted check via pi bash and dispatches its outcome. */
async function _executeAndFinalizeCheck(
  options: Readonly<{
    step: CheckStepContext;
    beforeDigest: string;
    timeoutSeconds: number;
  }>,
): Promise<void> {
  const { step, beforeDigest, timeoutSeconds } = options;
  const updateBridge = _createUpdateBridge(step);
  const executed = await _executeBashDirectly({
    step,
    timeoutSeconds,
    onUpdate: updateBridge.onUpdate,
  });
  const updateState = updateBridge.snapshot();
  if (executed.kind === "thrown") {
    await _finalizeThrownExecution({
      step,
      beforeDigest,
      error: executed.error,
      updateState,
    });
    return;
  }
  await _finalizeResolvedExecution({
    step,
    beforeDigest,
    result: executed.result,
    updateState,
  });
}

/**
 * Runs one declared check serially through authorization, scans, and bash.
 *
 * Called once per declared check inside `runChecks`.
 */
export async function runOneCheck(
  options: Readonly<{
    runner: PassRunnerContext;
    state: PassLoopState;
    check: Check;
  }>,
): Promise<void> {
  const { runner, state, check } = options;
  if (state.failure !== undefined) {
    return;
  }
  const preCheck = await checkLiveAndCwd(runner);
  if (!preCheck.ok) {
    state.failure = {
      failureKind: preCheck.failureKind,
      reason: preCheck.reason,
    };
    return;
  }
  const step: CheckStepContext = {
    runner,
    state,
    check,
    toolCallId: runner.generateCallId(),
    startedAtMs: runner.now(),
  };
  const revalidate = await admitCheckOrRecordFailure(step);
  if (revalidate === undefined) {
    return;
  }
  const beforeDigest = await scanBeforeCheck(step);
  if (beforeDigest === undefined) {
    return;
  }
  const timeoutSeconds = await revalidateAndComputeTimeout({
    step,
    beforeDigest,
    revalidate,
  });
  if (timeoutSeconds === undefined) {
    return;
  }
  await _executeAndFinalizeCheck({ step, beforeDigest, timeoutSeconds });
}
