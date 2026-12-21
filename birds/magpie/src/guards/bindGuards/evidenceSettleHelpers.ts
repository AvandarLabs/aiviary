import type { AgentSettledEvent } from "@earendil-works/pi-coding-agent";
import {
  sanitizeReasonText,
  type CompletionCandidate,
  type CompletionFailure,
} from "../evidence/completion.ts";
import type { Selection } from "../evidence/declarations.ts";
import type { EvidenceRun, Ledger } from "../evidence/ledger.ts";
import {
  isKnownTreeDigest,
  type CheckResult,
  type End,
} from "../evidence/records.ts";
import type {
  LoadedChecksBinding,
  Run,
  RunSnapshot,
  Verdict,
} from "./bindGuards.types.ts";
import {
  isRunLiveForEvidence,
  isRunOwned,
  isRunReportable,
  stopIfWallExpired,
  verifyLiveRunCwd,
} from "./evidenceEligibilityHelpers.ts";
import {
  isContextAborted,
  type GuardController,
} from "./guardContextHelpers.ts";

type DeclaredSelection = Extract<Selection, { kind: "declared" }>;
type ExhaustedFailure = Extract<CompletionFailure, { kind: "failed" }>;

type FinalScanOutcome =
  | { ok: true; digest: string }
  | { ok: false; lostOwnership: true }
  | {
      ok: false;
      lostOwnership: false;
      reason: string;
      observedDigest: string;
    };

type FinalScanFailure = Extract<
  FinalScanOutcome,
  { ok: false; lostOwnership: false }
>;

type SettleDeclaredContext = {
  controller: GuardController;
  run: Run;
  event: AgentSettledEvent;
  binding: LoadedChecksBinding;
  selection: DeclaredSelection;
};

type UnverifiedDetails = {
  reason: string;
  results: CheckResult[];
  observedDigest: string;
};

type FinalVerificationTarget =
  | {
      kind: "verified";
      attempt: number;
      expectedDigest: string;
      candidate: CompletionCandidate;
      evidenceRun: EvidenceRun;
      ledger: Ledger;
    }
  | {
      kind: "failed";
      attempt: number;
      expectedDigest: string;
      failure: ExhaustedFailure;
      evidenceRun: EvidenceRun;
      ledger: Ledger;
    };

/** Options for checking whether M3, M4, or ownership suppresses reports. */
export type CheckReportSuppressedOptions = {
  controller: GuardController;
  run: Run;
  event: AgentSettledEvent;
  snapshot: RunSnapshot;
};

type FinishValidateEndOptions = {
  run: Run;
  ledger: Ledger;
  end: End;
  selection: DeclaredSelection;
};

type PersistenceFailureVerdictOptions = {
  reason: string;
  attempt: number;
  repairs: number;
  results: readonly CheckResult[];
  ledgerPath: string;
};

type BuildTerminalEndOptions = {
  controller: GuardController;
  verdict: "verified" | "failed";
  rawReason: string;
  fallback: string;
  finalAttempt: number;
  repairs: number;
  finalDigest: string;
};

type InvalidateDowngradeOptions = {
  context: SettleDeclaredContext;
  ledger: Ledger;
  end: End;
  reason: string;
  results: readonly CheckResult[];
};

type CheckLiveAfterPersistOptions = {
  context: SettleDeclaredContext;
  ledger: Ledger;
  end: End;
  results: readonly CheckResult[];
};

type PersistTerminalEndOptions = {
  context: SettleDeclaredContext;
  evidenceRun: EvidenceRun;
  ledger: Ledger;
  end: End;
  successVerdict: Verdict;
  failureReason: string;
  failureResults: readonly CheckResult[];
};

/** Returns true when M3 already owns the one-shot terminal truncation error. */
export function isOneShotTerminalLengthStop(
  options: Readonly<{ run: Run; event: AgentSettledEvent }>,
): boolean {
  const mode = options.run.getMode();
  return (
    !options.event.aborted &&
    options.run.evidence.completion.lastAssistantStopReason === "length" &&
    (mode === "print" || mode === "json")
  );
}

