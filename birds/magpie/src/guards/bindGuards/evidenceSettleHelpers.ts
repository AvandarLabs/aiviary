import type { AgentSettledEvent } from "@earendil-works/pi-coding-agent";
import type {
  CompletionCandidate,
  CompletionFailure,
} from "../evidence/completion.ts";
import type { Selection } from "../evidence/declarations.ts";
import type { EvidenceRun, Ledger } from "../evidence/ledger.ts";
import {
  isKnownTreeDigest,
  type CheckResult,
  type End,
} from "../evidence/records.ts";
import { escapeForDisplay } from "../safety/safetyConfirmHelpers.ts";
import type {
  LoadedChecksBinding,
  Run,
  RunSnapshot,
  Verdict,
} from "./bindGuards.types.ts";
import { readContextCwd } from "./createRun/runTimerHelpers.ts";
import {
  isContextAborted,
  isSessionActiveAndUnblocked,
  type GuardController,
} from "./guardContextHelpers.ts";

const _MAX_END_REASON_BYTES = 1_024;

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

/** Clips an escaped End reason within `_MAX_END_REASON_BYTES` UTF-8 bytes. */
function _sanitizeEndReason(
  options: Readonly<{ rawReason: string; fallback: string }>,
): string {
  const trimmed = options.rawReason.trim();
  const source = trimmed.length > 0 ? trimmed : options.fallback;
  const units = Array.from(source, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return character.length === 1 && code >= 0xd800 && code <= 0xdfff
      ? `\\u${code.toString(16).padStart(4, "0")}`
      : escapeForDisplay(character);
  });
  const bounded = units.reduce<{
    parts: string[];
    bytes: number;
    done: boolean;
  }>(
    (accumulator, unit) => {
      if (accumulator.done) {
        return accumulator;
      }
      const unitBytes = Buffer.byteLength(unit, "utf8");
      if (accumulator.bytes + unitBytes > _MAX_END_REASON_BYTES) {
        return { ...accumulator, done: true };
      }
      accumulator.parts.push(unit);
      accumulator.bytes += unitBytes;
      return accumulator;
    },
    { parts: [], bytes: 0, done: false },
  );
  const text = bounded.parts.join("").trim();
  return text.length > 0 ? text : options.fallback;
}

/** Returns true when `controller` still owns `run` during settlement. */
function _isStillOwnedAtSettlement(
  options: Readonly<{ controller: GuardController; run: Run }>,
): boolean {
  return (
    !options.controller.isDisposed &&
    options.controller.options.session.isCurrent() &&
    options.controller.activeRun === options.run
  );
}

/** Returns true when session ownership or M3 health was lost. */
function _isSessionUnavailableForReport(controller: GuardController): boolean {
  return (
    controller.isDisposed ||
    !controller.options.session.isCurrent() ||
    controller.options.session.isBlocked() ||
    controller.options.session.getFailure() !== undefined
  );
}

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

/** Returns true when M3, M4, or disposal suppresses check diagnostics. */
export function isCheckReportSuppressed(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    event: AgentSettledEvent;
    snapshot: RunSnapshot;
  }>,
): boolean {
  const { controller, run, event, snapshot } = options;
  return (
    controller.isDisposed ||
    !controller.options.session.isCurrent() ||
    controller.options.session.getFailure() !== undefined ||
    snapshot.stopReason !== undefined ||
    isOneShotTerminalLengthStop({ run, event })
  );
}

/** Applies a wall-time stop before freezing if expired without user abort. */
function _stopIfWallExpiredBeforeFreeze(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    event: AgentSettledEvent;
  }>,
): void {
  const { controller, run, event } = options;
  if (
    run.remainingMs() <= 0 &&
    run.getStopReason() === undefined &&
    !event.aborted &&
    !isContextAborted(run.getContext()) &&
    isSessionActiveAndUnblocked(controller)
  ) {
    run.stop("wall-time");
  }
}

/** Returns inputs for final scan when a provisional candidate qualifies. */
function _getFinalScanInputs(
  context: Readonly<SettleDeclaredContext>,
): { evidenceRun: EvidenceRun; candidate: CompletionCandidate } | undefined {
  const { controller, run, event } = context;
  const { evidence } = run;
  const { evidenceRun, ledger } = evidence;
  const { candidate } = evidence.completion;
  if (
    event.aborted ||
    !evidence.completion.baselineComplete ||
    candidate === undefined ||
    evidence.startupFailure !== undefined ||
    evidence.baselineFailure !== undefined ||
    evidence.cwdDriftFailure !== undefined ||
    evidenceRun === undefined ||
    ledger === undefined ||
    run.getEvidenceSignal().aborted ||
    !isSessionActiveAndUnblocked(controller) ||
    run.getStopReason() !== undefined ||
    isContextAborted(run.getContext()) ||
    run.remainingMs() <= 0
  ) {
    return undefined;
  }
  return { evidenceRun, candidate };
}

