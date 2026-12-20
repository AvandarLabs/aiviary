import {
  isTargetName,
  MAGPIE_MODEL,
  normalizeDigest,
} from "../../model/prescription/prescription.ts";
import type {
  ConfigurationObservation,
  ForeignResidentIdentity,
  InstalledObservation,
  OllamaFailure,
  ResidentsObservation,
  ResidentTargetObservation,
} from "../ollama/metadata.ts";
import type { OllamaClient } from "../ollama/ollama.ts";

const GIB = 2 ** 30;
const EXPECTED_ARCHITECTURE = "inkling2_loop" as const;
const EXPECTED_QUANTIZATION = "nvfp4" as const;
const EXPECTED_RUNNER = "mlx" as const;
const REQUIRED_CAPABILITIES = ["completion", "tools", "thinking"] as const;

/** Fixed memory and lease thresholds enforced by Magpie readiness policy. */
export const READINESS_THRESHOLDS = Object.freeze({
  minFootprintBytes: 24 * GIB,
  memoryHeadroomBytes: 8 * GIB,
  skipRenewMs: 600_000,
  afterAcquireMinRemainingMs: 540_000,
  finalProofMinRemainingMs: 120_000,
  indefiniteExpiresAtMs: Date.parse("0001-01-01T00:00:00Z"),
} as const);

/** Lifecycle phase for a Magpie readiness verification. */
export type ReadinessPhase =
  | "launch"
  | "start"
  | "idle"
  | "request"
  | "complete";

/** Minimal Ollama adapter surface consumed by `ensureReady`. */
export type ReadinessOllamaAdapter = Pick<
  OllamaClient,
  "installed" | "configuration" | "residents" | "acquire"
>;

/** Injected runtime dependencies for `ensureReady`. */
export type ReadinessDependencies = {
  /** Bounded direct Ollama observation adapter. */
  ollama: Readonly<ReadinessOllamaAdapter>;
  /** Millisecond wall-clock reader invoked fresh after every I/O step. */
  now: () => number;
  /** Local available memory reader in bytes (used only on cold launch). */
  availableMemory?: () => number | undefined;
  /** Optional progress callback invoked before a cold load begins. */
  onProgress?: (message: string) => void;
  /** Optional warning callback invoked when chat shortens a longer lease. */
  onWarning?: (message: string) => void;
};

/** Structured reason code for a Magpie readiness policy failure. */
export type ReadinessFailureCode =
  | "ollama-error"
  | "invalid-observation"
  | "invalid-clock"
  | "insufficient-memory"
  | "unknown-memory"
  | "foreign-resident"
  | "absent-during-session"
  | "inventory-changed"
  | "unhealthy-resident"
  | "expired-lease"
  | "unsafe-mixed-renewal"
  | "post-acquire-proof-failed"
  | "final-proof-failed";

/** Verified resident snapshot returned after final proof succeeds. */
export type VerifiedResidentSnapshot = {
  name: string;
  digest: string;
  installedBytes: number;
  size: number;
  sizeVram: number;
  contextLength: number;
  expiresAtMs: number;
  isIndefiniteLease: boolean;
  remainingMs: number | undefined;
  checkedAtMs: number;
  foreignCount: number;
  foreignIdentities: ForeignResidentIdentity[];
  acquired: boolean;
  hasLongerLease: boolean;
  warnings: string[];
  runner?: string;
};

/** Parameters passed to `ensureReady`. */
export type EnsureReadyOptions = {
  phase: ReadinessPhase;
  signal?: AbortSignal;
  previous?: Readonly<VerifiedResidentSnapshot>;
  dependencies: Readonly<ReadinessDependencies>;
};

/** Discriminated result of a Magpie readiness verification. */
export type ReadinessResult =
  | { ok: true; value: VerifiedResidentSnapshot }
  | {
      ok: false;
      code: ReadinessFailureCode;
      failure: OllamaFailure;
      cause?: unknown;
    };

type ReadinessFailureResult = Extract<ReadinessResult, { ok: false }>;

type PolicyFailureOptions = {
  code: ReadinessFailureCode;
  message: string;
  fix: string;
  cause?: unknown;
};

type ReadinessContext = {
  phase: ReadinessPhase;
  signal: AbortSignal | undefined;
  previous: Readonly<VerifiedResidentSnapshot> | undefined;
  dependencies: Readonly<ReadinessDependencies>;
  installedBytes: number;
};

type SnapshotBuildOptions = {
  target: Readonly<ResidentTargetObservation>;
  installedBytes: number;
  checkedAtMs: number;
  residents: Readonly<ResidentsObservation>;
  acquired: boolean;
  previous: Readonly<VerifiedResidentSnapshot> | undefined;
  warnings: readonly string[];
};