/** Returns true when M3, M4, ownership loss, or disposal suppresses reports. */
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

/** Returns verified or exhausted-red target when live settlement qualifies. */
function _getFinalVerificationTarget(
  context: Readonly<SettleDeclaredContext>,
): FinalVerificationTarget | undefined {
  const { controller, run, event } = context;
  const { evidence } = run;
  const { evidenceRun, ledger } = evidence;
  if (
    !isRunLiveForEvidence({
      controller,
      run,
      allowSettling: true,
      eventAborted: event.aborted,
    }) ||
    !evidence.completion.baselineComplete ||
    evidence.startupFailure !== undefined ||
    evidence.baselineFailure !== undefined ||
    evidence.cwdDriftFailure !== undefined ||
    evidenceRun === undefined ||
    ledger === undefined
  ) {
    return undefined;
  }
  const { candidate, terminalFailure } = evidence.completion;
  if (candidate !== undefined) {
    return {
      kind: "verified",
      attempt: candidate.attempt,
      expectedDigest: candidate.digest,
      candidate,
      evidenceRun,
      ledger,
    };
  }
  if (terminalFailure?.kind === "failed") {
    return {
      kind: "failed",
      attempt: terminalFailure.attempt,
      expectedDigest: terminalFailure.digest,
      failure: terminalFailure,
      evidenceRun,
      ledger,
    };
  }
  return undefined;
}

/** Performs one fresh read-only tree scan, returning undefined on error. */
async function _scanSettlementTreeDigest(
  options: Readonly<{
    evidenceRun: EvidenceRun;
    selection: DeclaredSelection;
  }>,
): Promise<string | undefined> {
  try {
    const scanned = await options.evidenceRun.checkpoint.tree.scan(
      options.selection.declarationDigest,
    );
    return isKnownTreeDigest(scanned) ? scanned : undefined;
  } catch {
    return undefined;
  }
}

/** Classifies a completed final tree digest against the expected digest. */
function _classifyFinalScanDigest(
  options: Readonly<{
    freshDigest: string | undefined;
    expectedDigest: string;
  }>,
): FinalScanOutcome {
  if (options.freshDigest === undefined) {
    return {
      ok: false,
      lostOwnership: false,
      reason: "Final workspace tree scan failed at settlement.",
      observedDigest: "unknown",
    };
  }
  return options.freshDigest === options.expectedDigest
    ? { ok: true, digest: options.freshDigest }
    : {
        ok: false,
        lostOwnership: false,
        reason: "Workspace files changed after completion checks ran.",
        observedDigest: options.freshDigest,
      };
}

/** Runs live cwd check and fresh tree scan while timer and ownership live. */
async function _verifyFinalTreeAndCwd(
  options: Readonly<{
    context: SettleDeclaredContext;
    evidenceRun: EvidenceRun;
    expectedDigest: string;
  }>,
): Promise<FinalScanOutcome> {
  const { context, evidenceRun, expectedDigest } = options;
  const { controller, run, binding, selection } = context;
  const cwdCheck = await verifyLiveRunCwd({
    controller,
    run,
    binding,
    expectedWorkspaceCwd: evidenceRun.workspace.cwd,
  });
  if (!isRunOwned({ controller, run })) {
    return { ok: false, lostOwnership: true };
  }
  if (!cwdCheck.ok) {
    return {
      ok: false,
      lostOwnership: false,
      reason: cwdCheck.reason,
      observedDigest: "unknown",
    };
  }
  const freshDigest = await _scanSettlementTreeDigest({
    evidenceRun,
    selection,
  });
  if (!isRunOwned({ controller, run })) {
    return { ok: false, lostOwnership: true };
  }
  const postCwdCheck = await verifyLiveRunCwd({
    controller,
    run,
    binding,
    expectedWorkspaceCwd: evidenceRun.workspace.cwd,
  });
  if (!isRunOwned({ controller, run })) {
    return { ok: false, lostOwnership: true };
  }
  if (!postCwdCheck.ok) {
    return {
      ok: false,
      lostOwnership: false,
      reason: postCwdCheck.reason,
      observedDigest: "unknown",
    };
  }
  return _classifyFinalScanDigest({ freshDigest, expectedDigest });
}