/** Verifies launch cwd matches live cwd before scanning at settlement. */
async function _verifySettlementLaunchCwd(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    binding: LoadedChecksBinding;
    evidenceRun: EvidenceRun;
  }>,
): Promise<boolean> {
  const { controller, run, binding, evidenceRun } = options;
  if (
    binding.launchCwdError !== undefined ||
    binding.canonicalLaunchCwd === undefined ||
    evidenceRun.workspace.cwd !== binding.canonicalLaunchCwd
  ) {
    return false;
  }
  const rawCwd = readContextCwd(run.getContext());
  if (rawCwd.trim() === "" || rawCwd.includes("\0")) {
    return false;
  }
  try {
    return (
      (await controller.resolveRealCwdFn(rawCwd)) === binding.canonicalLaunchCwd
    );
  } catch {
    return false;
  }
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

/** Classifies a completed final tree digest against the candidate digest. */
function _classifyFinalScanDigest(
  options: Readonly<{
    freshDigest: string | undefined;
    candidateDigest: string;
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
  return options.freshDigest === options.candidateDigest
    ? { ok: true, digest: options.freshDigest }
    : {
        ok: false,
        lostOwnership: false,
        reason: "Workspace files changed after completion checks ran.",
        observedDigest: options.freshDigest,
      };
}

/** Runs the fresh settlement scan while the run and deadline remain active. */
async function _runFinalSettlementScan(
  options: Readonly<{
    context: SettleDeclaredContext;
    evidenceRun: EvidenceRun;
    candidate: CompletionCandidate;
  }>,
): Promise<FinalScanOutcome> {
  const { context, evidenceRun, candidate } = options;
  const { controller, run, binding, selection } = context;
  const cwdMatches = await _verifySettlementLaunchCwd({
    controller,
    run,
    binding,
    evidenceRun,
  });
  if (!_isStillOwnedAtSettlement({ controller, run })) {
    return { ok: false, lostOwnership: true };
  }
  if (!cwdMatches) {
    return {
      ok: false,
      lostOwnership: false,
      reason:
        "Refused check verification after switching away from the launch working directory.",
      observedDigest: "unknown",
    };
  }
  const freshDigest = await _scanSettlementTreeDigest({
    evidenceRun,
    selection,
  });
  if (!_isStillOwnedAtSettlement({ controller, run })) {
    return { ok: false, lostOwnership: true };
  }
  return _classifyFinalScanDigest({
    freshDigest,
    candidateDigest: candidate.digest,
  });
}

/** Persists one `End` row and validates saved evidence for verified/failed. */
async function _finishAndValidateEnd(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    ledger: Ledger;
    end: End;
    selection: DeclaredSelection;
  }>,
): Promise<boolean> {
  const { controller, run, ledger, end, selection } = options;
  if (run.evidence.ledgerEndAttempted) {
    return false;
  }
  run.evidence.ledgerEndAttempted = true;
  try {
    await ledger.finish(end);
    if (end.verdict === "unverified") {
      return true;
    }
    const evidence = await controller.readEvidenceFn(ledger.ref);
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
      return false;
    }
    const allZero = lastCompletion.every((row) => {
      return row.exitCode === 0;
    });
    return end.verdict === "verified" ? allZero : !allZero;
  } catch {
    return false;
  }
}

