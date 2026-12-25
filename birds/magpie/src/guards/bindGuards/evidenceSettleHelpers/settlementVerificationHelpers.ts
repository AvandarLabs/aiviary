import type { EvidenceRun } from "../../evidence/ledger/ledgerHelpers.ts";
import { isKnownTreeDigest } from "../../evidence/recordsHelpers/recordsHelpers.ts";
import {
  isRunLiveForEvidence,
  isRunOwned,
  stopIfWallExpired,
  verifyLiveRunCwd,
} from "../evidenceEligibilityHelpers.ts";
import type {
  DeclaredSelection,
  FinalScanOutcome,
  FinishValidateEndOptions,
  PreEndCheckOutcome,
  SettleDeclaredContext,
  SettleTarget,
  VerifiedCwdSnapshot,
} from "./evidenceSettleHelpers.types.ts";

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

/**
 * Scans the workspace tree once and verifies live cwd immediately after.
 *
 * Shared by pre-End verification and post-End settlement acceptance.
 */
export async function scanTreeAndRecheckCwd(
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

/**
 * Runs live cwd check, fresh tree scan, and post-scan cwd check.
 *
 * Called by post-End acceptance before verifying published artifact hashes.
 */
export async function verifyFinalTreeAndCwd(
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
  return scanTreeAndRecheckCwd({ context, evidenceRun, expectedDigest });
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

/** Builds a failed pre-End scan outcome with unknown observed digest. */
function _makePreEndScanFailure(
  reason: string,
): Extract<PreEndCheckOutcome, { ok: false }> {
  return {
    ok: false,
    kind: "scan-failure",
    scanFailure: {
      ok: false,
      lostOwnership: false,
      reason,
      observedDigest: "unknown",
    },
  };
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
    return _makePreEndScanFailure(preCwd.reason);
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
    : _makePreEndScanFailure(
        "Accumulated check evidence failed integrity validation.",
      );
}

/**
 * Runs pre-End cwd check, pending ledger validation, and pre-End tree scan.
 *
 * Called before writing a terminal `verified` or `failed` End row.
 */
export async function verifyPreEndIntegrityAndScan(
  options: Readonly<{ context: SettleDeclaredContext; target: SettleTarget }>,
): Promise<PreEndCheckOutcome> {
  const { context, target } = options;
  const preCheckFailure = await _verifyPreEndCwdAndPending({ context, target });
  if (preCheckFailure !== undefined) {
    return preCheckFailure;
  }
  const scanOutcome = await context.run.trackInFlight(
    scanTreeAndRecheckCwd({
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

/**
 * Persists one terminal `End` row and validates returned `Evidence`.
 *
 * Called at most once per run during settlement finalization.
 */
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
    run.evidence.persistedEndVerdict = end.verdict;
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
