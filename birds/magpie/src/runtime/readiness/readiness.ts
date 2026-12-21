import { isIndefiniteLeaseTimestamp } from "../ollama/metadata.ts";
import { READINESS_THRESHOLDS } from "./readiness.constants.ts";
import type {
  EnsureReadyOptions,
  ReadinessContext,
  ReadinessDependencies,
  ReadinessFailureCode,
  ReadinessOllamaAdapter,
  ReadinessPhase,
  ReadinessResult,
  VerifiedResidentSnapshot,
} from "./readiness.types.ts";
import { verifyAbsentTarget } from "./readinessColdLoadHelpers.ts";
import {
  calculateRequiredMemory,
  inspectBaseline,
} from "./readinessPolicyHelpers.ts";
import { flushPendingFailureWarning } from "./readinessLeaseWarningHelpers.ts";
import { verifyPresentTarget } from "./verifyPresentTarget.ts";

export { READINESS_THRESHOLDS };

export type {
  EnsureReadyOptions,
  ReadinessDependencies,
  ReadinessFailureCode,
  ReadinessOllamaAdapter,
  ReadinessPhase,
  ReadinessResult,
  VerifiedResidentSnapshot,
};

/**
 * Returns true when `expiresAt` matches Ollama's evidenced Go zero-time
 * representation (`0001-01-01T00:00:00Z`) for an indefinite lease.
 */
export function isIndefiniteLease(expiresAt: number | string): boolean {
  if (typeof expiresAt === "string") {
    return isIndefiniteLeaseTimestamp(expiresAt);
  }
  return expiresAt === READINESS_THRESHOLDS.indefiniteExpiresAtMs;
}

/**
 * Computes Magpie's required local available memory in bytes for a cold load:
 * `max(24 GiB, installedBytes) + 8 GiB`, throwing `RangeError` on invalid
 * byte counts or unsafe arithmetic.
 */
export function requiredMemory(installedBytes: number): number {
  return calculateRequiredMemory(installedBytes);
}

/**
 * Verifies Magpie's prescribed model installation, configuration, and active
 * residency, admitting safe cold loads only at `launch` and proving warm
 * leases without displacing other clients' models.
 */
export async function ensureReady(
  options: Readonly<EnsureReadyOptions>,
): Promise<ReadinessResult> {
  const baseline = await inspectBaseline({
    dependencies: options.dependencies,
    signal: options.signal,
  });
  if (!baseline.ok) {
    return baseline;
  }
  const context: ReadinessContext = {
    phase: options.phase,
    signal: options.signal,
    previous: options.previous,
    allowRenew: options.allowRenew ?? true,
    dependencies: options.dependencies,
    installedBytes: baseline.installedBytes,
    warnings: [],
    pendingFailureWarning: undefined,
  };
  if (baseline.residents.target === undefined) {
    return await verifyAbsentTarget({
      context,
      initialResidents: baseline.residents,
    });
  }
  const result = await verifyPresentTarget({
    context,
    initialResidents: baseline.residents,
    target: baseline.residents.target,
  });
  if (!result.ok) {
    flushPendingFailureWarning(context);
  }
  return result;
}