/** Resolves runtime, stop, startup, cwd, or baseline failure details. */
function _resolveEarlyUnverifiedDetails(
  options: Readonly<{
    context: SettleDeclaredContext;
    snapshot: RunSnapshot;
    observedDigest: string;
  }>,
): UnverifiedDetails | undefined {
  const { context, snapshot, observedDigest } = options;
  const { controller, run } = context;
  const { evidence } = run;
  if (controller.options.session.getFailure() !== undefined) {
    return {
      reason:
        "Magpie runtime blocked the run before declared checks could verify completion.",
      results: [],
      observedDigest,
    };
  }
  if (snapshot.stopReason !== undefined) {
    return {
      reason: `Magpie stopped the run (${snapshot.stopReason}) before declared checks could verify completion.`,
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
      observedDigest,
    };
  }
  if (scanFailure !== undefined) {
    return {
      reason: scanFailure.reason,
      results: [...(completion.candidate?.results ?? [])],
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
    snapshot: RunSnapshot;
    scanFailure: FinalScanFailure | undefined;
  }>,
): UnverifiedDetails {
  const observedDigest = options.scanFailure?.observedDigest ?? "unknown";
  return (
    _resolveEarlyUnverifiedDetails({
      context: options.context,
      snapshot: options.snapshot,
      observedDigest,
    }) ??
    _resolveBoundaryUnverifiedDetails({
      context: options.context,
      scanFailure: options.scanFailure,
      observedDigest,
    })
  );
}

/** Builds an `unverified` verdict when End persistence or validation fails. */
function _buildPersistenceFailureVerdict(
  options: Readonly<{
    reason: string;
    attempt: number;
    repairs: number;
    results: readonly CheckResult[];
    ledgerPath: string;
  }>,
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
function _buildTerminalEnd(
  options: Readonly<{
    controller: GuardController;
    verdict: "verified" | "failed";
    rawReason: string;
    fallback: string;
    finalAttempt: number;
    repairs: number;
    finalDigest: string;
  }>,
): End {
  return {
    verdict: options.verdict,
    reason: _sanitizeEndReason({
      rawReason: options.rawReason,
      fallback: options.fallback,
    }),
    finalAttempt: options.finalAttempt,
    repairs: options.repairs,
    finalDigest: options.finalDigest,
    endedAt: options.controller.wallClock().toISOString(),
  };
}

/** Persists one verified or failed terminal End and handles downgrade. */
async function _persistTerminalEndOrDowngrade(
  options: Readonly<{
    context: SettleDeclaredContext;
    ledger: Ledger;
    end: End;
    successVerdict: Verdict;
    failureReason: string;
    failureResults: readonly CheckResult[];
  }>,
): Promise<Verdict> {
  const { controller, run, selection } = options.context;
  const persisted = await _finishAndValidateEnd({
    controller,
    run,
    ledger: options.ledger,
    selection,
    end: options.end,
  });
  if (_isSessionUnavailableForReport(controller)) {
    return { kind: "suppressed" };
  }
  return persisted
    ? options.successVerdict
    : _buildPersistenceFailureVerdict({
        reason: options.failureReason,
        attempt: options.end.finalAttempt,
        repairs: options.end.repairs,
        results: options.failureResults,
        ledgerPath: options.ledger.path,
      });
}

/** Finalizes a verified candidate after the fresh scan matched. */
function _finalizeVerifiedVerdict(
  options: Readonly<{
    context: SettleDeclaredContext;
    candidate: CompletionCandidate;
    finalDigest: string;
    ledger: Ledger;
  }>,
): Promise<Verdict> {
  const { context, candidate, finalDigest, ledger } = options;
  const { controller, run, selection } = context;
  const repairs = run.evidence.completion.repairs;
  const end = _buildTerminalEnd({
    controller,
    verdict: "verified",
    rawReason: `All ${selection.checks.length} declared checks passed on the current workspace.`,
    fallback: "All declared checks passed.",
    finalAttempt: candidate.attempt,
    repairs,
    finalDigest,
  });
  return _persistTerminalEndOrDowngrade({
    context,
    ledger,
    end,
    successVerdict: {
      kind: "verified",
      checkCount: selection.checks.length,
      attempts: candidate.attempt,
      repairs,
      finalDigest,
      ledgerPath: ledger.path,
    },
    failureReason: "Failed to persist or validate final check evidence.",
    failureResults: candidate.results,
  });
}

/** Finalizes an exhausted stable red pass as `failed` or downgrades. */
function _finalizeFailedVerdict(
  options: Readonly<{
    context: SettleDeclaredContext;
    ledger: Ledger;
    failure: ExhaustedFailure;
  }>,
): Promise<Verdict> {
  const { context, ledger, failure } = options;
  const { controller, run } = context;
  const repairs = run.evidence.completion.repairs;
  const end = _buildTerminalEnd({
    controller,
    verdict: "failed",
    rawReason: failure.reason,
    fallback: "Declared checks failed after permitted repair attempts.",
    finalAttempt: failure.attempt,
    repairs,
    finalDigest: failure.digest,
  });
  return _persistTerminalEndOrDowngrade({
    context,
    ledger,
    end,
    successVerdict: {
      kind: "failed",
      reason: failure.reason,
      attempts: failure.attempt,
      repairs,
      finalDigest: failure.digest,
      failures: [...failure.failures],
      ledgerPath: ledger.path,
    },
    failureReason:
      "Failed to persist or validate final check failure evidence.",
    failureResults: failure.failures,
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
    controller.isDisposed ||
    !controller.options.session.isCurrent()
  ) {
    return;
  }
  const finalAttempt = run.evidence.lastRecordedCompletionAttempt;
  const repairs = Math.min(run.evidence.completion.repairs, finalAttempt);
  await _finishAndValidateEnd({
    controller,
    run,
    ledger,
    selection,
    end: {
      verdict: "unverified",
      reason: _sanitizeEndReason({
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
  });
}

/** Persists an unverified End when writable and computes the final verdict. */
async function _finalizeUnverifiedVerdict(
  options: Readonly<{
    context: SettleDeclaredContext;
    snapshot: RunSnapshot;
    scanFailure: FinalScanFailure | undefined;
  }>,
): Promise<Verdict> {
  const { context, snapshot, scanFailure } = options;
  const { controller, run, event } = context;
  const details = _resolveUnverifiedDetails({ context, snapshot, scanFailure });
  await _persistUnverifiedEndIfWritable({ context, details });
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

/** Returns verified-commit inputs when every post-freeze check holds. */
function _getVerifiedCommitInputs(
  options: Readonly<{
    context: SettleDeclaredContext;
    snapshot: RunSnapshot;
    scanOutcome: FinalScanOutcome | undefined;
  }>,
):
  | { candidate: CompletionCandidate; finalDigest: string; ledger: Ledger }
  | undefined {
  const { controller, run } = options.context;
  const { candidate } = run.evidence.completion;
  const { ledger } = run.evidence;
  if (
    options.scanOutcome?.ok !== true ||
    candidate === undefined ||
    ledger === undefined ||
    options.snapshot.stopReason !== undefined ||
    run.getEvidenceSignal().aborted ||
    !isSessionActiveAndUnblocked(controller) ||
    isContextAborted(run.getContext())
  ) {
    return undefined;
  }
  return { candidate, finalDigest: options.scanOutcome.digest, ledger };
}

/** Returns failed-commit inputs when an exhausted red pass qualifies. */
function _getFailedCommitInputs(
  options: Readonly<{ context: SettleDeclaredContext; snapshot: RunSnapshot }>,
): { failure: ExhaustedFailure; ledger: Ledger } | undefined {
  const { controller, run, event } = options.context;
  const failure = run.evidence.completion.terminalFailure;
  const { ledger } = run.evidence;
  if (
    event.aborted ||
    failure?.kind !== "failed" ||
    run.evidence.cwdDriftFailure !== undefined ||
    ledger === undefined ||
    options.snapshot.stopReason !== undefined ||
    run.getEvidenceSignal().aborted ||
    !isSessionActiveAndUnblocked(controller) ||
    isContextAborted(run.getContext())
  ) {
    return undefined;
  }
  return { failure, ledger };
}

/**
 * Evaluates a declared-check run at settlement: runs the fresh final scan
 * before freezing M4, rechecks deadline/stop/ownership/digest, persists and
 * validates one End row, and returns the final `Verdict`.
 */
export async function settleDeclaredChecksRun(
  context: Readonly<SettleDeclaredContext>,
): Promise<Verdict> {
  const { controller, run, event } = context;
  const scanInputs = _getFinalScanInputs(context);
  const scanOutcome =
    scanInputs !== undefined
      ? await _runFinalSettlementScan({ context, ...scanInputs })
      : undefined;
  if (
    scanOutcome !== undefined &&
    !scanOutcome.ok &&
    scanOutcome.lostOwnership
  ) {
    return { kind: "suppressed" };
  }
  _stopIfWallExpiredBeforeFreeze({ controller, run, event });
  const snapshot = run.freeze();
  if (!_isStillOwnedAtSettlement({ controller, run })) {
    return { kind: "suppressed" };
  }
  const verifiedInputs = _getVerifiedCommitInputs({
    context,
    snapshot,
    scanOutcome,
  });
  if (verifiedInputs !== undefined) {
    return _finalizeVerifiedVerdict({ context, ...verifiedInputs });
  }
  const failedInputs = _getFailedCommitInputs({ context, snapshot });
  if (failedInputs !== undefined) {
    return _finalizeFailedVerdict({ context, ...failedInputs });
  }
  const scanFailure =
    scanOutcome !== undefined && !scanOutcome.ok && !scanOutcome.lostOwnership
      ? scanOutcome
      : undefined;
  return _finalizeUnverifiedVerdict({ context, snapshot, scanFailure });
}