type FinalizeSnapshotOptions = {
  context: Readonly<ReadinessContext>;
  target: Readonly<ResidentTargetObservation>;
  checkedAtMs: number;
  residents: Readonly<ResidentsObservation>;
  acquired: boolean;
  observedTargets: ReadonlyArray<Readonly<ResidentTargetObservation>>;
};

type TargetValidationOptions = {
  target: Readonly<ResidentTargetObservation>;
  nowMs: number;
  minRemainingMs: number;
  allowIndefinite: boolean;
  healthCode: ReadinessFailureCode;
  leaseCode: ReadinessFailureCode;
  contextLabel: string;
};

type ValidatedLease =
  | { ok: true; isIndefinite: true; remainingMs: undefined }
  | { ok: true; isIndefinite: false; remainingMs: number }
  | ReadinessFailureResult;

type BaselineInspection =
  | {
      ok: true;
      installedBytes: number;
      residents: ResidentsObservation;
    }
  | ReadinessFailureResult;

type ResidentsWithClock =
  | { ok: true; residents: ResidentsObservation; nowMs: number }
  | ReadinessFailureResult;

type ProveResidentsOptions = {
  context: Readonly<ReadinessContext>;
  finalResidents: Readonly<ResidentsObservation>;
  expectedForeign: ReadonlyArray<Readonly<ForeignResidentIdentity>>;
  nowMs: number;
  minRemainingMs: number;
  allowIndefinite: boolean;
  acquired: boolean;
  failureCode: ReadinessFailureCode;
  contextLabel: string;
  priorTargets: ReadonlyArray<Readonly<ResidentTargetObservation>>;
};

type RenewWarmTargetOptions = {
  context: Readonly<ReadinessContext>;
  initialResidents: Readonly<ResidentsObservation>;
  initialTarget: Readonly<ResidentTargetObservation>;
  initialRemainingMs: number;
};

type ContinueWarmRenewalOptions = {
  context: Readonly<ReadinessContext>;
  initialTarget: Readonly<ResidentTargetObservation>;
  recheckResidents: Readonly<ResidentsObservation>;
  recheckNowMs: number;
};

/** Normalizes an abort reason into an `Error` instance for propagation. */
function _toAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const abortError = new Error("Readiness check aborted.", { cause: reason });
  abortError.name = "AbortError";
  return abortError;
}

/** Throws an `Error` when `signal` has already been aborted. */
function _throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw _toAbortError(signal.reason);
  }
}

/** Formats a byte count in GiB with one decimal place for diagnostics. */
function _formatGiB(bytes: number): string {
  return `${(bytes / GIB).toFixed(1)} GiB`;
}

/** Builds a typed policy failure compatible with `BirdModelReadiness`. */
function _buildPolicyFailure(
  options: Readonly<PolicyFailureOptions>,
): ReadinessFailureResult {
  const failure: OllamaFailure = {
    available: false,
    message: options.message,
    fix: options.fix,
  };
  return options.cause === undefined
    ? { ok: false, code: options.code, failure }
    : { ok: false, code: options.code, failure, cause: options.cause };
}

/** Wraps an adapter failure in a `ReadinessFailureResult`. */
function _wrapAdapterFailure(options: {
  failure: Readonly<OllamaFailure>;
  cause?: unknown;
}): ReadinessFailureResult {
  const failure: OllamaFailure = {
    available: false,
    message: options.failure.message,
    fix: options.failure.fix,
  };
  return options.cause === undefined
    ? { ok: false, code: "ollama-error", failure }
    : { ok: false, code: "ollama-error", failure, cause: options.cause };
}

/**
 * Returns true when `expiresAtMs` matches Ollama's evidenced Go zero-time
 * representation (`0001-01-01T00:00:00Z`) for an indefinite lease.
 */
export function isIndefiniteLease(expiresAtMs: number): boolean {
  return expiresAtMs === READINESS_THRESHOLDS.indefiniteExpiresAtMs;
}

/**
 * Computes Magpie's required local available memory in bytes for a cold load:
 * `max(24 GiB, installedBytes) + 8 GiB`.
 *
 * Throws a `RangeError` if `installedBytes` is not a positive safe integer or
 * if the sum exceeds `Number.MAX_SAFE_INTEGER`.
 */
export function requiredMemory(installedBytes: number): number {
  if (!Number.isSafeInteger(installedBytes) || installedBytes <= 0) {
    throw new RangeError(
      "installedBytes must be a positive safe integer byte count.",
    );
  }
  const footprintBytes = Math.max(
    READINESS_THRESHOLDS.minFootprintBytes,
    installedBytes,
  );
  const totalBytes = footprintBytes + READINESS_THRESHOLDS.memoryHeadroomBytes;
  if (!Number.isSafeInteger(totalBytes)) {
    throw new RangeError(
      "Required memory calculation exceeded Number.MAX_SAFE_INTEGER.",
    );
  }
  return totalBytes;
}

