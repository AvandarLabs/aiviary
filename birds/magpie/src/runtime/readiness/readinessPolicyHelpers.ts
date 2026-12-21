import {
  isTargetName,
  MAGPIE_MODEL,
  MAGPIE_PRESCRIBED_BUILD,
} from "../../model/prescription/prescription.ts";
import type {
  ConfigurationObservation,
  ForeignResidentIdentity,
  InstalledObservation,
  OllamaFailure,
  ResidentsObservation,
} from "../ollama/metadata.ts";
import {
  READINESS_GIB_BYTES,
  READINESS_THRESHOLDS,
} from "./readiness.constants.ts";
import type {
  BaselineInspection,
  PolicyFailureOptions,
  ReadinessDependencies,
  ReadinessFailureResult,
  ResidentsWithClock,
} from "./readiness.types.ts";

/** Normalizes an abort reason into an `Error` instance for propagation. */
function _toAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const abortError = new Error("Readiness check aborted.", { cause: reason });
  abortError.name = "AbortError";
  return abortError;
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
    return buildPolicyFailure({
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
  const hasCapabilities = MAGPIE_PRESCRIBED_BUILD.requiredCapabilities.every(
    (capability) => {
      return configuration.capabilities.includes(capability);
    },
  );
  const isValid =
    configuration.architecture === MAGPIE_PRESCRIBED_BUILD.architecture &&
    configuration.family === MAGPIE_PRESCRIBED_BUILD.architecture &&
    configuration.quantizationLevel ===
      MAGPIE_PRESCRIBED_BUILD.quantizationLevel &&
    configuration.runner === MAGPIE_PRESCRIBED_BUILD.runner &&
    configuration.thinkingDefault === MAGPIE_MODEL.thinking &&
    configuration.configuredContextLength === MAGPIE_MODEL.contextWindow &&
    hasCapabilities;
  if (!isValid) {
    return buildPolicyFailure({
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
    return buildPolicyFailure({
      code: "invalid-observation",
      message: `Ollama returned an inconsistent resident inventory at ${MAGPIE_MODEL.origin}.`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  return undefined;
}

/** Throws an `Error` when `signal` has already been aborted. */
export function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw _toAbortError(signal.reason);
  }
}

/** Formats a byte count in GiB with one decimal place for diagnostics. */
export function formatGiB(bytes: number): string {
  return `${(bytes / READINESS_GIB_BYTES).toFixed(1)} GiB`;
}

/** Builds a typed policy failure compatible with `BirdModelReadiness`. */
export function buildPolicyFailure(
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
export function wrapAdapterFailure(
  options: Readonly<{
    failure: Readonly<OllamaFailure>;
    cause?: unknown;
  }>,
): ReadinessFailureResult {
  const failure: OllamaFailure = {
    available: false,
    message: options.failure.message,
    fix: options.failure.fix,
  };
  return options.cause === undefined
    ? { ok: false, code: "ollama-error", failure }
    : { ok: false, code: "ollama-error", failure, cause: options.cause };
}

/** Computes cold-load memory floor: `max(24 GiB, installedBytes) + 8 GiB`. */
export function calculateRequiredMemory(installedBytes: number): number {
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
export function readNowMsResult(
  now: () => number,
): { ok: true; value: number } | ReadinessFailureResult {
  const value = now();
  if (!Number.isSafeInteger(value)) {
    return buildPolicyFailure({
      code: "invalid-clock",
      message: "Readiness clock returned a non-finite or unsafe timestamp.",
      fix: "Check the local system clock and `ollama ps`, then relaunch Magpie.",
    });
  }
  return { ok: true, value };
}

/** Copies foreign resident identities so callers own a mutable array. */
export function cloneForeignIdentities(
  identities: ReadonlyArray<Readonly<ForeignResidentIdentity>>,
): ForeignResidentIdentity[] {
  return identities.map((identity) => {
    return { name: identity.name, digest: identity.digest };
  });
}

/** Returns true when two sorted foreign identity arrays are identical. */
export function areSameForeignInventories(
  options: Readonly<{
    left: ReadonlyArray<Readonly<ForeignResidentIdentity>>;
    right: ReadonlyArray<Readonly<ForeignResidentIdentity>>;
  }>,
): boolean {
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

/** Builds a policy failure when renewal is unsafe alongside foreign models. */
export function buildUnsafeMixedRenewalFailure(
  options: Readonly<{
    foreignCount: number;
    initialRemainingMs: number;
  }>,
): ReadinessFailureResult {
  return buildPolicyFailure({
    code: "unsafe-mixed-renewal",
    message: `Cannot safely renew ${MAGPIE_MODEL.id} (observed ${options.initialRemainingMs} ms remaining, required at least ${READINESS_THRESHOLDS.skipRenewMs} ms to skip renewal) while ${options.foreignCount} other model(s) are loaded.`,
    fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
  });
}

/** Reads `GET /api/ps` and validates resident inventory invariants. */
export async function readValidatedResidents(
  options: Readonly<{
    dependencies: Readonly<ReadinessDependencies>;
    signal: AbortSignal | undefined;
  }>,
): Promise<{ ok: true; value: ResidentsObservation } | ReadinessFailureResult> {
  throwIfAborted(options.signal);
  const result = await options.dependencies.ollama.residents(options.signal);
  throwIfAborted(options.signal);
  if (!result.ok) {
    return wrapAdapterFailure(result);
  }
  const structureError = _validateResidentsStructure(result.value);
  return structureError ?? { ok: true, value: result.value };
}

/** Reads `GET /api/ps` and captures a fresh wall-clock timestamp after I/O. */
export async function readResidentsWithClock(
  options: Readonly<{
    dependencies: Readonly<ReadinessDependencies>;
    signal: AbortSignal | undefined;
  }>,
): Promise<ResidentsWithClock> {
  const residentsResult = await readValidatedResidents(options);
  if (!residentsResult.ok) {
    return residentsResult;
  }
  const nowResult = readNowMsResult(options.dependencies.now);
  if (!nowResult.ok) {
    return nowResult;
  }
  return { ok: true, residents: residentsResult.value, nowMs: nowResult.value };
}

/** Runs mandatory `installed`, `configuration`, and `residents` checks. */
export async function inspectBaseline(
  options: Readonly<{
    dependencies: Readonly<ReadinessDependencies>;
    signal: AbortSignal | undefined;
  }>,
): Promise<BaselineInspection> {
  const { dependencies, signal } = options;
  throwIfAborted(signal);
  const installedResult = await dependencies.ollama.installed(signal);
  throwIfAborted(signal);
  if (!installedResult.ok) {
    return wrapAdapterFailure(installedResult);
  }
  const installedError = _validateInstalledObservation(installedResult.value);
  if (installedError !== undefined) {
    return installedError;
  }
  throwIfAborted(signal);
  const configurationResult = await dependencies.ollama.configuration(signal);
  throwIfAborted(signal);
  if (!configurationResult.ok) {
    return wrapAdapterFailure(configurationResult);
  }
  const configError = _validateConfigurationObservation(
    configurationResult.value,
  );
  if (configError !== undefined) {
    return configError;
  }
  const residentsResult = await readValidatedResidents({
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
