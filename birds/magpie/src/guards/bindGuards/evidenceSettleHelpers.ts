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
type ReadyProvisionalFinalization = Extract<
  NonNullable<Run["evidence"]["provisionalFinalization"]>,
  { status: "ready" }
>;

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

/** Candidate or exhausted-red target queued for pre-settlement finalization. */
export type PreSettleTarget =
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

/** End row, success verdict, and fallback metadata for one terminal target. */
export type TargetFinalizationPlan = {
  end: End;
  successVerdict: Verdict;
  failureReason: string;
  failureResults: CheckResult[];
};

/** Options for checking whether M3, M4, or ownership suppresses reports. */
export type CheckReportSuppressedOptions = {
  controller: GuardController;
  run: Run;
  event: AgentSettledEvent;
  snapshot: RunSnapshot;
};

/** Options for writing and validating one terminal ledger `End` row. */
export type FinishValidateEndOptions = {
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

type BuildTargetPlanOptions = {
  controller: GuardController;
  selection: DeclaredSelection;
  target: PreSettleTarget;
  finalDigest: string;
  repairs: number;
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

/** Returns a ready provisional finalization when live settlement qualifies. */
function _getReadyProvisionalFinalization(
  context: Readonly<SettleDeclaredContext>,
): ReadyProvisionalFinalization | undefined {
  const { controller, run, event } = context;
  const { evidence } = run;
  const provisional = evidence.provisionalFinalization;
  if (
    provisional?.status !== "ready" ||
    !isRunLiveForEvidence({
      controller,
      run,
      allowSettling: true,
      eventAborted: event.aborted,
    }) ||
    !evidence.completion.baselineComplete ||
    evidence.startupFailure !== undefined ||
    evidence.baselineFailure !== undefined ||
    evidence.cwdDriftFailure !== undefined
  ) {
    return undefined;
  }
  return provisional;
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

/** Persists one provisional `End` row and validates returned `Evidence`. */
export async function finishAndValidateEnd(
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
    return {
      reason: evidence.cwdDriftFailure,
      results: _getPriorScanFailureResults(run),
      observedDigest,
    };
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

/** Builds provisional `End` and verdict plan for a verified candidate. */
function _buildVerifiedFinalizationPlan(
  options: Readonly<
    Omit<BuildTargetPlanOptions, "target"> & {
      target: Extract<PreSettleTarget, { kind: "verified" }>;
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

/** Builds provisional `End` and verdict plan for an exhausted-red target. */
function _buildFailedFinalizationPlan(
  options: Readonly<
    Omit<BuildTargetPlanOptions, "target"> & {
      target: Extract<PreSettleTarget, { kind: "failed" }>;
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

/** Builds provisional `End` and verdict plan for a verified or failed run. */
export function buildTargetFinalizationPlan(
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

/** Verifies private evidence files still match verified identity and size. */
async function _verifyAcceptanceArtifacts(
  options: Readonly<{ run: Run; ledger: Ledger }>,
): Promise<boolean> {
  return options.run.trackInFlight(
    options.ledger.verifyPublishedArtifacts().then(
      () => {
        return true;
      },
      () => {
        return false;
      },
    ),
  );
}

/** Runs synchronous freeze, suppression check, and publication acceptance. */
function _acceptSynchronouslyOrDowngrade(
  options: Readonly<{
    context: SettleDeclaredContext;
    provisional: ReadyProvisionalFinalization;
  }>,
): Verdict {
  const { context, provisional } = options;
  const { controller, run, event } = context;
  const snapshot = run.freeze();
  if (isCheckReportSuppressed({ controller, run, event, snapshot })) {
    provisional.ledger.invalidatePublication();
    return { kind: "suppressed" };
  }
  if (
    provisional.end.verdict === "verified" &&
    !provisional.ledger.acceptPublication()
  ) {
    return _invalidateAndDowngrade({
      context,
      ledger: provisional.ledger,
      end: provisional.end,
      reason: "Failed to accept final check evidence publication.",
      results: provisional.failureResults,
    });
  }
  return provisional.successVerdict;
}

/** Runs live post-End cwd, tree, and artifact checks before acceptance. */
async function _acceptProvisionalPublication(
  options: Readonly<{
    context: SettleDeclaredContext;
    provisional: ReadyProvisionalFinalization;
  }>,
): Promise<Verdict> {
  const { context, provisional } = options;
  const { run } = context;
  const postScan = await run.trackInFlight(
    _verifyFinalTreeAndCwd({
      context,
      evidenceRun: provisional.evidenceRun,
      expectedDigest: provisional.end.finalDigest,
    }),
  );
  const afterScanFailure = _checkLiveAfterPersist({
    context,
    ledger: provisional.ledger,
    end: provisional.end,
    results: provisional.failureResults,
  });
  if (afterScanFailure !== undefined) {
    return afterScanFailure;
  }
  if (!postScan.ok) {
    return _invalidateAndDowngrade({
      context,
      ledger: provisional.ledger,
      end: provisional.end,
      reason: postScan.lostOwnership
        ? "Run lost ownership during final evidence publication."
        : postScan.reason,
      results: provisional.failureResults,
    });
  }
  const artifactsIntact = await _verifyAcceptanceArtifacts({
    run,
    ledger: provisional.ledger,
  });
  const afterArtifactFailure = _checkLiveAfterPersist({
    context,
    ledger: provisional.ledger,
    end: provisional.end,
    results: provisional.failureResults,
  });
  if (afterArtifactFailure !== undefined) {
    return afterArtifactFailure;
  }
  if (!artifactsIntact) {
    return _invalidateAndDowngrade({
      context,
      ledger: provisional.ledger,
      end: provisional.end,
      reason:
        "Published check evidence files disappeared or changed before acceptance.",
      results: provisional.failureResults,
    });
  }
  return _acceptSynchronouslyOrDowngrade({ context, provisional });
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
    finishAndValidateEnd({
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

/** Extracts any pre-settlement verification failure recorded on `run`. */
function _extractPreSettleScanFailure(run: Run): FinalScanFailure | undefined {
  const provisional = run.evidence.provisionalFinalization;
  if (provisional === undefined || provisional.status !== "failed") {
    return undefined;
  }
  return {
    ok: false,
    lostOwnership: false,
    reason: provisional.reason,
    observedDigest: provisional.observedDigest,
  };
}

/**
 * Evaluates a declared-check run at settlement while keeping ownership and the
 * wall-time timer live through post-End cwd, tree, and artifact identity
 * verification before synchronously accepting publication and freezing M4.
 */
export async function settleDeclaredChecksRun(
  context: Readonly<SettleDeclaredContext>,
): Promise<Verdict> {
  const { controller, run, event } = context;
  if (!isRunOwned({ controller, run })) {
    run.evidence.ledger?.invalidatePublication();
    return { kind: "suppressed" };
  }
  stopIfWallExpired({ controller, run, eventAborted: event.aborted });
  const provisional = _getReadyProvisionalFinalization(context);
  if (provisional !== undefined) {
    return _acceptProvisionalPublication({ context, provisional });
  }
  run.evidence.ledger?.invalidatePublication();
  return _finalizeUnverifiedVerdict({
    context,
    scanFailure: _extractPreSettleScanFailure(run),
  });
}
