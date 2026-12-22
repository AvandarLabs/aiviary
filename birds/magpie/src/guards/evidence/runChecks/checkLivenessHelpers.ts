import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type {
  CheckResult,
  CheckSpillStatus,
} from "../recordsHelpers/recordsHelpers.ts";
import type {
  CheckCwdResult,
  CheckStepContext,
  PassAdmissionCheck,
  PassLiveness,
  PassLoopState,
  PassRunnerContext,
  RecordIncompleteOptions,
} from "./runChecks.types.ts";

/** Options for recording a failed liveness check onto the active ledger. */
export type LivenessInterruptionOptions = {
  step: CheckStepContext;
  liveness: Extract<PassLiveness, { ok: false }>;
  beforeDigest: string;
  afterDigest?: string;
  tail?: string;
  truncated?: boolean;
  spill?: CheckSpillStatus;
};

/**
 * Safely reads `ctx.cwd` without throwing on invalidated contexts.
 *
 * Shared by cwd verification and post-revalidation context alignment checks.
 */
export function readContextCwd(ctx: ExtensionContext): string {
  try {
    return typeof ctx.cwd === "string" ? ctx.cwd : "";
  } catch {
    return "";
  }
}

/** Verifies live `ctx.cwd` against the captured run workspace cwd. */
async function _verifyDefaultContextCwd(
  runner: Readonly<PassRunnerContext>,
): Promise<CheckCwdResult> {
  const rawCwd = readContextCwd(runner.options.ctx);
  if (rawCwd.trim() === "" || rawCwd.includes("\0")) {
    return {
      ok: false,
      reason: "Current working directory is unavailable for declared checks.",
    };
  }
  try {
    const canonicalCwd = await realpath(resolve(rawCwd));
    const postRawCwd = readContextCwd(runner.options.ctx);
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

/** Computes a bounded non-negative safe integer duration in milliseconds. */
export function makeDurationMsFromInterval(
  options: Readonly<{ startedAtMs: number; endedAtMs: number }>,
): number {
  const delta = options.endedAtMs - options.startedAtMs;
  if (!Number.isFinite(delta) || delta <= 0) {
    return 0;
  }
  const rounded = Math.round(delta);
  return Number.isSafeInteger(rounded) && rounded > 0 ? rounded : 0;
}

/**
 * Checks session ownership, runtime health, guard stop state, signal
 * cancellation, and remaining wall-time budget.
 *
 * Shared across `runChecks` authorization, scan, and persistence steps.
 */
export function checkPassLiveness(
  runner: Readonly<PassRunnerContext>,
): PassLiveness {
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

/**
 * Checks ownership, liveness, budget, and live canonical cwd together.
 *
 * Called before each check step, after authorization, and at pass end.
 */
export async function checkLiveAndCwd(
  runner: Readonly<PassRunnerContext>,
): Promise<PassAdmissionCheck> {
  const preLiveness = checkPassLiveness(runner);
  if (!preLiveness.ok) {
    return preLiveness;
  }
  const cwdCheck = await _verifyPassCwd(runner);
  const postLiveness = checkPassLiveness(runner);
  if (!postLiveness.ok) {
    return postLiveness;
  }
  if (!cwdCheck.ok) {
    return { ok: false, failureKind: "denied", reason: cwdCheck.reason };
  }
  return postLiveness;
}

/**
 * Appends one check result into the ledger and captures storage failures.
 *
 * Shared by ordinary check persistence and incomplete check recording.
 */
export async function appendCheckResult(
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

/**
 * Builds and appends one failed check row, then marks pass failure.
 *
 * Called whenever a check step is denied, aborted, timed out, or fails scan.
 */
export async function recordIncompleteCheck(
  options: Readonly<RecordIncompleteOptions>,
): Promise<void> {
  const { runner, state, check, startedAtMs } = options.step;
  const result: CheckResult = {
    phase: runner.options.phase,
    attempt: runner.options.attempt,
    id: check.id,
    recordedAt: runner.wallClock().toISOString(),
    durationMs: makeDurationMsFromInterval({
      startedAtMs,
      endedAtMs: runner.now(),
    }),
    beforeDigest: options.beforeDigest,
    afterDigest: options.afterDigest,
    failureKind: options.failureKind,
    tail: options.tail ?? "",
    truncated: options.truncated ?? false,
    spill: options.spill ?? { status: "none" },
  };
  const appended = await appendCheckResult({ runner, state, result });
  if (!appended.ok && runner.options.isCurrent() === true) {
    state.failure = { failureKind: "storage-error", reason: appended.reason };
    return;
  }
  state.failure = {
    failureKind: options.passFailureKind,
    reason: options.reason,
  };
}

/**
 * Records a failed liveness check onto the ledger for the active check.
 *
 * Called by check execution helpers when abort or budget loss interrupts work.
 */
export async function recordLivenessInterruption(
  options: Readonly<LivenessInterruptionOptions>,
): Promise<void> {
  await recordIncompleteCheck({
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
