import type { CheckResult } from "../../evidence/recordsHelpers/recordPrimitivesHelpers.ts";
import type { Run } from "../bindGuards.types.ts";
import { abortContextSafely } from "../createRun/runTimerHelpers.ts";
import {
  isRunOwnedActive,
  isRunAborted,
  stopIfWallExpired,
} from "../evidenceEligibilityHelpers.ts";
import type { GuardController } from "../guardContextHelpers.ts";

/** Options for recording a startup failure and aborting before model work. */
export type AbortStartupFailureOptions = {
  controller: GuardController;
  run: Run;
  reason: string;
  fix?: string;
  isInvalidDeclaration: boolean;
};

/** Options for recording a baseline failure and aborting before model work. */
export type AbortBaselineFailureOptions = {
  controller: GuardController;
  run: Run;
  reason: string;
  results: readonly CheckResult[];
};

/**
 * Records a startup failure on `run` and aborts before model work.
 *
 * Called when launch checks are invalid or cwd drifts before baseline capture.
 */
export function abortRunForStartupFailure(
  options: Readonly<AbortStartupFailureOptions>,
): void {
  const { controller, run, reason, fix, isInvalidDeclaration } = options;
  if (!isRunOwnedActive({ controller, run })) {
    return;
  }
  run.evidence.startupFailure = { reason, fix, isInvalidDeclaration };
  abortContextSafely(run.getContext());
}

/**
 * Records a baseline failure on `run` and aborts before model work.
 *
 * Called when workspace setup, checkpointing, ledger open, or baseline fails.
 */
export function abortRunForBaselineFailure(
  options: Readonly<AbortBaselineFailureOptions>,
): void {
  const { controller, run, reason, results } = options;
  if (!isRunOwnedActive({ controller, run })) {
    return;
  }
  run.evidence.baselineFailure = {
    reason,
    results: [...results],
    wasAlreadyAborted: isRunAborted(run),
  };
  if (stopIfWallExpired({ controller, run })) {
    return;
  }
  abortContextSafely(run.getContext());
}