/** Reads a finite safe integer millisecond clock value, or fails closed. */
function _readNowMsResult(
  now: () => number,
): { ok: true; value: number } | ReadinessFailureResult {
  const value = now();
  if (!Number.isSafeInteger(value)) {
    return _buildPolicyFailure({
      code: "invalid-clock",
      message: "Readiness clock returned a non-finite or unsafe timestamp.",
      fix: "Check the local system clock and `ollama ps`, then relaunch Magpie.",
    });
  }
  return { ok: true, value };
}

/** Copies foreign resident identities so callers own a mutable array. */
function _cloneForeignIdentities(
  identities: ReadonlyArray<Readonly<ForeignResidentIdentity>>,
): ForeignResidentIdentity[] {
  return identities.map((identity) => {
    return { name: identity.name, digest: identity.digest };
  });
}

/** Returns true when two sorted foreign identity arrays are identical. */
function _areSameForeignInventories(options: {
  left: ReadonlyArray<Readonly<ForeignResidentIdentity>>;
  right: ReadonlyArray<Readonly<ForeignResidentIdentity>>;
}): boolean {
  if (options.left.length !== options.right.length) {
    return false;
  }
  return options.left.every((entry, index) => {
    const other = options.right[index];
    return (
      other !== undefined &&
      entry.name === other.name &&
      entry.digest === other.digest
    );
  });
}

/** Validates defensive invariants on an installed model observation. */
function _validateInstalledObservation(
  installed: Readonly<InstalledObservation>,
): ReadinessFailureResult | undefined {
  if (
    !isTargetName(installed.name) ||
    installed.digest !== MAGPIE_MODEL.digest ||
    !Number.isSafeInteger(installed.installedBytes) ||
    installed.installedBytes <= 0
  ) {
    return _buildPolicyFailure({
      code: "invalid-observation",
      message: `Ollama returned an invalid installed observation for ${MAGPIE_MODEL.id} at ${MAGPIE_MODEL.origin}.`,
      fix: `Check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
  }
  return undefined;
}

/** Validates defensive invariants on a `/api/show` observation. */
function _validateConfigurationObservation(
  configuration: Readonly<ConfigurationObservation>,
): ReadinessFailureResult | undefined {
  const hasCapabilities = REQUIRED_CAPABILITIES.every((capability) => {
    return configuration.capabilities.includes(capability);
  });
  const isValid =
    configuration.architecture === EXPECTED_ARCHITECTURE &&
    configuration.family === EXPECTED_ARCHITECTURE &&
    configuration.quantizationLevel === EXPECTED_QUANTIZATION &&
    configuration.runner === EXPECTED_RUNNER &&
    configuration.thinkingDefault === MAGPIE_MODEL.thinking &&
    configuration.configuredContextLength === MAGPIE_MODEL.contextWindow &&
    hasCapabilities;
  if (!isValid) {
    return _buildPolicyFailure({
      code: "invalid-observation",
      message: `Ollama configuration for ${MAGPIE_MODEL.id} at ${MAGPIE_MODEL.origin} does not match Magpie's prescribed build.`,
      fix: `Check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
  }
  return undefined;
}

/** Validates defensive foreign count consistency on a residents snapshot. */
function _validateResidentsStructure(
  residents: Readonly<ResidentsObservation>,
): ReadinessFailureResult | undefined {
  if (
    !Number.isSafeInteger(residents.foreignCount) ||
    residents.foreignCount < 0 ||
    residents.foreignCount !== residents.foreignIdentities.length
  ) {
    return _buildPolicyFailure({
      code: "invalid-observation",
      message: `Ollama returned an inconsistent resident inventory at ${MAGPIE_MODEL.origin}.`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  return undefined;
}

/** Reads `GET /api/ps` and validates resident inventory invariants. */
async function _readValidatedResidents(options: {
  dependencies: Readonly<ReadinessDependencies>;
  signal: AbortSignal | undefined;
}): Promise<
  { ok: true; value: ResidentsObservation } | ReadinessFailureResult
> {
  _throwIfAborted(options.signal);
  const result = await options.dependencies.ollama.residents(options.signal);
  _throwIfAborted(options.signal);
  if (!result.ok) {
    return _wrapAdapterFailure(result);
  }
  const structureError = _validateResidentsStructure(result.value);
  return structureError ?? { ok: true, value: result.value };
}

/** Reads `GET /api/ps` and captures a fresh wall-clock timestamp after I/O. */
async function _readResidentsWithClock(options: {
  dependencies: Readonly<ReadinessDependencies>;
  signal: AbortSignal | undefined;
}): Promise<ResidentsWithClock> {
  const residentsResult = await _readValidatedResidents(options);
  if (!residentsResult.ok) {
    return residentsResult;
  }
  const nowResult = _readNowMsResult(options.dependencies.now);
  if (!nowResult.ok) {
    return nowResult;
  }
  return { ok: true, residents: residentsResult.value, nowMs: nowResult.value };
}

/** Computes required memory safely, returning a policy failure on overflow. */
function _computeRequiredMemorySafe(
  installedBytes: number,
): { ok: true; value: number } | ReadinessFailureResult {
  try {
    return { ok: true, value: requiredMemory(installedBytes) };
  } catch (error: unknown) {
    return _buildPolicyFailure({
      code: "invalid-observation",
      message: `Installed model size (${installedBytes} bytes) cannot be admitted safely for ${MAGPIE_MODEL.id}.`,
      fix: `Check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
      cause: error,
    });
  }
}

