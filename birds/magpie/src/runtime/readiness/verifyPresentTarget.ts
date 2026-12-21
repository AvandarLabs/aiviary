import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import type {
  ResidentsObservation,
  ResidentTargetObservation,
} from "../ollama/metadata.ts";
import { READINESS_THRESHOLDS } from "./readiness.constants.ts";
import type {
  ApplyChangedLeaseOptions,
  ReadinessContext,
  ReadinessFailureResult,
  ReadinessResult,
  ValidatedLease,
  VerifyOrRenewTargetOptions,
} from "./readiness.types.ts";
import { acquireAndProve } from "./readinessColdLoadHelpers.ts";
import {
  buildPolicyFailure,
  buildUnsafeMixedRenewalFailure,
  readNowMsResult,
  readResidentsWithClock,
} from "./readinessPolicyHelpers.ts";
import {
  finalizeVerifiedSnapshot,
  recordShortenedLeaseIfObserved,
} from "./readinessLeaseWarningHelpers.ts";
import {
  proveResidentsSnapshot,
  validateFinalProofEnvelope,
  validateResidentTarget,
} from "./readinessTargetHelpers.ts";

/** Returns true when `finalTarget` changed absolute expiry from `initial`. */
function _didAbsoluteExpiryChange(
  options: Readonly<{
    initialTarget: Readonly<ResidentTargetObservation>;
    finalTarget: Readonly<ResidentTargetObservation>;
  }>,
): boolean {
  return (
    options.finalTarget.isIndefiniteLease !==
      options.initialTarget.isIndefiniteLease ||
    options.finalTarget.expiresAtMs !== options.initialTarget.expiresAtMs
  );
}

/** Applies the renewal decision to a changed skip-renewal final proof read. */
async function _applyChangedLeaseRenewalDecision(
  options: Readonly<ApplyChangedLeaseOptions>,
): Promise<ReadinessResult> {
  const { context, initialResidents, finalState, target, lease } = options;
  if (
    lease.isIndefinite ||
    lease.remainingMs >= READINESS_THRESHOLDS.skipRenewMs
  ) {
    return finalizeVerifiedSnapshot({
      context,
      target,
      checkedAtMs: finalState.nowMs,
      residents: finalState.residents,
      acquired: false,
    });
  }
  if (finalState.residents.foreignCount > 0) {
    return buildUnsafeMixedRenewalFailure({
      foreignCount: finalState.residents.foreignCount,
      initialRemainingMs: lease.remainingMs,
    });
  }
  if (!context.allowRenew) {
    return proveResidentsSnapshot({
      context,
      finalResidents: finalState.residents,
      expectedForeign: initialResidents.foreignIdentities,
      nowMs: finalState.nowMs,
      minRemainingMs: READINESS_THRESHOLDS.finalProofMinRemainingMs,
      allowIndefinite: false,
      acquired: false,
      failureCode: "final-proof-failed",
      contextLabel: "warm final proof",
    });
  }
  return await acquireAndProve({ context, expectedForeign: [] });
}

/** Validates and settles a skip-renewal read whose absolute expiry changed. */
async function _verifyChangedWarmLease(
  options: Readonly<{
    context: ReadinessContext;
    initialResidents: Readonly<ResidentsObservation>;
    finalState: Readonly<{ residents: ResidentsObservation; nowMs: number }>;
  }>,
): Promise<ReadinessResult> {
  const { context, initialResidents, finalState } = options;
  if (finalState.residents.target !== undefined) {
    recordShortenedLeaseIfObserved({
      context,
      target: finalState.residents.target,
    });
  }
  const envelope = validateFinalProofEnvelope({
    finalResidents: finalState.residents,
    expectedForeign: initialResidents.foreignIdentities,
    failureCode: "final-proof-failed",
    contextLabel: "warm final proof",
  });
  if (!envelope.ok) {
    return envelope;
  }
  const lease = validateResidentTarget({
    target: envelope.target,
    nowMs: finalState.nowMs,
    minRemainingMs: 1,
    allowIndefinite: true,
    healthCode: "final-proof-failed",
    leaseCode: "final-proof-failed",
    contextLabel: "warm final proof",
  });
  if (!lease.ok) {
    return lease;
  }
  return await _applyChangedLeaseRenewalDecision({
    context,
    initialResidents,
    finalState,
    target: envelope.target,
    lease,
  });
}

/** Verifies fresh PS without acquiring for a long-lived or indefinite lease. */
async function _verifyWarmWithoutAcquire(
  options: Readonly<{
    context: ReadinessContext;
    initialResidents: Readonly<ResidentsObservation>;
    initialTarget?: Readonly<ResidentTargetObservation>;
  }>,
): Promise<ReadinessResult> {
  const { context, initialResidents, initialTarget } = options;
  const finalState = await readResidentsWithClock({
    dependencies: context.dependencies,
    signal: context.signal,
  });
  if (!finalState.ok) {
    return finalState;
  }
  if (
    initialTarget !== undefined &&
    finalState.residents.target !== undefined &&
    _didAbsoluteExpiryChange({
      initialTarget,
      finalTarget: finalState.residents.target,
    })
  ) {
    return await _verifyChangedWarmLease({
      context,
      initialResidents,
      finalState,
    });
  }
  return proveResidentsSnapshot({
    context,
    finalResidents: finalState.residents,
    expectedForeign: initialResidents.foreignIdentities,
    nowMs: finalState.nowMs,
    minRemainingMs: READINESS_THRESHOLDS.finalProofMinRemainingMs,
    allowIndefinite: true,
    acquired: false,
    failureCode: "final-proof-failed",
    contextLabel: "warm final proof",
  });
}

