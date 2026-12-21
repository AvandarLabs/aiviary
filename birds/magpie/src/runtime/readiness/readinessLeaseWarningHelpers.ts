import {
  isTargetName,
  MAGPIE_MODEL,
} from "../../model/prescription/prescription.ts";
import type { ResidentTargetObservation } from "../ollama/metadata.ts";
import { READINESS_THRESHOLDS } from "./readiness.constants.ts";
import type {
  FinalizeSnapshotOptions,
  LongerLeaseFlagOptions,
  ReadinessContext,
  ReadinessResult,
  SnapshotBuildOptions,
  VerifiedResidentSnapshot,
} from "./readiness.types.ts";
import {
  cloneForeignIdentities,
  throwIfAborted,
} from "./readinessPolicyHelpers.ts";

/** Returns true when `previous` held an indefinite or >10m external lease. */
function _hadLongerOrIndefiniteLease(
  previous: Readonly<VerifiedResidentSnapshot>,
): boolean {
  if (previous.isIndefiniteLease || previous.hasLongerLease) {
    return true;
  }
  return (
    Number.isSafeInteger(previous.expiresAtMs) &&
    Number.isSafeInteger(previous.checkedAtMs) &&
    previous.expiresAtMs - previous.checkedAtMs >
      READINESS_THRESHOLDS.skipRenewMs
  );
}

/** Returns true when the current snapshot preserves a longer external lease. */
function _hasLongerLeaseFlag(
  options: Readonly<LongerLeaseFlagOptions>,
): boolean {
  if (options.indefinite) {
    return true;
  }
  if (
    options.remainingMs !== undefined &&
    options.remainingMs > READINESS_THRESHOLDS.skipRenewMs
  ) {
    return true;
  }
  return (
    !options.acquired &&
    options.previous?.hasLongerLease === true &&
    !options.previous.isIndefiniteLease &&
    options.expiresAtMs === options.previous.expiresAtMs
  );
}

/** Returns true when `target` shows a valid observed shortened lease. */
function _isObservedLeaseShortened(
  options: Readonly<{
    previous: Readonly<VerifiedResidentSnapshot>;
    target: Readonly<ResidentTargetObservation>;
  }>,
): boolean {
  const { previous, target } = options;
  if (
    !isTargetName(target.name) ||
    target.digest !== MAGPIE_MODEL.digest ||
    !Number.isSafeInteger(target.expiresAtMs)
  ) {
    return false;
  }
  if (
    target.isIndefiniteLease &&
    target.expiresAtMs !== READINESS_THRESHOLDS.indefiniteExpiresAtMs
  ) {
    return false;
  }
  if (previous.isIndefiniteLease) {
    return !target.isIndefiniteLease;
  }
  return !target.isIndefiniteLease && target.expiresAtMs < previous.expiresAtMs;
}

/** Builds the shortened-lease warning text if `target` shortened `previous`. */
function _buildShortenedLeaseWarning(
  options: Readonly<{
    previous: Readonly<VerifiedResidentSnapshot>;
    target: Readonly<ResidentTargetObservation>;
  }>,
): string | undefined {
  if (!_hadLongerOrIndefiniteLease(options.previous)) {
    return undefined;
  }
  if (!_isObservedLeaseShortened(options)) {
    return undefined;
  }
  return options.previous.isIndefiniteLease
    ? `Chat shortened a previously indefinite lease for ${MAGPIE_MODEL.id} to a finite lease.`
    : `Chat shortened a previously longer lease for ${MAGPIE_MODEL.id}.`;
}

/** Builds a mutable `VerifiedResidentSnapshot` from validated observations. */
function _createVerifiedSnapshot(
  options: Readonly<SnapshotBuildOptions>,
): VerifiedResidentSnapshot {
  const { target, checkedAtMs } = options;
  const indefinite = target.isIndefiniteLease;
  const remainingMs = indefinite ? undefined : target.expiresAtMs - checkedAtMs;
  const needsRenewal =
    !options.acquired &&
    !options.allowRenew &&
    !indefinite &&
    remainingMs !== undefined &&
    remainingMs < READINESS_THRESHOLDS.skipRenewMs;
  return {
    name: target.name,
    digest: target.digest,
    installedBytes: options.installedBytes,
    size: target.size,
    sizeVram: target.sizeVram,
    contextLength: target.contextLength,
    expiresAtMs: target.expiresAtMs,
    isIndefiniteLease: indefinite,
    remainingMs,
    checkedAtMs,
    foreignCount: options.residents.foreignCount,
    foreignIdentities: cloneForeignIdentities(
      options.residents.foreignIdentities,
    ),
    acquired: options.acquired,
    hasLongerLease: _hasLongerLeaseFlag({
      indefinite,
      remainingMs,
      expiresAtMs: target.expiresAtMs,
      acquired: options.acquired,
      previous: options.previous,
    }),
    needsRenewal,
    warnings: [...options.warnings],
    ...(target.runner !== undefined ? { runner: target.runner } : {}),
  };
}

/** Records and emits the shortened-lease warning once on first observation. */
export function recordShortenedLeaseIfObserved(
  options: Readonly<{
    context: ReadinessContext;
    target: Readonly<ResidentTargetObservation>;
  }>,
): void {
  const { context, target } = options;
  if (context.warnings.length > 0 || context.previous === undefined) {
    return;
  }
  const warning = _buildShortenedLeaseWarning({
    previous: context.previous,
    target,
  });
  if (warning === undefined) {
    return;
  }
  if (context.phase === "complete") {
    throwIfAborted(context.signal);
    context.warnings.push(warning);
    context.dependencies.onWarning?.(warning);
    return;
  }
  if (context.phase === "request" && !context.allowRenew) {
    context.pendingFailureWarning ??= warning;
  }
}

/** Emits a deferred active-chat request warning when the check fails. */
export function flushPendingFailureWarning(context: ReadinessContext): void {
  if (
    context.pendingFailureWarning === undefined ||
    context.warnings.length > 0
  ) {
    return;
  }
  throwIfAborted(context.signal);
  context.warnings.push(context.pendingFailureWarning);
  context.dependencies.onWarning?.(context.pendingFailureWarning);
}

/** Builds the final ready result carrying any observed warnings. */
export function finalizeVerifiedSnapshot(
  options: Readonly<FinalizeSnapshotOptions>,
): ReadinessResult {
  throwIfAborted(options.context.signal);
  return {
    ok: true,
    value: _createVerifiedSnapshot({
      target: options.target,
      installedBytes: options.context.installedBytes,
      checkedAtMs: options.checkedAtMs,
      residents: options.residents,
      acquired: options.acquired,
      allowRenew: options.context.allowRenew,
      previous: options.context.previous,
      warnings: options.context.warnings,
    }),
  };
}
