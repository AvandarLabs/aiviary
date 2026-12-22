import type { Ledger } from "../../evidence/ledger/ledgerHelpers.ts";
import type {
  CheckResult,
  End,
} from "../../evidence/recordsHelpers/recordsHelpers.ts";
import type { Run, Verdict } from "../bindGuards.types.ts";
import {
  ALIEN_CWD_REASON,
  hasVerifiedCwdDrifted,
  isRunLiveForEvidence,
  isRunOwned,
  stopIfWallExpired,
} from "../evidenceEligibilityHelpers.ts";
import type {
  SettleDeclaredContext,
  SettleTarget,
  TargetFinalizationPlan,
  VerifiedCwdSnapshot,
} from "./evidenceSettleHelpers.types.ts";
import { makeTargetFinalizationPlanFromTarget } from "./settlementPlanHelpers.ts";
import {
  finishAndValidateEnd,
  verifyFinalTreeAndCwd,
} from "./settlementVerificationHelpers.ts";
import {
  isCheckReportSuppressed,
  isRunAbortedAtSettle,
} from "./unverifiedDetailsHelpers.ts";

type PersistenceFailureVerdictOptions = {
  reason: string;
  attempt: number;
  repairs: number;
  results: readonly CheckResult[];
  ledgerPath: string;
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
    const reason = isRunAbortedAtSettle({ run, event })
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
    verifyFinalTreeAndCwd({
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

/**
 * Persists the single terminal `End` and completes post-End acceptance checks.
 *
 * Called by `evidenceSettleHelpers` after pre-End verification succeeds.
 */
export async function persistTargetEndAndAccept(
  options: Readonly<{
    context: SettleDeclaredContext;
    target: SettleTarget;
    finalDigest: string;
  }>,
): Promise<Verdict> {
  const { context, target, finalDigest } = options;
  const { controller, run, selection } = context;
  const plan = makeTargetFinalizationPlanFromTarget({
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
