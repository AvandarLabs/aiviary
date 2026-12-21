import {
  isTargetName,
  MAGPIE_MODEL,
  MAGPIE_PRESCRIBED_BUILD,
  normalizeDigest,
} from "../../model/prescription/prescription.ts";
import type { ResidentTargetObservation } from "../ollama/metadata.ts";
import { READINESS_THRESHOLDS } from "./readiness.constants.ts";
import type {
  ProveResidentsOptions,
  ReadinessFailureCode,
  ReadinessFailureResult,
  ReadinessResult,
  TargetValidationOptions,
  ValidatedLease,
} from "./readiness.types.ts";
import {
  finalizeVerifiedSnapshot,
  recordShortenedLeaseIfObserved,
} from "./readinessLeaseWarningHelpers.ts";
import {
  areSameForeignInventories,
  buildPolicyFailure,
} from "./readinessPolicyHelpers.ts";

/** Validates target name and pinned SHA-256 digest without raw echoes. */
function _validateTargetIdentity(
  options: Readonly<{
    target: Readonly<ResidentTargetObservation>;
    code: ReadinessFailureCode;
    contextLabel: string;
  }>,
): ReadinessFailureResult | undefined {
  const { target, code, contextLabel } = options;
  if (!isTargetName(target.name)) {
    return buildPolicyFailure({
      code,
      message: `Resident target name during ${contextLabel} does not match ${MAGPIE_MODEL.id}.`,
      fix: `Check \`ollama ps\`, \`ollama --version\`, and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
  }
  if (target.digest !== MAGPIE_MODEL.digest) {
    const safeObserved = normalizeDigest(target.digest) ?? "unrecognized";
    return buildPolicyFailure({
      code,
      message: `Resident digest for ${MAGPIE_MODEL.id} during ${contextLabel} is ${safeObserved}, expected ${MAGPIE_MODEL.digest}.`,
      fix: `Check \`ollama ps\`, \`ollama --version\`, and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
  }
  return undefined;
}

/** Validates active context window, MLX runner, and full GPU residency. */
function _validateTargetResources(
  options: Readonly<{
    target: Readonly<ResidentTargetObservation>;
    code: ReadinessFailureCode;
    contextLabel: string;
  }>,
): ReadinessFailureResult | undefined {
  const { target, code, contextLabel } = options;
  if (
    !Number.isSafeInteger(target.contextLength) ||
    target.contextLength !== MAGPIE_MODEL.contextWindow
  ) {
    return buildPolicyFailure({
      code,
      message: `Resident ${MAGPIE_MODEL.id} during ${contextLabel} has active context_length ${target.contextLength} tokens, required ${MAGPIE_MODEL.contextWindow} tokens.`,
      fix: `Check \`ollama ps\` and \`ollama show ${MAGPIE_MODEL.id}\`, wait for the resident to expire or other work to finish, then relaunch Magpie.`,
    });
  }
  if (
    target.runner !== undefined &&
    target.runner !== MAGPIE_PRESCRIBED_BUILD.runner
  ) {
    return buildPolicyFailure({
      code,
      message: `Resident ${MAGPIE_MODEL.id} during ${contextLabel} is not using the required ${MAGPIE_PRESCRIBED_BUILD.runner} runner.`,
      fix: `Check \`ollama ps\`, \`ollama --version\`, and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
  }
  if (
    !Number.isSafeInteger(target.size) ||
    target.size <= 0 ||
    !Number.isSafeInteger(target.sizeVram) ||
    target.sizeVram !== target.size
  ) {
    return buildPolicyFailure({
      code,
      message: `Resident ${MAGPIE_MODEL.id} during ${contextLabel} does not have full GPU residency (observed size_vram ${target.sizeVram} bytes of ${target.size} bytes, required size_vram === size > 0).`,
      fix: "Check `ollama ps`, free memory or wait for other work to finish, then relaunch Magpie.",
    });
  }
  return undefined;
}

/** Builds a policy failure for an invalid resident expiry timestamp. */
function _buildInvalidExpiryFailure(
  options: Readonly<{ code: ReadinessFailureCode; contextLabel: string }>,
): ReadinessFailureResult {
  return buildPolicyFailure({
    code: options.code,
    message: `Resident ${MAGPIE_MODEL.id} during ${options.contextLabel} has an invalid expiry timestamp.`,
    fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
  });
}

/** Validates target expiry against `nowMs` and required minimum lease. */
function _validateTargetLease(
  options: Readonly<TargetValidationOptions>,
): ValidatedLease {
  const { target, nowMs, minRemainingMs, allowIndefinite, leaseCode } = options;
  const hasInvalidIndefinite =
    target.isIndefiniteLease &&
    target.expiresAtMs !== READINESS_THRESHOLDS.indefiniteExpiresAtMs;
  if (!Number.isSafeInteger(target.expiresAtMs) || hasInvalidIndefinite) {
    return _buildInvalidExpiryFailure({
      code: leaseCode,
      contextLabel: options.contextLabel,
    });
  }
  if (target.isIndefiniteLease) {
    return allowIndefinite
      ? { ok: true, isIndefinite: true, remainingMs: undefined }
      : buildPolicyFailure({
          code: leaseCode,
          message: `Resident ${MAGPIE_MODEL.id} during ${options.contextLabel} did not receive a finite lease (required at least ${minRemainingMs} ms remaining).`,
          fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
        });
  }
  const remainingMs = target.expiresAtMs - nowMs;
  if (!Number.isSafeInteger(remainingMs)) {
    return _buildInvalidExpiryFailure({
      code: leaseCode,
      contextLabel: options.contextLabel,
    });
  }
  if (remainingMs <= 0) {
    return buildPolicyFailure({
      code: leaseCode,
      message: `Resident ${MAGPIE_MODEL.id} during ${options.contextLabel} has an expired lease (observed ${remainingMs} ms remaining, required > 0 ms).`,
      fix: "Check `ollama ps`, wait for the model to finish unloading or other work to finish, then relaunch Magpie.",
    });
  }
  if (remainingMs < minRemainingMs) {
    return buildPolicyFailure({
      code: leaseCode,
      message: `Resident ${MAGPIE_MODEL.id} during ${options.contextLabel} has insufficient lease remaining (observed ${remainingMs} ms, required at least ${minRemainingMs} ms).`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  return { ok: true, isIndefinite: false, remainingMs };
}

/** Validates identity, GPU/context/runner health, and lease on a resident. */
export function validateResidentTarget(
  options: Readonly<TargetValidationOptions>,
): ValidatedLease {
  const identityError = _validateTargetIdentity({
    target: options.target,
    code: options.healthCode,
    contextLabel: options.contextLabel,
  });
  if (identityError !== undefined) {
    return identityError;
  }
  const resourceError = _validateTargetResources({
    target: options.target,
    code: options.healthCode,
    contextLabel: options.contextLabel,
  });
  if (resourceError !== undefined) {
    return resourceError;
  }
  return _validateTargetLease(options);
}

/** Verifies foreign inventory stability and target presence for final proof. */
export function validateFinalProofEnvelope(
  options: Readonly<
    Pick<
      ProveResidentsOptions,
      "finalResidents" | "expectedForeign" | "failureCode" | "contextLabel"
    >
  >,
): { ok: true; target: ResidentTargetObservation } | ReadinessFailureResult {
  const { finalResidents, expectedForeign, failureCode, contextLabel } =
    options;
  const sameForeign = areSameForeignInventories({
    left: expectedForeign,
    right: finalResidents.foreignIdentities,
  });
  if (!sameForeign) {
    return buildPolicyFailure({
      code: failureCode,
      message: `Ollama foreign resident identities changed during ${contextLabel} (observed ${finalResidents.foreignCount} foreign model(s), expected ${expectedForeign.length}).`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  if (finalResidents.target === undefined) {
    return buildPolicyFailure({
      code: failureCode,
      message: `${MAGPIE_MODEL.id} was not resident in GET /api/ps during ${contextLabel} (observed 0 targets, required 1).`,
      fix: "Check `ollama ps`, wait for other work to finish or free memory, then relaunch Magpie.",
    });
  }
  return { ok: true, target: finalResidents.target };
}

/** Proves final residency, foreign inventory stability, and minimum lease. */
export function proveResidentsSnapshot(
  options: Readonly<ProveResidentsOptions>,
): ReadinessResult {
  if (!options.acquired && options.finalResidents.target !== undefined) {
    recordShortenedLeaseIfObserved({
      context: options.context,
      target: options.finalResidents.target,
    });
  }
  const envelope = validateFinalProofEnvelope(options);
  if (!envelope.ok) {
    return envelope;
  }
  const validated = validateResidentTarget({
    target: envelope.target,
    nowMs: options.nowMs,
    minRemainingMs: options.minRemainingMs,
    allowIndefinite: options.allowIndefinite,
    healthCode: options.failureCode,
    leaseCode: options.failureCode,
    contextLabel: options.contextLabel,
  });
  if (!validated.ok) {
    return validated;
  }
  return finalizeVerifiedSnapshot({
    context: options.context,
    target: envelope.target,
    checkedAtMs: options.nowMs,
    residents: options.finalResidents,
    acquired: options.acquired,
  });
}