/** Validates solo presence and health on the pre-renewal recheck snapshot. */
function _validatePreRenewalRecheck(
  options: Readonly<{
    recheckResidents: Readonly<ResidentsObservation>;
    recheckNowMs: number;
  }>,
):
  | {
      ok: true;
      target: ResidentTargetObservation;
      lease: Extract<ValidatedLease, { ok: true }>;
    }
  | ReadinessFailureResult {
  const { recheckResidents, recheckNowMs } = options;
  if (recheckResidents.foreignCount > 0) {
    return buildPolicyFailure({
      code: "unsafe-mixed-renewal",
      message: `Cannot safely renew ${MAGPIE_MODEL.id}: ${recheckResidents.foreignCount} other model(s) appeared before renewal.`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  if (recheckResidents.target === undefined) {
    return buildPolicyFailure({
      code: "inventory-changed",
      message: `${MAGPIE_MODEL.id} disappeared from GET /api/ps before renewal could run.`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  const lease = validateResidentTarget({
    target: recheckResidents.target,
    nowMs: recheckNowMs,
    minRemainingMs: 1,
    allowIndefinite: true,
    healthCode: "unhealthy-resident",
    leaseCode: "expired-lease",
    contextLabel: "pre-renewal recheck",
  });
  return lease.ok
    ? { ok: true, target: recheckResidents.target, lease }
    : lease;
}

/** Completes renewal after pre-renewal recheck confirms solo healthy target. */
async function _continueWarmRenewal(
  options: Readonly<{
    context: ReadinessContext;
    recheckResidents: Readonly<ResidentsObservation>;
    recheckNowMs: number;
  }>,
): Promise<ReadinessResult> {
  const { context, recheckResidents, recheckNowMs } = options;
  if (recheckResidents.target !== undefined) {
    recordShortenedLeaseIfObserved({
      context,
      target: recheckResidents.target,
    });
  }
  const validated = _validatePreRenewalRecheck({
    recheckResidents,
    recheckNowMs,
  });
  if (!validated.ok) {
    return validated;
  }
  const { target, lease } = validated;
  if (
    lease.isIndefinite ||
    lease.remainingMs >= READINESS_THRESHOLDS.skipRenewMs
  ) {
    return finalizeVerifiedSnapshot({
      context,
      target,
      checkedAtMs: recheckNowMs,
      residents: recheckResidents,
      acquired: false,
    });
  }
  return await acquireAndProve({
    context,
    expectedForeign: [],
  });
}

/** Validates pre-renewal PS recheck and executes renewal when safe. */
async function _renewWarmTarget(
  options: Readonly<{
    context: ReadinessContext;
    initialResidents: Readonly<ResidentsObservation>;
    initialRemainingMs: number;
  }>,
): Promise<ReadinessResult> {
  const { context, initialResidents, initialRemainingMs } = options;
  if (initialResidents.foreignCount > 0) {
    return buildUnsafeMixedRenewalFailure({
      foreignCount: initialResidents.foreignCount,
      initialRemainingMs,
    });
  }
  const recheckState = await readResidentsWithClock({
    dependencies: context.dependencies,
    signal: context.signal,
  });
  if (!recheckState.ok) {
    return recheckState;
  }
  return await _continueWarmRenewal({
    context,
    recheckResidents: recheckState.residents,
    recheckNowMs: recheckState.nowMs,
  });
}

/** Verifies or renews a validated warm resident according to `allowRenew`. */
async function _verifyOrRenewPresentTarget(
  options: Readonly<VerifyOrRenewTargetOptions>,
): Promise<ReadinessResult> {
  const { context, initialResidents, initialTarget, initialLease } = options;
  if (
    initialLease.isIndefinite ||
    initialLease.remainingMs >= READINESS_THRESHOLDS.skipRenewMs
  ) {
    return await _verifyWarmWithoutAcquire({
      context,
      initialResidents,
      initialTarget,
    });
  }
  if (!context.allowRenew) {
    if (initialResidents.foreignCount > 0) {
      return buildUnsafeMixedRenewalFailure({
        foreignCount: initialResidents.foreignCount,
        initialRemainingMs: initialLease.remainingMs,
      });
    }
    return await _verifyWarmWithoutAcquire({
      context,
      initialResidents,
    });
  }
  return await _renewWarmTarget({
    context,
    initialResidents,
    initialRemainingMs: initialLease.remainingMs,
  });
}

/** Verifies an already-present target resident in place without eviction. */
export async function verifyPresentTarget(
  options: Readonly<{
    context: ReadinessContext;
    initialResidents: Readonly<ResidentsObservation>;
    target: Readonly<ResidentTargetObservation>;
  }>,
): Promise<ReadinessResult> {
  const { context, initialResidents, target } = options;
  recordShortenedLeaseIfObserved({ context, target });
  const initialNowResult = readNowMsResult(context.dependencies.now);
  if (!initialNowResult.ok) {
    return initialNowResult;
  }
  const initialLease = validateResidentTarget({
    target,
    nowMs: initialNowResult.value,
    minRemainingMs: 1,
    allowIndefinite: true,
    healthCode: "unhealthy-resident",
    leaseCode: "expired-lease",
    contextLabel: "initial resident inspection",
  });
  if (!initialLease.ok) {
    return initialLease;
  }
  return await _verifyOrRenewPresentTarget({
    context,
    initialResidents,
    initialTarget: target,
    initialLease,
  });
}