/** Reads and validates local available memory against `requiredBytes`. */
function _checkAvailableMemory(options: {
  availableMemory: (() => number | undefined) | undefined;
  requiredBytes: number;
  stepLabel: string;
}): ReadinessFailureResult | undefined {
  const reading = options.availableMemory?.();
  if (reading === undefined || !Number.isSafeInteger(reading) || reading < 0) {
    return _buildPolicyFailure({
      code: "unknown-memory",
      message: `Cannot cold-load ${MAGPIE_MODEL.id} (${options.stepLabel}): available memory reading is unavailable (required ${options.requiredBytes} bytes / ${_formatGiB(options.requiredBytes)}).`,
      fix: "Check `ollama ps`, free local memory or wait for other work to finish, then relaunch Magpie.",
    });
  }
  if (reading < options.requiredBytes) {
    return _buildPolicyFailure({
      code: "insufficient-memory",
      message: `Cannot cold-load ${MAGPIE_MODEL.id} (${options.stepLabel}): observed ${reading} bytes (${_formatGiB(reading)}) available, required at least ${options.requiredBytes} bytes (${_formatGiB(options.requiredBytes)}).`,
      fix: "Check `ollama ps`, free local memory or wait for other work to finish, then relaunch Magpie.",
    });
  }
  return undefined;
}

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

type LongerLeaseFlagOptions = {
  indefinite: boolean;
  remainingMs: number | undefined;
  expiresAtMs: number;
  acquired: boolean;
  previous: Readonly<VerifiedResidentSnapshot> | undefined;
};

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

/** Returns a warning when `complete` sees chat shortened a longer lease. */
function _buildShortenedLeaseWarning(options: {
  context: Readonly<ReadinessContext>;
  observedTargets: ReadonlyArray<Readonly<ResidentTargetObservation>>;
  acquired: boolean;
}): string | undefined {
  const { phase, previous } = options.context;
  if (
    phase !== "complete" ||
    previous === undefined ||
    !_hadLongerOrIndefiniteLease(previous)
  ) {
    return undefined;
  }
  const wasShortened = options.observedTargets.some((target) => {
    const indefinite = isIndefiniteLease(target.expiresAtMs);
    if (previous.isIndefiniteLease) {
      return !indefinite;
    }
    return !indefinite && target.expiresAtMs < previous.expiresAtMs;
  });
  if (!wasShortened) {
    return undefined;
  }
  const renewalSuffix = options.acquired
    ? " Magpie renewed it with a finite 10m lease."
    : "";
  if (previous.isIndefiniteLease) {
    return `Chat shortened a previously indefinite lease for ${MAGPIE_MODEL.id} to a finite lease.${renewalSuffix}`;
  }
  return `Chat shortened a previously longer lease for ${MAGPIE_MODEL.id}.${renewalSuffix}`;
}

