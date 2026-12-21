import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LoadedChecksBinding, Run } from "./bindGuards.types.ts";
import { readContextCwd } from "./createRun/runTimerHelpers.ts";
import {
  isContextAborted,
  isSessionActiveAndUnblocked,
  type GuardController,
} from "./guardContextHelpers.ts";

/** Standard refusal copy when live cwd diverges from pinned launch cwd. */
export const ALIEN_CWD_REASON =
  "Refused declared checks after switching away from the launch working directory.";

/** Result of resolving and comparing the live context cwd to launch cwd. */
export type CwdCheckOutcome =
  | { ok: true; canonicalCwd: string }
  | { ok: false; reason: string };

/** Result of evaluating ownership, liveness, deadline, and live cwd. */
export type RunGateOutcome =
  | { ok: true; canonicalCwd: string }
  | { ok: false; kind: "not-live" }
  | { ok: false; kind: "cwd-drift"; reason: string };

/** Options for stopping `run` on wall-time expiry when still live. */
export type StopIfWallExpiredOptions = {
  controller: GuardController;
  run: Run;
  eventAborted?: boolean;
  ctx?: ExtensionContext;
};

/** Options for checking whether `run` remains live for evidence work. */
export type LiveEvidenceCheckOptions = {
  controller: GuardController;
  run: Run;
  allowSettling?: boolean;
  eventAborted?: boolean;
  ctx?: ExtensionContext;
  stopOnWallExpiry?: boolean;
};

/** Options for verifying canonical live `ctx.cwd` against launch cwd. */
export type VerifyLiveCwdOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  expectedWorkspaceCwd?: string;
  ctx?: ExtensionContext;
};

/** Options for running the combined live-run and canonical-cwd gate. */
export type LiveRunGateOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  allowSettling?: boolean;
  eventAborted?: boolean;
  expectedWorkspaceCwd?: string;
  ctx?: ExtensionContext;
  stopOnWallExpiry?: boolean;
};

/** Returns true when `controller` still owns `run` (active or settling). */
export function isRunOwned(
  options: Readonly<{ controller: GuardController; run: Run }>,
): boolean {
  const { controller, run } = options;
  return (
    !controller.isDisposed &&
    controller.options.session.isCurrent() &&
    controller.activeRun === run &&
    !run.isDisposed()
  );
}

/** Returns true when `controller` owns `run` before settlement begins. */
export function isRunOwnedActive(
  options: Readonly<{ controller: GuardController; run: Run }>,
): boolean {
  return (
    isRunOwned(options) && !options.run.isSettled() && !options.run.isSettling()
  );
}

/** Returns true when `run` is still owned and M3 allows reporting. */
export function isRunReportable(
  options: Readonly<{ controller: GuardController; run: Run }>,
): boolean {
  return (
    isRunOwned(options) &&
    !options.controller.options.session.isBlocked() &&
    options.controller.options.session.getFailure() === undefined
  );
}

/** Applies a wall-time stop if budget expired on a live non-aborted run. */
export function stopIfWallExpired(
  options: Readonly<StopIfWallExpiredOptions>,
): boolean {
  const { controller, run, eventAborted = false, ctx } = options;
  if (
    !isRunOwned({ controller, run }) ||
    run.remainingMs() > 0 ||
    run.getStopReason() !== undefined ||
    eventAborted ||
    isContextAborted(ctx ?? run.getContext()) ||
    !isSessionActiveAndUnblocked(controller)
  ) {
    return false;
  }
  run.stop("wall-time");
  return true;
}

/** Synchronously checks ownership, M3 health, M4 stop, abort, and budget. */
export function isRunLiveForEvidence(
  options: Readonly<LiveEvidenceCheckOptions>,
): boolean {
  const {
    controller,
    run,
    allowSettling = false,
    eventAborted = false,
    ctx,
    stopOnWallExpiry = false,
  } = options;
  const owned = allowSettling
    ? isRunOwned({ controller, run })
    : isRunOwnedActive({ controller, run });
  if (
    !owned ||
    !isSessionActiveAndUnblocked(controller) ||
    run.getStopReason() !== undefined ||
    run.getEvidenceSignal().aborted ||
    eventAborted ||
    isContextAborted(ctx ?? run.getContext())
  ) {
    return false;
  }
  if (run.remainingMs() <= 0) {
    if (stopOnWallExpiry) {
      run.stop("wall-time");
    }
    return false;
  }
  return true;
}

/** Reads the live raw cwd and rejects missing, NUL, or mismatched values. */
function _readConsistentRawCwd(
  options: Readonly<{ run: Run; ctx?: ExtensionContext }>,
): { ok: true; rawCwd: string } | { ok: false; reason: string } {
  const liveRawCwd = readContextCwd(options.run.getContext());
  const rawCwd =
    options.ctx !== undefined ? readContextCwd(options.ctx) : liveRawCwd;
  if (rawCwd.trim() === "" || rawCwd.includes("\0")) {
    return {
      ok: false,
      reason: "Current working directory is unavailable for declared checks.",
    };
  }
  if (options.ctx !== undefined && liveRawCwd !== "" && liveRawCwd !== rawCwd) {
    return { ok: false, reason: ALIEN_CWD_REASON };
  }
  return { ok: true, rawCwd };
}

/** Resolves live context cwd and verifies it remains pinned to launch cwd. */
export async function verifyLiveRunCwd(
  options: Readonly<VerifyLiveCwdOptions>,
): Promise<CwdCheckOutcome> {
  const { controller, run, binding, expectedWorkspaceCwd, ctx } = options;
  if (
    binding.launchCwdError !== undefined ||
    binding.canonicalLaunchCwd === undefined
  ) {
    return {
      ok: false,
      reason:
        binding.launchCwdError ??
        "Launch working directory could not be verified.",
    };
  }
  if (
    expectedWorkspaceCwd !== undefined &&
    expectedWorkspaceCwd !== binding.canonicalLaunchCwd
  ) {
    return { ok: false, reason: ALIEN_CWD_REASON };
  }
  const initialCwd = _readConsistentRawCwd({ run, ctx });
  if (!initialCwd.ok) {
    return initialCwd;
  }
  try {
    const canonicalCwd = await controller.resolveRealCwdFn(initialCwd.rawCwd);
    const postCwd = _readConsistentRawCwd({ run, ctx });
    if (!postCwd.ok || postCwd.rawCwd !== initialCwd.rawCwd) {
      return { ok: false, reason: ALIEN_CWD_REASON };
    }
    return canonicalCwd === binding.canonicalLaunchCwd
      ? { ok: true, canonicalCwd }
      : { ok: false, reason: ALIEN_CWD_REASON };
  } catch {
    return {
      ok: false,
      reason: "Current working directory could not be verified for checks.",
    };
  }
}

/** Verifies run liveness before and after resolving canonical live cwd. */
export async function checkLiveRunGate(
  options: Readonly<LiveRunGateOptions>,
): Promise<RunGateOutcome> {
  if (!isRunLiveForEvidence(options)) {
    return { ok: false, kind: "not-live" };
  }
  const cwdCheck = await verifyLiveRunCwd({
    controller: options.controller,
    run: options.run,
    binding: options.binding,
    expectedWorkspaceCwd: options.expectedWorkspaceCwd,
    ctx: options.ctx,
  });
  if (!isRunLiveForEvidence(options)) {
    return { ok: false, kind: "not-live" };
  }
  if (!cwdCheck.ok) {
    return { ok: false, kind: "cwd-drift", reason: cwdCheck.reason };
  }
  return { ok: true, canonicalCwd: cwdCheck.canonicalCwd };
}
