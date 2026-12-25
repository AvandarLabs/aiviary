import { sanitizeReasonText } from "../../evidence/completion/completionHelpers.ts";
import { isKnownTreeDigest } from "../../evidence/recordsHelpers/recordsHelpers.ts";
import type { Verdict } from "../bindGuards.types.ts";
import {
  isRunLiveForEvidence,
  isRunOwned,
  stopIfWallExpired,
} from "../evidenceEligibilityHelpers.ts";
import type {
  FinalScanFailure,
  SettleDeclaredContext,
  SettleTarget,
  UnverifiedDetails,
} from "./evidenceSettleHelpers.types.ts";
import { persistTargetEndAndAccept } from "./settlementAcceptanceHelpers.ts";
import {
  finishAndValidateEnd,
  verifyPreEndIntegrityAndScan,
} from "./settlementVerificationHelpers.ts";
import {
  isCheckReportSuppressed,
  makeUnverifiedDetailsFromContext,
} from "./unverifiedDetailsHelpers.ts";

export type {
  CheckReportSuppressedOptions,
  FinishValidateEndOptions,
  TargetFinalizationPlan,
} from "./evidenceSettleHelpers.types.ts";
export { finishAndValidateEnd } from "./settlementVerificationHelpers.ts";
export {
  isCheckReportSuppressed,
  isOneShotTerminalLengthStop,
  isRunAbortedAtSettle,
} from "./unverifiedDetailsHelpers.ts";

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

/** Persists an unverified End while live, freezes guards, returns verdict. */
async function _finalizeUnverifiedVerdict(
  options: Readonly<{
    context: SettleDeclaredContext;
    scanFailure: FinalScanFailure | undefined;
  }>,
): Promise<Verdict> {
  const { context, scanFailure } = options;
  const { controller, run, event } = context;
  const details = makeUnverifiedDetailsFromContext({ context, scanFailure });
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

/** Runs pre-End checks, single `ledger.finish`, and post-End acceptance. */
async function _finalizeTargetAtSettlement(
  options: Readonly<{ context: SettleDeclaredContext; target: SettleTarget }>,
): Promise<Verdict> {
  const { context, target } = options;
  const preEnd = await verifyPreEndIntegrityAndScan({ context, target });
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
  return persistTargetEndAndAccept({
    context,
    target,
    finalDigest: preEnd.digest,
  });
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
