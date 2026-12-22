import { sanitizeReasonText } from "../../evidence/completion/completionHelpers.ts";
import type { End } from "../../evidence/recordsHelpers/recordsHelpers.ts";
import type { GuardController } from "../guardContextHelpers.ts";
import type {
  DeclaredSelection,
  SettleTarget,
  TargetFinalizationPlan,
} from "./evidenceSettleHelpers.types.ts";

type BuildTerminalEndOptions = {
  controller: GuardController;
  verdict: "verified" | "failed";
  rawReason: string;
  fallback: string;
  finalAttempt: number;
  repairs: number;
  finalDigest: string;
};

/** Options for building a terminal `End` and verdict plan for a live target. */
export type BuildTargetPlanOptions = {
  controller: GuardController;
  selection: DeclaredSelection;
  target: SettleTarget;
  finalDigest: string;
  repairs: number;
};

/** Builds a sanitized terminal `End` record for verified or failed runs. */
function _buildTerminalEnd(options: Readonly<BuildTerminalEndOptions>): End {
  return {
    verdict: options.verdict,
    reason: sanitizeReasonText({
      rawReason: options.rawReason,
      fallback: options.fallback,
    }),
    finalAttempt: options.finalAttempt,
    repairs: options.repairs,
    finalDigest: options.finalDigest,
    endedAt: options.controller.wallClock().toISOString(),
  };
}

/** Builds terminal `End` and verdict plan for a verified candidate. */
function _buildVerifiedFinalizationPlan(
  options: Readonly<
    Omit<BuildTargetPlanOptions, "target"> & {
      target: Extract<SettleTarget, { kind: "verified" }>;
    }
  >,
): TargetFinalizationPlan {
  const { controller, selection, target, finalDigest, repairs } = options;
  return {
    end: _buildTerminalEnd({
      controller,
      verdict: "verified",
      rawReason: `All ${selection.checks.length} declared checks passed on the current workspace.`,
      fallback: "All declared checks passed.",
      finalAttempt: target.candidate.attempt,
      repairs,
      finalDigest,
    }),
    successVerdict: {
      kind: "verified",
      checkCount: selection.checks.length,
      attempts: target.candidate.attempt,
      repairs,
      finalDigest,
      ledgerPath: target.ledger.path,
    },
    failureReason: "Failed to persist or validate final check evidence.",
    failureResults: [...target.candidate.results],
  };
}

/** Builds terminal `End` and verdict plan for an exhausted-red target. */
function _buildFailedFinalizationPlan(
  options: Readonly<
    Omit<BuildTargetPlanOptions, "target"> & {
      target: Extract<SettleTarget, { kind: "failed" }>;
    }
  >,
): TargetFinalizationPlan {
  const { controller, target, finalDigest, repairs } = options;
  return {
    end: _buildTerminalEnd({
      controller,
      verdict: "failed",
      rawReason: target.failure.reason,
      fallback: "Declared checks failed after permitted repair attempts.",
      finalAttempt: target.failure.attempt,
      repairs,
      finalDigest,
    }),
    successVerdict: {
      kind: "failed",
      reason: target.failure.reason,
      attempts: target.failure.attempt,
      repairs,
      finalDigest,
      failures: [...target.failure.failures],
      ledgerPath: target.ledger.path,
    },
    failureReason:
      "Failed to persist or validate final check failure evidence.",
    failureResults: [...target.failure.failures],
  };
}

/**
 * Builds terminal `End` and verdict plan for a verified or failed run.
 *
 * Called by `persistTargetEndAndAccept` before writing the terminal `End` row.
 */
export function makeTargetFinalizationPlanFromTarget(
  options: Readonly<BuildTargetPlanOptions>,
): TargetFinalizationPlan {
  if (options.target.kind === "verified") {
    return _buildVerifiedFinalizationPlan({
      ...options,
      target: options.target,
    });
  }
  return _buildFailedFinalizationPlan({
    ...options,
    target: options.target,
  });
}
