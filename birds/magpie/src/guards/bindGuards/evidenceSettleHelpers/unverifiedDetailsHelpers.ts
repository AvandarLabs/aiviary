import type { AgentSettledEvent } from "@earendil-works/pi-coding-agent";
import type { CheckResult } from "../../evidence/recordsHelpers/recordsHelpers.ts";
import type { Run } from "../bindGuards.types.ts";
import { isRunReportable } from "../evidenceEligibilityHelpers.ts";
import { isContextAborted } from "../guardContextHelpers.ts";
import type {
  CheckReportSuppressedOptions,
  FinalScanFailure,
  SettleDeclaredContext,
  UnverifiedDetails,
} from "./evidenceSettleHelpers.types.ts";

/**
 * Returns true when `event`, context, or run evidence signal is aborted.
 *
 * Shared across settlement suppression, acceptance, and unverified reporting.
 */
export function isRunAbortedAtSettle(
  options: Readonly<{ run: Run; event: AgentSettledEvent }>,
): boolean {
  return (
    options.event.aborted ||
    options.run.getEvidenceSignal().aborted ||
    isContextAborted(options.run.getContext())
  );
}

/**
 * Returns true when the runtime already owns a one-shot length truncation.
 *
 * Called by `isCheckReportSuppressed` so evidence reports do not compete with
 * terminal one-shot truncation errors.
 */
export function isOneShotTerminalLengthStop(
  options: Readonly<{ run: Run; event: AgentSettledEvent }>,
): boolean {
  const mode = options.run.getMode();
  return (
    !isRunAbortedAtSettle(options) &&
    options.run.evidence.completion.lastAssistantStopReason === "length" &&
    (mode === "print" || mode === "json")
  );
}

/**
 * Returns true when runtime failure, guard stop, ownership loss, or disposal
 * suppresses check verdict reporting.
 *
 * Shared by settlement and evidence hook verdict builders.
 */
export function isCheckReportSuppressed(
  options: Readonly<CheckReportSuppressedOptions>,
): boolean {
  const { controller, run, event, snapshot } = options;
  return (
    !isRunReportable({ controller, run }) ||
    snapshot.stopReason !== undefined ||
    isOneShotTerminalLengthStop({ run, event })
  );
}

/** Extracts prior completion results to preserve alongside scan drift. */
function _getPriorScanFailureResults(run: Run): CheckResult[] {
  const { candidate, terminalFailure } = run.evidence.completion;
  if (candidate !== undefined) {
    return [...candidate.results];
  }
  if (terminalFailure?.kind === "failed") {
    return [...terminalFailure.failures];
  }
  if (terminalFailure?.kind === "incomplete") {
    return [...terminalFailure.results];
  }
  return [];
}

/** Builds unverified details for runtime failure or guard stop reasons. */
function _buildRuntimeOrStopUnverifiedDetails(
  options: Readonly<{
    context: SettleDeclaredContext;
    observedDigest: string;
  }>,
): UnverifiedDetails | undefined {
  const { controller, run } = options.context;
  if (controller.options.session.getFailure() !== undefined) {
    return {
      reason:
        "Magpie runtime blocked the run before declared checks could verify completion.",
      results: [],
      observedDigest: options.observedDigest,
    };
  }
  const liveStopReason = run.getStopReason();
  if (liveStopReason !== undefined) {
    return {
      reason: `Magpie stopped the run (${liveStopReason}) before declared checks could verify completion.`,
      results: [],
      observedDigest: options.observedDigest,
    };
  }
  return undefined;
}

/** Builds unverified details for startup, cwd drift, or baseline failures. */
function _buildEarlyUnverifiedDetails(
  options: Readonly<{
    context: SettleDeclaredContext;
    observedDigest: string;
  }>,
): UnverifiedDetails | undefined {
  const runtimeOrStop = _buildRuntimeOrStopUnverifiedDetails(options);
  if (runtimeOrStop !== undefined) {
    return runtimeOrStop;
  }
  const { run } = options.context;
  const { evidence } = run;
  if (evidence.startupFailure !== undefined) {
    return {
      reason: evidence.startupFailure.reason,
      results: [],
      observedDigest: options.observedDigest,
    };
  }
  if (evidence.cwdDriftFailure !== undefined) {
    return {
      reason: evidence.cwdDriftFailure,
      results: _getPriorScanFailureResults(run),
      observedDigest: options.observedDigest,
    };
  }
  if (evidence.baselineFailure !== undefined) {
    return {
      reason: evidence.baselineFailure.reason,
      results: [...evidence.baselineFailure.results],
      observedDigest: options.observedDigest,
    };
  }
  return undefined;
}

/** Maps a non-`"stop"` assistant stop reason or skipped boundary to copy. */
function _buildSkippedBoundaryReason(run: Run): string {
  const { completion } = run.evidence;
  if (completion.lastAssistantStopReason === "length") {
    return "Model stopped at the output token limit before declared checks could verify completion.";
  }
  if (
    completion.lastAssistantStopReason === "error" ||
    completion.lastAssistantStopReason === "aborted"
  ) {
    return `Assistant response ended with ${completion.lastAssistantStopReason} before declared checks could verify completion.`;
  }
  return completion.baselineComplete
    ? "Completion check boundary was skipped; declared checks did not verify the final workspace."
    : "Baseline checks did not complete before settlement.";
}

/** Builds abort, scan drift, incomplete pass, or skipped boundary copy. */
function _buildBoundaryUnverifiedDetails(
  options: Readonly<{
    context: SettleDeclaredContext;
    scanFailure: FinalScanFailure | undefined;
    observedDigest: string;
  }>,
): UnverifiedDetails {
  const { context, scanFailure, observedDigest } = options;
  const { run, event } = context;
  const { completion } = run.evidence;
  if (isRunAbortedAtSettle({ run, event })) {
    return {
      reason: "Run was aborted before declared checks could verify completion.",
      results: [],
      observedDigest: "unknown",
    };
  }
  if (scanFailure !== undefined) {
    return {
      reason: scanFailure.reason,
      results: _getPriorScanFailureResults(run),
      observedDigest,
    };
  }
  if (completion.terminalFailure?.kind === "incomplete") {
    return {
      reason: completion.terminalFailure.reason,
      results: [...completion.terminalFailure.results],
      observedDigest,
    };
  }
  return {
    reason: _buildSkippedBoundaryReason(run),
    results: [],
    observedDigest,
  };
}

/**
 * Selects the safest explanation and recorded rows for an unverified end.
 *
 * Called by `evidenceSettleHelpers` when finalizing an unverified run.
 */
export function makeUnverifiedDetailsFromContext(
  options: Readonly<{
    context: SettleDeclaredContext;
    scanFailure: FinalScanFailure | undefined;
  }>,
): UnverifiedDetails {
  const observedDigest = options.scanFailure?.observedDigest ?? "unknown";
  return (
    _buildEarlyUnverifiedDetails({
      context: options.context,
      observedDigest,
    }) ??
    _buildBoundaryUnverifiedDetails({
      context: options.context,
      scanFailure: options.scanFailure,
      observedDigest,
    })
  );
}
