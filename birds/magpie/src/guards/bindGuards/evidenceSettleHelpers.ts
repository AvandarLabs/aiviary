import type {
  AgentSettledEvent,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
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
  ALIEN_CWD_REASON,
  hasVerifiedCwdDrifted,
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

type VerifiedCwdSnapshot = {
  verifiedCtx: ExtensionContext;
  verifiedRawCwd: string;
};

type FinalScanOutcome =
  | ({ ok: true; digest: string } & VerifiedCwdSnapshot)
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

type PreEndCheckOutcome =
  | { ok: true; digest: string }
  | { ok: false; kind: "lost-ownership" }
  | { ok: false; kind: "not-live" }
  | { ok: false; kind: "scan-failure"; scanFailure: FinalScanFailure };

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

/** Candidate or exhausted-red target awaiting settlement finalization. */
type SettleTarget =
  | {
      kind: "verified";
      expectedDigest: string;
      candidate: CompletionCandidate;
      evidenceRun: EvidenceRun;
      ledger: Ledger;
    }
  | {
      kind: "failed";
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
  verifiedCwd?: Readonly<VerifiedCwdSnapshot>;
};

type BuildTargetPlanOptions = {
  controller: GuardController;
  selection: DeclaredSelection;
  target: SettleTarget;
  finalDigest: string;
  repairs: number;
};

/** Returns true when `event`, context, or run evidence signal is aborted. */
function _isRunAbortedAtSettle(
  options: Readonly<{ run: Run; event: AgentSettledEvent }>,
): boolean {
  return (
    options.event.aborted ||
    options.run.getEvidenceSignal().aborted ||
    isContextAborted(options.run.getContext())
  );
}

/** Returns true when M3 already owns the one-shot terminal truncation error. */
export function isOneShotTerminalLengthStop(
  options: Readonly<{ run: Run; event: AgentSettledEvent }>,
): boolean {
  const mode = options.run.getMode();
  return (
    !_isRunAbortedAtSettle(options) &&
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

/** Extracts a live verified or exhausted-red settlement target if eligible. */
function _getLiveSettleTarget(
  context: Readonly<SettleDeclaredContext>,
): SettleTarget | undefined {
  const { controller, run, event } = context;
  const { evidence } = run;
  const { evidenceRun, ledger, completion } = evidence;
  if (
    evidenceRun === undefined ||
    ledger === undefined ||
    !isRunLiveForEvidence({
      controller,
      run,
      allowSettling: true,
      eventAborted: event.aborted,
    }) ||
    !completion.baselineComplete ||
    evidence.startupFailure !== undefined ||
    evidence.baselineFailure !== undefined ||
    evidence.cwdDriftFailure !== undefined
  ) {
    return undefined;
  }
  if (completion.candidate !== undefined) {
    return {
      kind: "verified",
      expectedDigest: completion.candidate.digest,
      candidate: completion.candidate,
      evidenceRun,
      ledger,
    };
  }
  if (completion.terminalFailure?.kind === "failed") {
    return {
      kind: "failed",
      expectedDigest: completion.terminalFailure.digest,
      failure: completion.terminalFailure,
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
    verifiedCwd: Readonly<VerifiedCwdSnapshot>;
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
    ? { ok: true, digest: options.freshDigest, ...options.verifiedCwd }
    : {
        ok: false,
        lostOwnership: false,
        reason: "Workspace files changed after completion checks ran.",
        observedDigest: options.freshDigest,
      };
}

/** Scans the workspace tree once and verifies live cwd immediately after. */
async function _scanTreeAndRecheckCwd(
  options: Readonly<{
    context: SettleDeclaredContext;
    evidenceRun: EvidenceRun;
    expectedDigest: string;
  }>,
): Promise<FinalScanOutcome> {
  const { context, evidenceRun, expectedDigest } = options;
  const { controller, run, binding, selection } = context;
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
  return _classifyFinalScanDigest({
    freshDigest,
    expectedDigest,
    verifiedCwd: {
      verifiedCtx: postCwdCheck.verifiedCtx,
      verifiedRawCwd: postCwdCheck.verifiedRawCwd,
    },
  });
}

/** Runs live cwd check, fresh tree scan, and post-scan cwd check. */
async function _verifyFinalTreeAndCwd(
  options: Readonly<{
    context: SettleDeclaredContext;
    evidenceRun: EvidenceRun;
    expectedDigest: string;
  }>,
): Promise<FinalScanOutcome> {
  const { context, evidenceRun, expectedDigest } = options;
  const { controller, run, binding } = context;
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
  return _scanTreeAndRecheckCwd({ context, evidenceRun, expectedDigest });
}

/** Checks ownership and settlement liveness during pre-End verification. */
function _checkPreEndLive(
  context: Readonly<SettleDeclaredContext>,
): Extract<PreEndCheckOutcome, { ok: false }> | undefined {
  const { controller, run, event } = context;
  if (!isRunOwned({ controller, run })) {
    return { ok: false, kind: "lost-ownership" };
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
    return { ok: false, kind: "not-live" };
  }
  return undefined;
}

/** Runs pre-End cwd verification and pending ledger validation. */
async function _verifyPreEndCwdAndPending(
  options: Readonly<{ context: SettleDeclaredContext; target: SettleTarget }>,
): Promise<Extract<PreEndCheckOutcome, { ok: false }> | undefined> {
  const { context, target } = options;
  const { controller, run, binding } = context;
  const preCwd = await run.trackInFlight(
    verifyLiveRunCwd({
      controller,
      run,
      binding,
      expectedWorkspaceCwd: target.evidenceRun.workspace.cwd,
    }),
  );
  const afterPreCwd = _checkPreEndLive(context);
  if (afterPreCwd !== undefined) {
    return afterPreCwd;
  }
  if (!preCwd.ok) {
    return {
      ok: false,
      kind: "scan-failure",
      scanFailure: {
        ok: false,
        lostOwnership: false,
        reason: preCwd.reason,
        observedDigest: "unknown",
      },
    };
  }
  const pendingOk = await run.trackInFlight(
    target.ledger.verifyPending().then(
      () => {
        return true;
      },
      () => {
        return false;
      },
    ),
  );
  const afterPending = _checkPreEndLive(context);
  if (afterPending !== undefined) {
    return afterPending;
  }
  return pendingOk
    ? undefined
    : {
        ok: false,
        kind: "scan-failure",
        scanFailure: {
          ok: false,
          lostOwnership: false,
          reason: "Accumulated check evidence failed integrity validation.",
          observedDigest: "unknown",
        },
      };
}

/** Runs pre-End cwd check, pending ledger validation, and pre-End scan. */
async function _verifyPreEndIntegrityAndScan(
  options: Readonly<{ context: SettleDeclaredContext; target: SettleTarget }>,
): Promise<PreEndCheckOutcome> {
  const { context, target } = options;
  const preCheckFailure = await _verifyPreEndCwdAndPending({ context, target });
  if (preCheckFailure !== undefined) {
    return preCheckFailure;
  }
  const scanOutcome = await context.run.trackInFlight(
    _scanTreeAndRecheckCwd({
      context,
      evidenceRun: target.evidenceRun,
      expectedDigest: target.expectedDigest,
    }),
  );
  if (!scanOutcome.ok && scanOutcome.lostOwnership) {
    return { ok: false, kind: "lost-ownership" };
  }
  const afterScan = _checkPreEndLive(context);
  if (afterScan !== undefined) {
    return afterScan;
  }
  return scanOutcome.ok
    ? { ok: true, digest: scanOutcome.digest }
    : { ok: false, kind: "scan-failure", scanFailure: scanOutcome };
}

/** Persists one terminal `End` row and validates returned `Evidence`. */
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
  if (_isRunAbortedAtSettle({ run, event })) {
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

/** Synchronously checks ownership, liveness, abort, and verified cwd. */
function _checkLiveAfterPersist(
  options: Readonly<CheckLiveAfterPersistOptions>,
): Verdict | undefined {
  const { context, ledger, end, results, verifiedCwd } = options;
  const { controller, run, event } = context;
  if (!isRunOwned({ controller, run })) {
    ledger.invalidatePublication();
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
    const reason = _isRunAbortedAtSettle({ run, event })
      ? "Run was aborted before declared checks could verify completion."
      : "Run became ineligible during final check evidence publication.";
    return _invalidateAndDowngrade({ context, ledger, end, reason, results });
  }
  if (
    verifiedCwd !== undefined &&
    hasVerifiedCwdDrifted({
      run,
      verifiedCtx: verifiedCwd.verifiedCtx,
      verifiedRawCwd: verifiedCwd.verifiedRawCwd,
    })
  ) {
    return _invalidateAndDowngrade({
      context,
      ledger,
      end,
      reason: ALIEN_CWD_REASON,
      results,
    });
  }
  return undefined;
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

/** Builds terminal `End` and verdict plan for a verified or failed run. */
function _buildTargetFinalizationPlan(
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

/** Verifies private evidence files still match verified identity and SHA256. */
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
    ledger: Ledger;
    plan: Readonly<TargetFinalizationPlan>;
  }>,
): Verdict {
  const { context, ledger, plan } = options;
  const { controller, run, event } = context;
  const snapshot = run.freeze();
  if (isCheckReportSuppressed({ controller, run, event, snapshot })) {
    ledger.invalidatePublication();
    return { kind: "suppressed" };
  }
  if (plan.end.verdict === "verified" && !ledger.acceptPublication()) {
    return _invalidateAndDowngrade({
      context,
      ledger,
      end: plan.end,
      reason: "Failed to accept final check evidence publication.",
      results: plan.failureResults,
    });
  }
  return plan.successVerdict;
}

/** Verifies published artifact digests and synchronously accepts or fails. */
async function _verifyArtifactsAndAccept(
  options: Readonly<{
    context: SettleDeclaredContext;
    ledger: Ledger;
    plan: Readonly<TargetFinalizationPlan>;
    verifiedCwd: Readonly<VerifiedCwdSnapshot>;
  }>,
): Promise<Verdict> {
  const { context, ledger, plan, verifiedCwd } = options;
  const artifactsIntact = await _verifyAcceptanceArtifacts({
    run: context.run,
    ledger,
  });
  const afterArtifactFailure = _checkLiveAfterPersist({
    context,
    ledger,
    end: plan.end,
    results: plan.failureResults,
    verifiedCwd,
  });
  if (afterArtifactFailure !== undefined) {
    return afterArtifactFailure;
  }
  if (!artifactsIntact) {
    return _invalidateAndDowngrade({
      context,
      ledger,
      end: plan.end,
      reason:
        "Published check evidence files disappeared or changed before acceptance.",
      results: plan.failureResults,
    });
  }
  return _acceptSynchronouslyOrDowngrade({ context, ledger, plan });
}

/** Runs live post-End cwd, tree, and artifact checks before acceptance. */
async function _verifyPostEndAndAccept(
  options: Readonly<{
    context: SettleDeclaredContext;
    target: SettleTarget;
    plan: Readonly<TargetFinalizationPlan>;
  }>,
): Promise<Verdict> {
  const { context, target, plan } = options;
  const postScan = await context.run.trackInFlight(
    _verifyFinalTreeAndCwd({
      context,
      evidenceRun: target.evidenceRun,
      expectedDigest: plan.end.finalDigest,
    }),
  );
  const afterScanFailure = _checkLiveAfterPersist({
    context,
    ledger: target.ledger,
    end: plan.end,
    results: plan.failureResults,
  });
  if (afterScanFailure !== undefined) {
    return afterScanFailure;
  }
  if (!postScan.ok) {
    return _invalidateAndDowngrade({
      context,
      ledger: target.ledger,
      end: plan.end,
      reason: postScan.lostOwnership
        ? "Run lost ownership during final evidence publication."
        : postScan.reason,
      results: plan.failureResults,
    });
  }
  return _verifyArtifactsAndAccept({
    context,
    ledger: target.ledger,
    plan,
    verifiedCwd: {
      verifiedCtx: postScan.verifiedCtx,
      verifiedRawCwd: postScan.verifiedRawCwd,
    },
  });
}

/** Persists the single terminal `End` and delegates post-End acceptance. */
async function _persistTargetEndAndAccept(
  options: Readonly<{
    context: SettleDeclaredContext;
    target: SettleTarget;
    finalDigest: string;
  }>,
): Promise<Verdict> {
  const { context, target, finalDigest } = options;
  const { controller, run, selection } = context;
  const plan = _buildTargetFinalizationPlan({
    controller,
    selection,
    target,
    finalDigest,
    repairs: run.evidence.completion.repairs,
  });
  const persisted = await run.trackInFlight(
    finishAndValidateEnd({
      run,
      ledger: target.ledger,
      selection,
      end: plan.end,
    }),
  );
  const afterPersistFailure = _checkLiveAfterPersist({
    context,
    ledger: target.ledger,
    end: plan.end,
    results: plan.failureResults,
  });
  if (afterPersistFailure !== undefined) {
    return afterPersistFailure;
  }
  if (!persisted) {
    return _invalidateAndDowngrade({
      context,
      ledger: target.ledger,
      end: plan.end,
      reason: plan.failureReason,
      results: plan.failureResults,
    });
  }
  return _verifyPostEndAndAccept({ context, target, plan });
}

/** Runs pre-End checks, single `ledger.finish`, and post-End acceptance. */
async function _finalizeTargetAtSettlement(
  options: Readonly<{ context: SettleDeclaredContext; target: SettleTarget }>,
): Promise<Verdict> {
  const { context, target } = options;
  const preEnd = await _verifyPreEndIntegrityAndScan({ context, target });
  if (!preEnd.ok) {
    target.ledger.invalidatePublication();
    if (preEnd.kind === "lost-ownership") {
      return { kind: "suppressed" };
    }
    return _finalizeUnverifiedVerdict({
      context,
      scanFailure:
        preEnd.kind === "scan-failure" ? preEnd.scanFailure : undefined,
    });
  }
  return _persistTargetEndAndAccept({
    context,
    target,
    finalDigest: preEnd.digest,
  });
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

/**
 * Evaluates a declared-check run at settlement while keeping ownership and the
 * wall-time timer live through pre-End validation, single `ledger.finish()`,
 * post-End cwd/tree checks, and streamed artifact SHA-256 verification before
 * synchronously verifying live cwd/abort/liveness and accepting publication.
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
  const target = _getLiveSettleTarget(context);
  if (target !== undefined) {
    return _finalizeTargetAtSettlement({ context, target });
  }
  run.evidence.ledger?.invalidatePublication();
  return _finalizeUnverifiedVerdict({ context, scanFailure: undefined });
}