/** Persists one `End` row and validates the returned `Evidence` once. */
async function _finishAndValidateEnd(
  options: Readonly<FinishValidateEndOptions>,
): Promise<boolean> {
  const { run, ledger, end, selection } = options;
  if (run.evidence.ledgerEndAttempted) {
    return false;
  }
  run.evidence.ledgerEndAttempted = true;
  try {
    const evidence = await ledger.finish(end);
    if (end.verdict === "unverified") {
      return true;
    }
    const lastCompletion =
      evidence.completions[evidence.completions.length - 1];
    const matchesSummary =
      evidence.verdict === end.verdict &&
      evidence.finalDigest === end.finalDigest &&
      evidence.end.finalAttempt === end.finalAttempt &&
      evidence.baseline.length === selection.checks.length &&
      lastCompletion !== undefined &&
      lastCompletion.length === selection.checks.length;
    if (!matchesSummary) {
      ledger.invalidatePublication();
      return false;
    }
    const allZero = lastCompletion.every((row) => {
      return row.exitCode === 0;
    });
    const isConsistent = end.verdict === "verified" ? allZero : !allZero;
    if (!isConsistent) {
      ledger.invalidatePublication();
    }
    return isConsistent;
  } catch {
    ledger.invalidatePublication();
    return false;
  }
}

/** Resolves runtime, stop, startup, cwd, or baseline failure details. */
function _resolveEarlyUnverifiedDetails(
  options: Readonly<{
    context: SettleDeclaredContext;
    observedDigest: string;
  }>,
): UnverifiedDetails | undefined {
  const { context, observedDigest } = options;
  const { controller, run } = context;
  const { evidence } = run;
  const liveStopReason = run.getStopReason();
  if (controller.options.session.getFailure() !== undefined) {
    return {
      reason:
        "Magpie runtime blocked the run before declared checks could verify completion.",
      results: [],
      observedDigest,
    };
  }
  if (liveStopReason !== undefined) {
    return {
      reason: `Magpie stopped the run (${liveStopReason}) before declared checks could verify completion.`,
      results: [],
      observedDigest,
    };
  }
  if (evidence.startupFailure !== undefined) {
    return {
      reason: evidence.startupFailure.reason,
      results: [],
      observedDigest,
    };
  }
  if (evidence.cwdDriftFailure !== undefined) {
    return { reason: evidence.cwdDriftFailure, results: [], observedDigest };
  }
  if (evidence.baselineFailure !== undefined) {
    return {
      reason: evidence.baselineFailure.reason,
      results: [...evidence.baselineFailure.results],
      observedDigest,
    };
  }
  return undefined;
}