/** Builds a mutable `VerifiedResidentSnapshot` from validated observations. */
function _createVerifiedSnapshot(
  options: Readonly<SnapshotBuildOptions>,
): VerifiedResidentSnapshot {
  const { target, checkedAtMs } = options;
  const indefinite = isIndefiniteLease(target.expiresAtMs);
  const remainingMs = indefinite ? undefined : target.expiresAtMs - checkedAtMs;
  const snapshot: VerifiedResidentSnapshot = {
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
    foreignIdentities: _cloneForeignIdentities(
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
    warnings: [...options.warnings],
  };
  if (target.runner !== undefined) {
    snapshot.runner = target.runner;
  }
  return snapshot;
}

/** Emits any shortened-lease warning and builds the final ready result. */
function _finalizeVerifiedSnapshot(
  options: Readonly<FinalizeSnapshotOptions>,
): ReadinessResult {
  _throwIfAborted(options.context.signal);
  const warning = _buildShortenedLeaseWarning({
    context: options.context,
    observedTargets: options.observedTargets,
    acquired: options.acquired,
  });
  const warnings = warning === undefined ? [] : [warning];
  if (warning !== undefined) {
    options.context.dependencies.onWarning?.(warning);
  }
  return {
    ok: true,
    value: _createVerifiedSnapshot({
      target: options.target,
      installedBytes: options.context.installedBytes,
      checkedAtMs: options.checkedAtMs,
      residents: options.residents,
      acquired: options.acquired,
      previous: options.context.previous,
      warnings,
    }),
  };
}

/** Validates target name and pinned SHA-256 digest without raw echoes. */
function _validateTargetIdentity(options: {
  target: Readonly<ResidentTargetObservation>;
  code: ReadinessFailureCode;
  contextLabel: string;
}): ReadinessFailureResult | undefined {
  const { target, code, contextLabel } = options;
  if (!isTargetName(target.name)) {
    return _buildPolicyFailure({
      code,
      message: `Resident target name during ${contextLabel} does not match ${MAGPIE_MODEL.id}.`,
      fix: `Check \`ollama ps\`, \`ollama --version\`, and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
  }
  if (target.digest !== MAGPIE_MODEL.digest) {
    const safeObserved = normalizeDigest(target.digest) ?? "unrecognized";
    return _buildPolicyFailure({
      code,
      message: `Resident digest for ${MAGPIE_MODEL.id} during ${contextLabel} is ${safeObserved}, expected ${MAGPIE_MODEL.digest}.`,
      fix: `Check \`ollama ps\`, \`ollama --version\`, and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
  }
  return undefined;
}

/** Validates active context window, MLX runner, and full GPU residency. */
function _validateTargetResources(options: {
  target: Readonly<ResidentTargetObservation>;
  code: ReadinessFailureCode;
  contextLabel: string;
}): ReadinessFailureResult | undefined {
  const { target, code, contextLabel } = options;
  if (
    !Number.isSafeInteger(target.contextLength) ||
    target.contextLength !== MAGPIE_MODEL.contextWindow
  ) {
    return _buildPolicyFailure({
      code,
      message: `Resident ${MAGPIE_MODEL.id} during ${contextLabel} has active context_length ${target.contextLength} tokens, required ${MAGPIE_MODEL.contextWindow} tokens.`,
      fix: `Check \`ollama ps\` and \`ollama show ${MAGPIE_MODEL.id}\`, wait for the resident to expire or other work to finish, then relaunch Magpie.`,
    });
  }
  if (target.runner !== undefined && target.runner !== EXPECTED_RUNNER) {
    return _buildPolicyFailure({
      code,
      message: `Resident ${MAGPIE_MODEL.id} during ${contextLabel} is not using the required ${EXPECTED_RUNNER} runner.`,
      fix: `Check \`ollama ps\`, \`ollama --version\`, and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
  }
  if (
    !Number.isSafeInteger(target.size) ||
    target.size <= 0 ||
    !Number.isSafeInteger(target.sizeVram) ||
    target.sizeVram !== target.size
  ) {
    return _buildPolicyFailure({
      code,
      message: `Resident ${MAGPIE_MODEL.id} during ${contextLabel} does not have full GPU residency (observed size_vram ${target.sizeVram} bytes of ${target.size} bytes, required size_vram === size > 0).`,
      fix: "Check `ollama ps`, free memory or wait for other work to finish, then relaunch Magpie.",
    });
  }
  return undefined;
}

/** Validates target expiry against `nowMs` and required minimum lease. */
function _validateTargetLease(
  options: Readonly<TargetValidationOptions>,
): ValidatedLease {
  const { target, nowMs, minRemainingMs, allowIndefinite, leaseCode } = options;
  if (!Number.isSafeInteger(target.expiresAtMs)) {
    return _buildPolicyFailure({
      code: leaseCode,
      message: `Resident ${MAGPIE_MODEL.id} during ${options.contextLabel} has an invalid expiry timestamp.`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  if (isIndefiniteLease(target.expiresAtMs)) {
    return allowIndefinite
      ? { ok: true, isIndefinite: true, remainingMs: undefined }
      : _buildPolicyFailure({
          code: leaseCode,
          message: `Resident ${MAGPIE_MODEL.id} during ${options.contextLabel} did not receive a finite lease (required at least ${minRemainingMs} ms remaining).`,
          fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
        });
  }
  const remainingMs = target.expiresAtMs - nowMs;
  if (!Number.isSafeInteger(remainingMs)) {
    return _buildPolicyFailure({
      code: leaseCode,
      message: `Resident ${MAGPIE_MODEL.id} during ${options.contextLabel} has an invalid expiry timestamp.`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  if (remainingMs <= 0) {
    return _buildPolicyFailure({
      code: leaseCode,
      message: `Resident ${MAGPIE_MODEL.id} during ${options.contextLabel} has an expired lease (observed ${remainingMs} ms remaining, required > 0 ms).`,
      fix: "Check `ollama ps`, wait for the model to finish unloading or other work to finish, then relaunch Magpie.",
    });
  }
  if (remainingMs < minRemainingMs) {
    return _buildPolicyFailure({
      code: leaseCode,
      message: `Resident ${MAGPIE_MODEL.id} during ${options.contextLabel} has insufficient lease remaining (observed ${remainingMs} ms, required at least ${minRemainingMs} ms).`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  return { ok: true, isIndefinite: false, remainingMs };
}

/** Validates identity, GPU/context/runner health, and lease on a resident. */
function _validateResidentTarget(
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
function _validateFinalProofEnvelope(
  options: Readonly<ProveResidentsOptions>,
): { ok: true; target: ResidentTargetObservation } | ReadinessFailureResult {
  const { finalResidents, expectedForeign, failureCode, contextLabel } =
    options;
  const sameForeign = _areSameForeignInventories({
    left: expectedForeign,
    right: finalResidents.foreignIdentities,
  });
  if (!sameForeign) {
    return _buildPolicyFailure({
      code: failureCode,
      message: `Ollama foreign resident identities changed during ${contextLabel} (observed ${finalResidents.foreignCount} foreign model(s), expected ${expectedForeign.length}).`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  if (finalResidents.target === undefined) {
    return _buildPolicyFailure({
      code: failureCode,
      message: `${MAGPIE_MODEL.id} was not resident in GET /api/ps during ${contextLabel} (observed 0 targets, required 1).`,
      fix: "Check `ollama ps`, wait for other work to finish or free memory, then relaunch Magpie.",
    });
  }
  return { ok: true, target: finalResidents.target };
}

/** Proves final residency, foreign inventory stability, and minimum lease. */
function _proveResidentsSnapshot(
  options: Readonly<ProveResidentsOptions>,
): ReadinessResult {
  const envelope = _validateFinalProofEnvelope(options);
  if (!envelope.ok) {
    return envelope;
  }
  const validated = _validateResidentTarget({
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
  const observedTargets = options.acquired
    ? options.priorTargets
    : [...options.priorTargets, envelope.target];
  return _finalizeVerifiedSnapshot({
    context: options.context,
    target: envelope.target,
    checkedAtMs: options.nowMs,
    residents: options.finalResidents,
    acquired: options.acquired,
    observedTargets,
  });
}

/** Runs `acquire` and proves residency from a fresh `GET /api/ps` snapshot. */
async function _acquireAndProve(options: {
  context: Readonly<ReadinessContext>;
  expectedForeign: ReadonlyArray<Readonly<ForeignResidentIdentity>>;
  priorTargets: ReadonlyArray<Readonly<ResidentTargetObservation>>;
}): Promise<ReadinessResult> {
  const { dependencies, signal } = options.context;
  _throwIfAborted(signal);
  const acquireResult = await dependencies.ollama.acquire(signal);
  _throwIfAborted(signal);
  if (!acquireResult.ok) {
    return _wrapAdapterFailure(acquireResult);
  }
  if (
    !acquireResult.value.done ||
    acquireResult.value.doneReason !== "load" ||
    !isTargetName(acquireResult.value.model)
  ) {
    return _buildPolicyFailure({
      code: "invalid-observation",
      message: `Ollama returned an invalid preload completion for ${MAGPIE_MODEL.id}.`,
      fix: `Check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
  }
  const finalState = await _readResidentsWithClock({ dependencies, signal });
  if (!finalState.ok) {
    return finalState;
  }
  return _proveResidentsSnapshot({
    context: options.context,
    finalResidents: finalState.residents,
    expectedForeign: options.expectedForeign,
    nowMs: finalState.nowMs,
    minRemainingMs: READINESS_THRESHOLDS.afterAcquireMinRemainingMs,
    allowIndefinite: false,
    acquired: true,
    failureCode: "post-acquire-proof-failed",
    contextLabel: "post-acquire proof",
    priorTargets: options.priorTargets,
  });
}

/** Verifies the second empty resident list and memory check before load. */
async function _recheckColdAdmission(options: {
  context: Readonly<ReadinessContext>;
  requiredBytes: number;
}): Promise<ReadinessFailureResult | undefined> {
  const { dependencies, signal } = options.context;
  const recheckResult = await _readValidatedResidents({ dependencies, signal });
  if (!recheckResult.ok) {
    return recheckResult;
  }
  if (
    recheckResult.value.target !== undefined ||
    recheckResult.value.foreignCount > 0
  ) {
    return _buildPolicyFailure({
      code: "inventory-changed",
      message: `Ollama resident inventory changed before cold-loading ${MAGPIE_MODEL.id} (expected empty resident list).`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  _throwIfAborted(signal);
  return _checkAvailableMemory({
    availableMemory: dependencies.availableMemory,
    requiredBytes: options.requiredBytes,
    stepLabel: "pre-load recheck",
  });
}

/** Admits and executes a cold load during `launch` after double checks. */
async function _admitColdLoad(
  context: Readonly<ReadinessContext>,
): Promise<ReadinessResult> {
  const requiredResult = _computeRequiredMemorySafe(context.installedBytes);
  if (!requiredResult.ok) {
    return requiredResult;
  }
  _throwIfAborted(context.signal);
  const firstMemoryError = _checkAvailableMemory({
    availableMemory: context.dependencies.availableMemory,
    requiredBytes: requiredResult.value,
    stepLabel: "initial check",
  });
  if (firstMemoryError !== undefined) {
    return firstMemoryError;
  }
  const recheckError = await _recheckColdAdmission({
    context,
    requiredBytes: requiredResult.value,
  });
  if (recheckError !== undefined) {
    return recheckError;
  }
  _throwIfAborted(context.signal);
  context.dependencies.onProgress?.(
    `Loading ${MAGPIE_MODEL.id} into Ollama...`,
  );
  return await _acquireAndProve({
    context,
    expectedForeign: [],
    priorTargets: [],
  });
}

/** Handles an absent target according to phase and foreign residency. */
async function _handleAbsentTarget(options: {
  context: Readonly<ReadinessContext>;
  initialResidents: Readonly<ResidentsObservation>;
}): Promise<ReadinessResult> {
  if (options.context.phase !== "launch") {
    return _buildPolicyFailure({
      code: "absent-during-session",
      message: `${MAGPIE_MODEL.id} is not resident in Ollama during the ${options.context.phase} check (observed 0 targets, required 1).`,
      fix: "Check `ollama ps`, wait for other work to finish if needed, then relaunch Magpie.",
    });
  }
  if (options.initialResidents.foreignCount > 0) {
    return _buildPolicyFailure({
      code: "foreign-resident",
      message: `Cannot cold-load ${MAGPIE_MODEL.id} while ${options.initialResidents.foreignCount} other model(s) are loaded in Ollama (required 0 foreign residents).`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  return await _admitColdLoad(options.context);
}

/** Verifies fresh PS without acquiring for a long-lived or indefinite lease. */
async function _verifyWarmWithoutAcquire(options: {
  context: Readonly<ReadinessContext>;
  initialResidents: Readonly<ResidentsObservation>;
  initialTarget: Readonly<ResidentTargetObservation>;
}): Promise<ReadinessResult> {
  const { context, initialResidents, initialTarget } = options;
  const finalState = await _readResidentsWithClock({
    dependencies: context.dependencies,
    signal: context.signal,
  });
  if (!finalState.ok) {
    return finalState;
  }
  return _proveResidentsSnapshot({
    context,
    finalResidents: finalState.residents,
    expectedForeign: initialResidents.foreignIdentities,
    nowMs: finalState.nowMs,
    minRemainingMs: READINESS_THRESHOLDS.finalProofMinRemainingMs,
    allowIndefinite: true,
    acquired: false,
    failureCode: "final-proof-failed",
    contextLabel: "warm final proof",
    priorTargets: [initialTarget],
  });
}

/** Validates solo presence and health on the pre-renewal recheck snapshot. */
function _validatePreRenewalRecheck(options: {
  recheckResidents: Readonly<ResidentsObservation>;
  recheckNowMs: number;
}):
  | {
      ok: true;
      target: ResidentTargetObservation;
      lease: Extract<ValidatedLease, { ok: true }>;
    }
  | ReadinessFailureResult {
  const { recheckResidents, recheckNowMs } = options;
  if (recheckResidents.foreignCount > 0) {
    return _buildPolicyFailure({
      code: "unsafe-mixed-renewal",
      message: `Cannot safely renew ${MAGPIE_MODEL.id}: ${recheckResidents.foreignCount} other model(s) appeared before renewal.`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  if (recheckResidents.target === undefined) {
    return _buildPolicyFailure({
      code: "inventory-changed",
      message: `${MAGPIE_MODEL.id} disappeared from GET /api/ps before renewal could run.`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  const lease = _validateResidentTarget({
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
  options: Readonly<ContinueWarmRenewalOptions>,
): Promise<ReadinessResult> {
  const { context, initialTarget, recheckResidents, recheckNowMs } = options;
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
    return _finalizeVerifiedSnapshot({
      context,
      target,
      checkedAtMs: recheckNowMs,
      residents: recheckResidents,
      acquired: false,
      observedTargets: [initialTarget, target],
    });
  }
  return await _acquireAndProve({
    context,
    expectedForeign: [],
    priorTargets: [initialTarget, target],
  });
}

/** Validates pre-renewal PS recheck and executes renewal when safe. */
async function _renewWarmTarget(
  options: Readonly<RenewWarmTargetOptions>,
): Promise<ReadinessResult> {
  const { context, initialResidents, initialTarget, initialRemainingMs } =
    options;
  if (initialResidents.foreignCount > 0) {
    return _buildPolicyFailure({
      code: "unsafe-mixed-renewal",
      message: `Cannot safely renew ${MAGPIE_MODEL.id} (observed ${initialRemainingMs} ms remaining, required at least ${READINESS_THRESHOLDS.skipRenewMs} ms to skip renewal) while ${initialResidents.foreignCount} other model(s) are loaded.`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  const recheckState = await _readResidentsWithClock({
    dependencies: context.dependencies,
    signal: context.signal,
  });
  if (!recheckState.ok) {
    return recheckState;
  }
  return await _continueWarmRenewal({
    context,
    initialTarget,
    recheckResidents: recheckState.residents,
    recheckNowMs: recheckState.nowMs,
  });
}

/** Handles an already-present target resident in place. */
async function _handlePresentTarget(options: {
  context: Readonly<ReadinessContext>;
  initialResidents: Readonly<ResidentsObservation>;
  target: Readonly<ResidentTargetObservation>;
}): Promise<ReadinessResult> {
  const { context, initialResidents, target } = options;
  const initialNowResult = _readNowMsResult(context.dependencies.now);
  if (!initialNowResult.ok) {
    return initialNowResult;
  }
  const initialLease = _validateResidentTarget({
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
  if (
    initialLease.isIndefinite ||
    initialLease.remainingMs >= READINESS_THRESHOLDS.skipRenewMs
  ) {
    return await _verifyWarmWithoutAcquire({
      context,
      initialResidents,
      initialTarget: target,
    });
  }
  return await _renewWarmTarget({
    context,
    initialResidents,
    initialTarget: target,
    initialRemainingMs: initialLease.remainingMs,
  });
}

/** Runs mandatory `installed`, `configuration`, and `residents` checks. */
async function _inspectBaseline(options: {
  dependencies: Readonly<ReadinessDependencies>;
  signal: AbortSignal | undefined;
}): Promise<BaselineInspection> {
  const { dependencies, signal } = options;
  _throwIfAborted(signal);
  const installedResult = await dependencies.ollama.installed(signal);
  _throwIfAborted(signal);
  if (!installedResult.ok) {
    return _wrapAdapterFailure(installedResult);
  }
  const installedError = _validateInstalledObservation(installedResult.value);
  if (installedError !== undefined) {
    return installedError;
  }
  _throwIfAborted(signal);
  const configurationResult = await dependencies.ollama.configuration(signal);
  _throwIfAborted(signal);
  if (!configurationResult.ok) {
    return _wrapAdapterFailure(configurationResult);
  }
  const configError = _validateConfigurationObservation(
    configurationResult.value,
  );
  if (configError !== undefined) {
    return configError;
  }
  const residentsResult = await _readValidatedResidents({
    dependencies,
    signal,
  });
  if (!residentsResult.ok) {
    return residentsResult;
  }
  return {
    ok: true,
    installedBytes: installedResult.value.installedBytes,
    residents: residentsResult.value,
  };
}

/**
 * Verifies Magpie's prescribed model installation, configuration, and active
 * residency, admitting safe cold loads only at `launch` and proving warm
 * leases without displacing other clients' models.
 */
export async function ensureReady(
  options: Readonly<EnsureReadyOptions>,
): Promise<ReadinessResult> {
  const baseline = await _inspectBaseline({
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
    dependencies: options.dependencies,
    installedBytes: baseline.installedBytes,
  };
  if (baseline.residents.target === undefined) {
    return await _handleAbsentTarget({
      context,
      initialResidents: baseline.residents,
    });
  }
  return await _handlePresentTarget({
    context,
    initialResidents: baseline.residents,
    target: baseline.residents.target,
  });
}
