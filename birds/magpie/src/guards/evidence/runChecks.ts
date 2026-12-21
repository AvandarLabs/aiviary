import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import {
  createBashTool,
  type AgentToolResult,
  type AgentToolUpdateCallback,
  type ExtensionContext,
  type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { authorize } from "../safety/authorize.ts";
import type { Admission, RevalidationResult } from "../safety/safety.types.ts";
import { createShell } from "../shell/createShell.ts";
import { makeTimeoutSecondsFromBudget } from "../shell/makeTimeoutSecondsFromBudget/makeTimeoutSecondsFromBudget.ts";
import type { RetainSpillFunction, ShellGuard } from "../shell/shell.types.ts";
import {
  classifyThrownBashError,
  createCallUpdateTracker,
  processResolvedCheckOutput,
  processThrownCheckOutput,
  validateResolvedBashResult,
  verifyRetainedSpillPaths,
  type CallUpdateState,
  type ValidatedResolvedBash,
} from "./checkResultHelpers.ts";
import type { Check } from "./declarations.ts";
import type { EvidenceRun, Ledger } from "./ledger.ts";
import {
  isKnownTreeDigest,
  type CheckFailureKind,
  type CheckPhase,
  type CheckResult,
  type CheckSpillStatus,
} from "./records.ts";

/** Factory signature matching pi's exported `createBashTool`. */
export type CreateBashToolFunction = typeof createBashTool;

/** Authorization function signature matching M4's `authorize`. */
export type AuthorizeFunction = typeof authorize;

/** Failure categories describing why a serial check pass did not complete. */
export type PassIncompleteKind = CheckFailureKind | "drift" | "spill-lost";

/** Result of verifying live working directory alignment before check steps. */
export type CheckCwdResult = { ok: true } | { ok: false; reason: string };

/** Inputs required to execute one serial pass of all declared checks. */
export type PassOptions = {
  run: Readonly<EvidenceRun>;
  ledger: Readonly<Ledger>;
  phase: CheckPhase;
  attempt: number;
  ctx: ExtensionContext;
  signal?: AbortSignal;
  authorize?: AuthorizeFunction;
  remainingMs: () => number;
  isCurrent: () => boolean;
  isHealthy?: () => boolean;
  isStopped?: () => boolean;
  verifyCwd?: () => Promise<CheckCwdResult>;
  createBashTool?: CreateBashToolFunction;
  retainSpill?: RetainSpillFunction;
  now?: () => number;
  wallClock?: () => Date;
  generateCallId?: () => string;
  gitEnv?: Record<string, string>;
};

/** Outcome returned after running one serial pass of declared checks. */
export type Pass =
  | {
      complete: true;
      phase: CheckPhase;
      attempt: number;
      digest: string;
      results: CheckResult[];
    }
  | {
      complete: false;
      phase: CheckPhase;
      attempt: number;
      reason: string;
      failureKind: PassIncompleteKind;
      results: CheckResult[];
    };

type PassLiveness =
  | { ok: true; remainingMs: number }
  | { ok: false; failureKind: "aborted" | "timeout"; reason: string };

type PassAdmissionCheck =
  | { ok: true; remainingMs: number }
  | {
      ok: false;
      failureKind: "aborted" | "timeout" | "denied";
      reason: string;
    };

type PassRunnerContext = {
  options: Readonly<PassOptions>;
  effectiveSignal: AbortSignal | undefined;
  authContext: ExtensionContext;
  authorizeFunction: AuthorizeFunction;
  createBashToolFunction: CreateBashToolFunction;
  checkShell: ShellGuard;
  declaredCommands: string[];
  now: () => number;
  wallClock: () => Date;
  generateCallId: () => string;
};

type PassLoopState = {
  passDigest: string | undefined;
  results: CheckResult[];
  failure: { reason: string; failureKind: PassIncompleteKind } | undefined;
};

type ExecuteResult =
  | { kind: "resolved"; result: AgentToolResult<unknown> }
  | { kind: "thrown"; error: unknown };

type CheckStepContext = {
  runner: PassRunnerContext;
  state: PassLoopState;
  check: Check;
  toolCallId: string;
  startedAtMs: number;
};

type RecordIncompleteOptions = {
  step: CheckStepContext;
  beforeDigest: string;
  afterDigest: string;
  failureKind: CheckFailureKind;
  passFailureKind: PassIncompleteKind;
  reason: string;
  tail?: string;
  truncated?: boolean;
  spill?: CheckSpillStatus;
};

type LivenessInterruptionOptions = {
  step: CheckStepContext;
  liveness: Extract<PassLiveness, { ok: false }>;
  beforeDigest: string;
  afterDigest?: string;
  tail?: string;
  truncated?: boolean;
  spill?: CheckSpillStatus;
};

type HandleResolvedOptions = {
  step: CheckStepContext;
  beforeDigest: string;
  result: AgentToolResult<unknown>;
  updateState: Readonly<CallUpdateState>;
};

type HandleThrownOptions = {
  step: CheckStepContext;
  beforeDigest: string;
  error: unknown;
  updateState: Readonly<CallUpdateState>;
};

type IncompletePassBuildOptions = {
  runner: PassRunnerContext;
  state: PassLoopState;
  reason: string;
  failureKind: PassIncompleteKind;
};

type PersistOrdinaryCheckOptions = {
  step: CheckStepContext;
  beforeDigest: string;
  afterDigest: string;
  validated: ValidatedResolvedBash;
  updateState: Readonly<CallUpdateState>;
};

/** Safely reads `ctx.signal` without throwing on getter failures. */
function _readContextSignal(ctx: ExtensionContext): AbortSignal | undefined {
  try {
    return ctx.signal;
  } catch {
    return undefined;
  }
}

/** Safely reads `ctx.cwd` without throwing on invalidated contexts. */
function _readContextCwd(ctx: ExtensionContext): string {
  try {
    return typeof ctx.cwd === "string" ? ctx.cwd : "";
  } catch {
    return "";
  }
}

/** Resolves live `ctx.cwd` against the captured run workspace cwd. */
async function _verifyDefaultContextCwd(
  runner: Readonly<PassRunnerContext>,
): Promise<CheckCwdResult> {
  const rawCwd = _readContextCwd(runner.options.ctx);
  if (rawCwd.trim() === "" || rawCwd.includes("\0")) {
    return {
      ok: false,
      reason: "Current working directory is unavailable for declared checks.",
    };
  }
  try {
    const canonicalCwd = await realpath(resolve(rawCwd));
    const postRawCwd = _readContextCwd(runner.options.ctx);
    if (
      postRawCwd !== rawCwd ||
      canonicalCwd !== runner.options.run.workspace.cwd
    ) {
      return {
        ok: false,
        reason:
          "Refused declared checks after switching away from the launch working directory.",
      };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      reason: "Current working directory could not be verified for checks.",
    };
  }
}

/** Verifies live context cwd using caller override or default realpath. */
async function _verifyPassCwd(
  runner: Readonly<PassRunnerContext>,
): Promise<CheckCwdResult> {
  if (runner.options.verifyCwd === undefined) {
    return _verifyDefaultContextCwd(runner);
  }
  try {
    return await runner.options.verifyCwd();
  } catch {
    return {
      ok: false,
      reason: "Current working directory could not be verified for checks.",
    };
  }
}

/** Combines run/session signal and `ctx.signal` into one effective signal. */
function _combineAbortSignals(
  options: Readonly<{
    runSignal: AbortSignal | undefined;
    contextSignal: AbortSignal | undefined;
  }>,
): AbortSignal | undefined {
  const { runSignal, contextSignal } = options;
  if (runSignal !== undefined && contextSignal !== undefined) {
    return runSignal === contextSignal
      ? runSignal
      : AbortSignal.any([runSignal, contextSignal]);
  }
  return runSignal ?? contextSignal;
}

/** Exposes `effectiveSignal` as `ctx.signal` without mutating `ctx`. */
function _createContextWithSignal(
  options: Readonly<{
    ctx: ExtensionContext;
    effectiveSignal: AbortSignal | undefined;
  }>,
): ExtensionContext {
  const { ctx, effectiveSignal } = options;
  if (effectiveSignal === undefined) {
    return ctx;
  }
  return new Proxy(ctx, {
    get(target, property) {
      if (property === "signal") {
        return effectiveSignal;
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Checks ownership, M3 health, M4 stop, signal cancellation, and budget. */
function _checkPassLiveness(runner: Readonly<PassRunnerContext>): PassLiveness {
  const { options, effectiveSignal } = runner;
  if (options.isCurrent() !== true) {
    return {
      ok: false,
      failureKind: "aborted",
      reason: "Session or run is no longer current.",
    };
  }
  if (options.isHealthy !== undefined && options.isHealthy() !== true) {
    return {
      ok: false,
      failureKind: "aborted",
      reason: "Magpie runtime is blocked or unhealthy.",
    };
  }
  if (options.isStopped !== undefined && options.isStopped() === true) {
    return {
      ok: false,
      failureKind: "aborted",
      reason: "Magpie run has already stopped.",
    };
  }
  if (effectiveSignal?.aborted === true) {
    return {
      ok: false,
      failureKind: "aborted",
      reason: "Check execution was cancelled.",
    };
  }
  const remainingMs = options.remainingMs();
  if (!Number.isFinite(remainingMs) || remainingMs <= 0) {
    return {
      ok: false,
      failureKind: "timeout",
      reason: "Run wall-time budget exhausted.",
    };
  }
  return { ok: true, remainingMs };
}

/** Checks ownership, liveness, budget, and live canonical cwd together. */
async function _checkLiveAndCwd(
  runner: Readonly<PassRunnerContext>,
): Promise<PassAdmissionCheck> {
  const preLiveness = _checkPassLiveness(runner);
  if (!preLiveness.ok) {
    return preLiveness;
  }
  const cwdCheck = await _verifyPassCwd(runner);
  const postLiveness = _checkPassLiveness(runner);
  if (!postLiveness.ok) {
    return postLiveness;
  }
  if (!cwdCheck.ok) {
    return { ok: false, failureKind: "denied", reason: cwdCheck.reason };
  }
  return postLiveness;
}

/** Validates phase, attempt, selection, and ledger scope consistency. */
function _validatePassInputs(
  options: Readonly<PassOptions>,
): string | undefined {
  if (options.phase === "baseline" && options.attempt !== 0) {
    return "Baseline check pass requires attempt 0.";
  }
  if (
    options.phase === "completion" &&
    (!Number.isSafeInteger(options.attempt) || options.attempt < 1)
  ) {
    return "Completion check pass requires a positive integer attempt.";
  }
  if (
    options.run.selection.kind !== "declared" ||
    options.run.selection.checks.length === 0
  ) {
    return "Check pass requires a non-empty declared check selection.";
  }
  const ledgerRef = options.ledger.ref;
  if (
    options.run.workspace.cwd !== ledgerRef.workspace.cwd ||
    options.run.selection.declarationDigest !==
      ledgerRef.selection.declarationDigest ||
    options.run.checkpoint.tree.runId !== ledgerRef.checkpoint.tree.runId
  ) {
    return "Check pass run metadata does not match open ledger reference.";
  }
  return undefined;
}

/** Builds the immutable runner context for one `runChecks` pass. */
function _createPassRunnerContext(
  options: Readonly<PassOptions>,
): PassRunnerContext {
  const effectiveSignal = _combineAbortSignals({
    runSignal: options.signal,
    contextSignal: _readContextSignal(options.ctx),
  });
  return {
    options,
    effectiveSignal,
    authContext: _createContextWithSignal({
      ctx: options.ctx,
      effectiveSignal,
    }),
    authorizeFunction: options.authorize ?? authorize,
    createBashToolFunction: options.createBashTool ?? createBashTool,
    checkShell: createShell(options.retainSpill, { trackRetainedSpills: true }),
    declaredCommands: options.run.selection.checks.map((check) => {
      return check.command;
    }),
    now:
      options.now ??
      (() => {
        return performance.now();
      }),
    wallClock:
      options.wallClock ??
      (() => {
        return new Date();
      }),
    generateCallId:
      options.generateCallId ??
      (() => {
        return `magpie-check-${randomUUID()}`;
      }),
  };
}

/** Computes a bounded non-negative safe integer duration in milliseconds. */
function _computeDurationMs(
  options: Readonly<{ startedAtMs: number; endedAtMs: number }>,
): number {
  const delta = options.endedAtMs - options.startedAtMs;
  if (!Number.isFinite(delta) || delta <= 0) {
    return 0;
  }
  const rounded = Math.round(delta);
  return Number.isSafeInteger(rounded) && rounded > 0 ? rounded : 0;
}

/** Appends one check result into the ledger and captures storage failures. */
async function _appendCheckResult(
  options: Readonly<{
    runner: PassRunnerContext;
    state: PassLoopState;
    result: CheckResult;
  }>,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    await options.runner.options.ledger.append(options.result);
    options.state.results.push(options.result);
    return { ok: true };
  } catch {
    return {
      ok: false,
      reason: "Failed to persist check result in evidence ledger.",
    };
  }
}

/** Builds and appends one failed check row, then marks pass failure. */
async function _recordIncompleteCheck(
  options: Readonly<RecordIncompleteOptions>,
): Promise<void> {
  const { runner, state, check, startedAtMs } = options.step;
  const result: CheckResult = {
    phase: runner.options.phase,
    attempt: runner.options.attempt,
    id: check.id,
    recordedAt: runner.wallClock().toISOString(),
    durationMs: _computeDurationMs({ startedAtMs, endedAtMs: runner.now() }),
    beforeDigest: options.beforeDigest,
    afterDigest: options.afterDigest,
    failureKind: options.failureKind,
    tail: options.tail ?? "",
    truncated: options.truncated ?? false,
    spill: options.spill ?? { status: "none" },
  };
  const appended = await _appendCheckResult({ runner, state, result });
  if (!appended.ok && runner.options.isCurrent() === true) {
    state.failure = { failureKind: "storage-error", reason: appended.reason };
    return;
  }
  state.failure = {
    failureKind: options.passFailureKind,
    reason: options.reason,
  };
}

/** Invokes M4 `authorize` with a local bash `ToolCallEvent`. */
async function _authorizeCheckCall(
  step: Readonly<CheckStepContext>,
): Promise<Admission> {
  const { runner, check, toolCallId } = step;
  const toolCallEvent: ToolCallEvent = {
    type: "tool_call",
    toolCallId,
    toolName: "bash",
    input: { command: check.command },
  };
  try {
    return await runner.authorizeFunction({
      workspace: runner.options.run.workspace,
      event: toolCallEvent,
      ctx: runner.authContext,
      remainingMs: runner.options.remainingMs,
      isCurrent: () => {
        return _checkPassLiveness(runner).ok;
      },
      ...(runner.options.gitEnv !== undefined
        ? { gitEnv: runner.options.gitEnv }
        : {}),
    });
  } catch {
    return {
      block: true,
      reason: "Blocked: safety authorization failed unexpectedly.",
    };
  }
}

/** Authorizes one check and returns its required `revalidate` callback. */
async function _admitCheckOrRecordFailure(
  step: Readonly<CheckStepContext>,
): Promise<(() => Promise<RevalidationResult>) | undefined> {
  const admission = await _authorizeCheckCall(step);
  const postAuth = await _checkLiveAndCwd(step.runner);
  if (!postAuth.ok) {
    await _recordIncompleteCheck({
      step,
      beforeDigest: "unknown",
      afterDigest: "unknown",
      failureKind: postAuth.failureKind,
      passFailureKind: postAuth.failureKind,
      reason: postAuth.reason,
    });
    return undefined;
  }
  if (admission.block || typeof admission.revalidate !== "function") {
    const reason = admission.block
      ? admission.reason
      : "Refused check execution: safety admission omitted revalidation.";
    await _recordIncompleteCheck({
      step,
      beforeDigest: "unknown",
      afterDigest: "unknown",
      failureKind: "denied",
      passFailureKind: "denied",
      reason,
    });
    return undefined;
  }
  return admission.revalidate;
}

/** Runs `checkpoint.tree.scan` and returns either a digest or `undefined`. */
async function _tryScanTreeDigest(
  runner: Readonly<PassRunnerContext>,
): Promise<string | undefined> {
  try {
    const digest = await runner.options.run.checkpoint.tree.scan(
      runner.options.run.selection.declarationDigest,
    );
    return isKnownTreeDigest(digest) ? digest : undefined;
  } catch {
    return undefined;
  }
}

/** Scans workspace tree after waits and verifies stability against pass. */
async function _scanBeforeCheck(
  step: Readonly<CheckStepContext>,
): Promise<string | undefined> {
  const beforeDigest = await _tryScanTreeDigest(step.runner);
  const liveness = _checkPassLiveness(step.runner);
  if (!liveness.ok) {
    await _recordIncompleteCheck({
      step,
      beforeDigest: beforeDigest ?? "unknown",
      afterDigest: "unknown",
      failureKind: liveness.failureKind,
      passFailureKind: liveness.failureKind,
      reason: liveness.reason,
    });
    return undefined;
  }
  if (beforeDigest === undefined) {
    await _recordIncompleteCheck({
      step,
      beforeDigest: "unknown",
      afterDigest: "unknown",
      failureKind: "scan-error",
      passFailureKind: "scan-error",
      reason: "Workspace tree scan failed before check execution.",
    });
    return undefined;
  }
  if (step.state.passDigest === undefined) {
    step.state.passDigest = beforeDigest;
    return beforeDigest;
  }
  if (beforeDigest !== step.state.passDigest) {
    await _recordIncompleteCheck({
      step,
      beforeDigest,
      afterDigest: "unknown",
      failureKind: "scan-error",
      passFailureKind: "drift",
      reason: "Workspace files changed between checks.",
    });
    return undefined;
  }
  return beforeDigest;
}

/** Records a failed liveness check onto the ledger for the active check. */
async function _recordLivenessInterruption(
  options: Readonly<LivenessInterruptionOptions>,
): Promise<void> {
  await _recordIncompleteCheck({
    step: options.step,
    beforeDigest: options.beforeDigest,
    afterDigest: options.afterDigest ?? "unknown",
    failureKind: options.liveness.failureKind,
    passFailureKind: options.liveness.failureKind,
    reason: options.liveness.reason,
    tail: options.tail,
    truncated: options.truncated,
    spill: options.spill,
  });
}

/** Runs `revalidate` safely, converting unexpected throws into denials. */
function _invokeRevalidationSafely(
  revalidate: () => Promise<RevalidationResult>,
): Promise<RevalidationResult> {
  return revalidate().catch((): RevalidationResult => {
    return {
      ok: false,
      reason: "Blocked: target revalidation failed unexpectedly.",
    };
  });
}

type PostRevalidateCheckOptions = {
  step: CheckStepContext;
  capturedCtx: ExtensionContext;
  verifiedRawCwd: string;
  revalidation: RevalidationResult;
};

/** Synchronously validates liveness, context/cwd, revalidation, and timeout. */
function _validatePostRevalidateSync(
  options: Readonly<PostRevalidateCheckOptions>,
):
  | { ok: true; timeoutSeconds: number }
  | { ok: false; failureKind: CheckFailureKind; reason: string } {
  const { step, capturedCtx, verifiedRawCwd, revalidation } = options;
  const postLiveness = _checkPassLiveness(step.runner);
  if (!postLiveness.ok) {
    return {
      ok: false,
      failureKind: postLiveness.failureKind,
      reason: postLiveness.reason,
    };
  }
  if (
    step.runner.options.ctx !== capturedCtx ||
    _readContextCwd(step.runner.options.ctx) !== verifiedRawCwd
  ) {
    return {
      ok: false,
      failureKind: "denied",
      reason:
        "Refused declared checks after switching away from the launch working directory.",
    };
  }
  if (!revalidation.ok) {
    return { ok: false, failureKind: "denied", reason: revalidation.reason };
  }
  const timeoutSeconds = makeTimeoutSecondsFromBudget({
    remainingMs: postLiveness.remainingMs,
  });
  return timeoutSeconds === undefined
    ? {
        ok: false,
        failureKind: "timeout",
        reason: "Run wall-time budget exhausted before check execution.",
      }
    : { ok: true, timeoutSeconds };
}

/** Verifies canonical cwd before target revalidation, then checks sync. */
async function _revalidateAndComputeTimeout(
  options: Readonly<{
    step: CheckStepContext;
    beforeDigest: string;
    revalidate: () => Promise<RevalidationResult>;
  }>,
): Promise<number | undefined> {
  const { step, beforeDigest, revalidate } = options;
  const preRevalidate = await _checkLiveAndCwd(step.runner);
  if (!preRevalidate.ok) {
    await _recordIncompleteCheck({
      step,
      beforeDigest,
      afterDigest: "unknown",
      failureKind: preRevalidate.failureKind,
      passFailureKind: preRevalidate.failureKind,
      reason: preRevalidate.reason,
    });
    return undefined;
  }
  const capturedCtx = step.runner.options.ctx;
  const verifiedRawCwd = _readContextCwd(capturedCtx);
  const revalidation = await _invokeRevalidationSafely(revalidate);
  const checked = _validatePostRevalidateSync({
    step,
    capturedCtx,
    verifiedRawCwd,
    revalidation,
  });
  if (!checked.ok) {
    await _recordIncompleteCheck({
      step,
      beforeDigest,
      afterDigest: "unknown",
      failureKind: checked.failureKind,
      passFailureKind: checked.failureKind,
      reason: checked.reason,
    });
    return undefined;
  }
  return checked.timeoutSeconds;
}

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
async function _handleThrownExecution(
  options: Readonly<HandleThrownOptions>,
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
  await _recordIncompleteCheck({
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
    durationMs: _computeDurationMs({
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
  const postSpillLiveness = _checkPassLiveness(runner);
  if (!postSpillLiveness.ok) {
    await _recordLivenessInterruption({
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
  const appended = await _appendCheckResult({ runner, state, result });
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
  const afterDigest = await _tryScanTreeDigest(step.runner);
  const postScanLiveness = _checkPassLiveness(step.runner);
  if (!postScanLiveness.ok) {
    await _recordLivenessInterruption({
      step,
      liveness: postScanLiveness,
      beforeDigest,
      afterDigest: afterDigest ?? "unknown",
    });
    return undefined;
  }
  if (afterDigest === undefined) {
    await _recordIncompleteCheck({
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
async function _handleResolvedExecution(
  options: Readonly<HandleResolvedOptions>,
): Promise<void> {
  const { step, beforeDigest, result, updateState } = options;
  const postExecuteLiveness = _checkPassLiveness(step.runner);
  if (!postExecuteLiveness.ok) {
    await _recordLivenessInterruption({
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
    await _recordIncompleteCheck({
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
    await _handleThrownExecution({
      step,
      beforeDigest,
      error: executed.error,
      updateState,
    });
    return;
  }
  await _handleResolvedExecution({
    step,
    beforeDigest,
    result: executed.result,
    updateState,
  });
}

/** Runs one declared check serially through authorization, scans, and bash. */
async function _runOneCheck(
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
  const preCheck = await _checkLiveAndCwd(runner);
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
  const revalidate = await _admitCheckOrRecordFailure(step);
  if (revalidate === undefined) {
    return;
  }
  const beforeDigest = await _scanBeforeCheck(step);
  if (beforeDigest === undefined) {
    return;
  }
  const timeoutSeconds = await _revalidateAndComputeTimeout({
    step,
    beforeDigest,
    revalidate,
  });
  if (timeoutSeconds === undefined) {
    return;
  }
  await _executeAndFinalizeCheck({ step, beforeDigest, timeoutSeconds });
}

/** Builds an incomplete `Pass` payload with consistent phase and attempt. */
function _buildIncompletePass(
  options: Readonly<IncompletePassBuildOptions>,
): Pass {
  return {
    complete: false,
    phase: options.runner.options.phase,
    attempt: options.runner.options.attempt,
    reason: options.reason,
    failureKind: options.failureKind,
    results: options.state.results,
  };
}

/** Finalizes pass completion after re-verifying spills and liveness. */
async function _finalizePassOutcome(
  options: Readonly<{ runner: PassRunnerContext; state: PassLoopState }>,
): Promise<Pass> {
  const { runner, state } = options;
  if (state.failure !== undefined) {
    return _buildIncompletePass({ runner, state, ...state.failure });
  }
  const spillsIntact = await verifyRetainedSpillPaths({
    run: runner.options.run,
    results: state.results,
  });
  if (!spillsIntact) {
    return _buildIncompletePass({
      runner,
      state,
      reason: "Retained check output spill is missing or invalid.",
      failureKind: "spill-lost",
    });
  }
  const finalAdmission = await _checkLiveAndCwd(runner);
  if (!finalAdmission.ok) {
    return _buildIncompletePass({ runner, state, ...finalAdmission });
  }
  const expectedCount = runner.options.run.selection.checks.length;
  if (
    state.passDigest === undefined ||
    state.results.length !== expectedCount
  ) {
    return _buildIncompletePass({
      runner,
      state,
      reason: "Check pass completed without verifying all declared checks.",
      failureKind: "execution-error",
    });
  }
  return {
    complete: true,
    phase: runner.options.phase,
    attempt: runner.options.attempt,
    digest: state.passDigest,
    results: state.results,
  };
}

/**
 * Executes all caller-declared checks serially in declaration order through
 * M4 safety authorization, target revalidation, budget-clamped timeouts, and
 * pi's `createBashTool(cwd).execute`, recording every result in the ledger.
 *
 * Returns a complete pass only when every check yields an ordinary exit on
 * one identical workspace tree digest with intact spill and ledger evidence.
 */
export async function runChecks(options: Readonly<PassOptions>): Promise<Pass> {
  const inputError = _validatePassInputs(options);
  if (inputError !== undefined) {
    return {
      complete: false,
      phase: options.phase,
      attempt: options.attempt,
      reason: inputError,
      failureKind: "execution-error",
      results: [],
    };
  }
  const runner = _createPassRunnerContext(options);
  const state: PassLoopState = {
    passDigest: undefined,
    results: [],
    failure: undefined,
  };
  await options.run.selection.checks.reduce<Promise<void>>(
    (previous, check) => {
      return previous.then(() => {
        return _runOneCheck({ runner, state, check });
      });
    },
    Promise.resolve(),
  );
  return _finalizePassOutcome({ runner, state });
}