/** Maps a non-`"stop"` assistant stop reason or skipped boundary to copy. */
function _resolveSkippedBoundaryReason(run: Run): string {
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

/** Resolves abort, scan drift, incomplete pass, or skipped boundary copy. */
function _resolveBoundaryUnverifiedDetails(
  options: Readonly<{
    context: SettleDeclaredContext;
    scanFailure: FinalScanFailure | undefined;
    observedDigest: string;
  }>,
): UnverifiedDetails {
  const { context, scanFailure, observedDigest } = options;
  const { run, event } = context;
  const { completion } = run.evidence;
  if (event.aborted || isContextAborted(run.getContext())) {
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
    reason: _resolveSkippedBoundaryReason(run),
    results: [],
    observedDigest,
  };
}

/** Selects the safest explanation and recorded rows for an unverified end. */
function _resolveUnverifiedDetails(
  options: Readonly<{
    context: SettleDeclaredContext;
    scanFailure: FinalScanFailure | undefined;
  }>,
): UnverifiedDetails {
  const observedDigest = options.scanFailure?.observedDigest ?? "unknown";
  return (
    _resolveEarlyUnverifiedDetails({
      context: options.context,
      observedDigest,
    }) ??
    _resolveBoundaryUnverifiedDetails({
      context: options.context,
      scanFailure: options.scanFailure,
      observedDigest,
    })
  );
}

/** Builds an `unverified` verdict when End persistence or gating fails. */
function _buildPersistenceFailureVerdict(
  options: Readonly<PersistenceFailureVerdictOptions>,
): Verdict {
  return {
    kind: "unverified",
    reason: options.reason,
    isInvalidDeclaration: false,
    attempts: options.attempt,
    repairs: options.repairs,
    results: [...options.results],
    ledgerPath: options.ledgerPath,
  };
}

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

/** Invalidates publication, freezes run, and returns suppressed/unverified. */
function _invalidateAndDowngrade(
  options: Readonly<InvalidateDowngradeOptions>,
): Verdict {
  const { context, ledger, end, reason, results } = options;
  const { controller, run, event } = context;
  ledger.invalidatePublication();
  stopIfWallExpired({ controller, run, eventAborted: event.aborted });
  const snapshot = run.freeze();
  if (isCheckReportSuppressed({ controller, run, event, snapshot })) {
    return { kind: "suppressed" };
  }
  return _buildPersistenceFailureVerdict({
    reason,
    attempt: end.finalAttempt,
    repairs: end.repairs,
    results,
    ledgerPath: ledger.path,
  });
}

/** Checks live ownership and eligibility after one post-commit `await`. */
function _checkLiveAfterPersist(
  options: Readonly<CheckLiveAfterPersistOptions>,
): Verdict | undefined {
  const { context, ledger, end, results } = options;
  const { controller, run, event } = context;
  if (!isRunOwned({ controller, run })) {
    ledger.invalidatePublication();
    return { kind: "suppressed" };
  }
  stopIfWallExpired({ controller, run, eventAborted: event.aborted });
  if (
    isRunLiveForEvidence({
      controller,
      run,
      allowSettling: true,
      eventAborted: event.aborted,
    })
  ) {
    return undefined;
  }
  return _invalidateAndDowngrade({
    context,
    ledger,
    end,
    reason: "Run became ineligible during final check evidence publication.",
    results,
  });
}

/** Runs post-persistence tree/cwd recheck and gates final publication. */
async function _verifyPostPersistFreshness(
  options: Readonly<PersistTerminalEndOptions>,
): Promise<Verdict> {
  const { context, evidenceRun, ledger, end, successVerdict, failureResults } =
    options;
  const { controller, run, event } = context;
  const postScan = await run.trackInFlight(
    _verifyFinalTreeAndCwd({
      context,
      evidenceRun,
      expectedDigest: end.finalDigest,
    }),
  );
  const liveFailure = _checkLiveAfterPersist({
    context,
    ledger,
    end,
    results: failureResults,
  });
  if (liveFailure !== undefined) {
    return liveFailure;
  }
  if (!postScan.ok) {
    return _invalidateAndDowngrade({
      context,
      ledger,
      end,
      reason: postScan.lostOwnership
        ? "Run lost ownership during final evidence publication."
        : postScan.reason,
      results: failureResults,
    });
  }
  const snapshot = run.freeze();
  if (isCheckReportSuppressed({ controller, run, event, snapshot })) {
    ledger.invalidatePublication();
    return { kind: "suppressed" };
  }
  return successVerdict;
}

/** Persists one verified or failed End with live post-I/O and tree gating. */
async function _persistTerminalEndOrDowngrade(
  options: Readonly<PersistTerminalEndOptions>,
): Promise<Verdict> {
  const { context, ledger, end, failureReason, failureResults } = options;
  const { run, selection } = context;
  const persisted = await run.trackInFlight(
    _finishAndValidateEnd({ run, ledger, selection, end }),
  );
  const liveFailure = _checkLiveAfterPersist({
    context,
    ledger,
    end,
    results: failureResults,
  });
  if (liveFailure !== undefined) {
    return liveFailure;
  }
  if (!persisted) {
    return _invalidateAndDowngrade({
      context,
      ledger,
      end,
      reason: failureReason,
      results: failureResults,
    });
  }
  return _verifyPostPersistFreshness(options);
}

/** Builds End and persistence options for a verified target. */
function _buildVerifiedPersistOptions(
  options: Readonly<{
    context: SettleDeclaredContext;
    target: Extract<FinalVerificationTarget, { kind: "verified" }>;
    finalDigest: string;
    repairs: number;
  }>,
): PersistTerminalEndOptions {
  const { context, target, finalDigest, repairs } = options;
  const { controller, selection } = context;
  return {
    context,
    evidenceRun: target.evidenceRun,
    ledger: target.ledger,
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
    failureResults: target.candidate.results,
  };
}

/** Builds End and persistence options for an exhausted-red target. */
function _buildFailedPersistOptions(
  options: Readonly<{
    context: SettleDeclaredContext;
    target: Extract<FinalVerificationTarget, { kind: "failed" }>;
    finalDigest: string;
    repairs: number;
  }>,
): PersistTerminalEndOptions {
  const { context, target, finalDigest, repairs } = options;
  return {
    context,
    evidenceRun: target.evidenceRun,
    ledger: target.ledger,
    end: _buildTerminalEnd({
      controller: context.controller,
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
    failureResults: target.failure.failures,
  };
}

/** Finalizes a verified or exhausted-red target after pre-commit scan. */
function _commitTargetVerdict(
  options: Readonly<{
    context: SettleDeclaredContext;
    target: FinalVerificationTarget;
    finalDigest: string;
  }>,
): Promise<Verdict> {
  const { context, target, finalDigest } = options;
  const repairs = context.run.evidence.completion.repairs;
  return _persistTerminalEndOrDowngrade(
    target.kind === "verified"
      ? _buildVerifiedPersistOptions({ context, target, finalDigest, repairs })
      : _buildFailedPersistOptions({ context, target, finalDigest, repairs }),
  );
}

/** Appends one terminal `unverified` End when the ledger is still writable. */
async function _persistUnverifiedEndIfWritable(
  options: Readonly<{
    context: SettleDeclaredContext;
    details: UnverifiedDetails;
  }>,
): Promise<void> {
  const { controller, run, selection } = options.context;
  const ledger = run.evidence.ledger;
  if (
    ledger === undefined ||
    run.evidence.ledgerEndAttempted ||
    !isRunOwned({ controller, run })
  ) {
    return;
  }
  const finalAttempt = run.evidence.lastRecordedCompletionAttempt;
  const repairs = Math.min(run.evidence.completion.repairs, finalAttempt);
  await run.trackInFlight(
    _finishAndValidateEnd({
      run,
      ledger,
      selection,
      end: {
        verdict: "unverified",
        reason: sanitizeReasonText({
          rawReason: options.details.reason,
          fallback: "Declared checks did not verify completion.",
        }),
        finalAttempt,
        repairs,
        finalDigest: isKnownTreeDigest(options.details.observedDigest)
          ? options.details.observedDigest
          : "unknown",
        endedAt: controller.wallClock().toISOString(),
      },
    }),
  );
}

/** Persists an unverified End while live, freezes M4, and builds verdict. */
async function _finalizeUnverifiedVerdict(
  options: Readonly<{
    context: SettleDeclaredContext;
    scanFailure: FinalScanFailure | undefined;
  }>,
): Promise<Verdict> {
  const { context, scanFailure } = options;
  const { controller, run, event } = context;
  const details = _resolveUnverifiedDetails({ context, scanFailure });
  await _persistUnverifiedEndIfWritable({ context, details });
  if (!isRunOwned({ controller, run })) {
    run.evidence.ledger?.invalidatePublication();
    return { kind: "suppressed" };
  }
  stopIfWallExpired({ controller, run, eventAborted: event.aborted });
  const snapshot = run.freeze();
  if (isCheckReportSuppressed({ controller, run, event, snapshot })) {
    return { kind: "suppressed" };
  }
  return {
    kind: "unverified",
    reason: details.reason,
    isInvalidDeclaration: false,
    attempts: run.evidence.completion.attempts,
    repairs: run.evidence.completion.repairs,
    results: details.results,
    ledgerPath: run.evidence.ledger?.path,
  };
}

/** Returns any pre-settlement verification failure matching `target`. */
function _findPreSettleScanFailure(
  options: Readonly<{ run: Run; target: FinalVerificationTarget }>,
): FinalScanFailure | undefined {
  const preCheck = options.run.evidence.preSettleCheck;
  if (
    preCheck === undefined ||
    preCheck.ok ||
    preCheck.kind !== options.target.kind ||
    preCheck.attempt !== options.target.attempt
  ) {
    return undefined;
  }
  return {
    ok: false,
    lostOwnership: false,
    reason: preCheck.reason,
    observedDigest: preCheck.observedDigest,
  };
}

/** Runs pre-commit scan for `target` and commits or falls back unverified. */
async function _verifyAndCommitTarget(
  options: Readonly<{
    context: SettleDeclaredContext;
    target: FinalVerificationTarget;
  }>,
): Promise<Verdict> {
  const { context, target } = options;
  const { controller, run, event } = context;
  const preCommitScan = await run.trackInFlight(
    _verifyFinalTreeAndCwd({
      context,
      evidenceRun: target.evidenceRun,
      expectedDigest: target.expectedDigest,
    }),
  );
  if (
    !isRunOwned({ controller, run }) ||
    (!preCommitScan.ok && preCommitScan.lostOwnership)
  ) {
    return { kind: "suppressed" };
  }
  stopIfWallExpired({ controller, run, eventAborted: event.aborted });
  if (
    !isRunLiveForEvidence({
      controller,
      run,
      allowSettling: true,
      eventAborted: event.aborted,
    })
  ) {
    return _finalizeUnverifiedVerdict({ context, scanFailure: undefined });
  }
  if (!preCommitScan.ok) {
    return _finalizeUnverifiedVerdict({ context, scanFailure: preCommitScan });
  }
  return _commitTargetVerdict({
    context,
    target,
    finalDigest: preCommitScan.digest,
  });
}

/**
 * Evaluates a declared-check run at settlement while keeping ownership and the
 * wall-time timer live through pre-commit scan, single-pass `ledger.finish`,
 * and post-persistence freshness gating before freezing M4 and publishing.
 */
export async function settleDeclaredChecksRun(
  context: Readonly<SettleDeclaredContext>,
): Promise<Verdict> {
  const { controller, run, event } = context;
  if (!isRunOwned({ controller, run })) {
    return { kind: "suppressed" };
  }
  stopIfWallExpired({ controller, run, eventAborted: event.aborted });
  const target = _getFinalVerificationTarget(context);
  if (target === undefined) {
    return _finalizeUnverifiedVerdict({ context, scanFailure: undefined });
  }
  const preSettleFailure = _findPreSettleScanFailure({ run, target });
  if (preSettleFailure !== undefined) {
    return _finalizeUnverifiedVerdict({
      context,
      scanFailure: preSettleFailure,
    });
  }
  return _verifyAndCommitTarget({ context, target });
}
