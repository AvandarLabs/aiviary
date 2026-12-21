import {
  isTargetName,
  MAGPIE_MODEL,
} from "../../model/prescription/prescription.ts";
import type {
  ForeignResidentIdentity,
  ResidentsObservation,
} from "../ollama/metadata.ts";
import { READINESS_THRESHOLDS } from "./readiness.constants.ts";
import type {
  ReadinessContext,
  ReadinessFailureResult,
  ReadinessResult,
} from "./readiness.types.ts";
import {
  buildPolicyFailure,
  calculateRequiredMemory,
  formatGiB,
  readResidentsWithClock,
  readValidatedResidents,
  throwIfAborted,
  wrapAdapterFailure,
} from "./readinessPolicyHelpers.ts";
import { proveResidentsSnapshot } from "./readinessTargetHelpers.ts";

/** Computes required memory safely, returning a policy failure on overflow. */
function _computeRequiredMemorySafe(
  installedBytes: number,
): { ok: true; value: number } | ReadinessFailureResult {
  try {
    return { ok: true, value: calculateRequiredMemory(installedBytes) };
  } catch (error: unknown) {
    return buildPolicyFailure({
      code: "invalid-observation",
      message: `Installed model size (${installedBytes} bytes) cannot be admitted safely for ${MAGPIE_MODEL.id}.`,
      fix: `Check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
      cause: error,
    });
  }
}

/** Reads and validates local available memory against `requiredBytes`. */
function _checkAvailableMemory(
  options: Readonly<{
    availableMemory: (() => number | undefined) | undefined;
    requiredBytes: number;
    stepLabel: string;
  }>,
): ReadinessFailureResult | undefined {
  const reading = options.availableMemory?.();
  if (reading === undefined || !Number.isSafeInteger(reading) || reading < 0) {
    return buildPolicyFailure({
      code: "unknown-memory",
      message: `Cannot cold-load ${MAGPIE_MODEL.id} (${options.stepLabel}): available memory reading is unavailable (required ${options.requiredBytes} bytes / ${formatGiB(options.requiredBytes)}).`,
      fix: "Check `ollama ps`, free local memory or wait for other work to finish, then relaunch Magpie.",
    });
  }
  if (reading < options.requiredBytes) {
    return buildPolicyFailure({
      code: "insufficient-memory",
      message: `Cannot cold-load ${MAGPIE_MODEL.id} (${options.stepLabel}): observed ${reading} bytes (${formatGiB(reading)}) available, required at least ${options.requiredBytes} bytes (${formatGiB(options.requiredBytes)}).`,
      fix: "Check `ollama ps`, free local memory or wait for other work to finish, then relaunch Magpie.",
    });
  }
  return undefined;
}

/** Verifies the second empty resident list and memory check before load. */
async function _recheckColdAdmission(
  options: Readonly<{
    context: Readonly<ReadinessContext>;
    requiredBytes: number;
  }>,
): Promise<ReadinessFailureResult | undefined> {
  const { dependencies, signal } = options.context;
  const recheckResult = await readValidatedResidents({ dependencies, signal });
  if (!recheckResult.ok) {
    return recheckResult;
  }
  if (
    recheckResult.value.target !== undefined ||
    recheckResult.value.foreignCount > 0
  ) {
    return buildPolicyFailure({
      code: "inventory-changed",
      message: `Ollama resident inventory changed before cold-loading ${MAGPIE_MODEL.id} (expected empty resident list).`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  throwIfAborted(signal);
  return _checkAvailableMemory({
    availableMemory: dependencies.availableMemory,
    requiredBytes: options.requiredBytes,
    stepLabel: "pre-load recheck",
  });
}

/** Admits and executes a cold load during `launch` after double checks. */
async function _admitColdLoad(
  context: ReadinessContext,
): Promise<ReadinessResult> {
  const requiredResult = _computeRequiredMemorySafe(context.installedBytes);
  if (!requiredResult.ok) {
    return requiredResult;
  }
  throwIfAborted(context.signal);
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
  throwIfAborted(context.signal);
  context.dependencies.onProgress?.(
    `Loading ${MAGPIE_MODEL.id} into Ollama...`,
  );
  return await acquireAndProve({
    context,
    expectedForeign: [],
  });
}

/** Runs `acquire` and proves residency from a fresh `GET /api/ps` snapshot. */
export async function acquireAndProve(
  options: Readonly<{
    context: ReadinessContext;
    expectedForeign: ReadonlyArray<Readonly<ForeignResidentIdentity>>;
  }>,
): Promise<ReadinessResult> {
  const { dependencies, signal } = options.context;
  throwIfAborted(signal);
  const acquireResult = await dependencies.ollama.acquire(signal);
  throwIfAborted(signal);
  if (!acquireResult.ok) {
    return wrapAdapterFailure(acquireResult);
  }
  if (
    !acquireResult.value.done ||
    acquireResult.value.doneReason !== "load" ||
    !isTargetName(acquireResult.value.model)
  ) {
    return buildPolicyFailure({
      code: "invalid-observation",
      message: `Ollama returned an invalid preload completion for ${MAGPIE_MODEL.id}.`,
      fix: `Check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
    });
  }
  const finalState = await readResidentsWithClock({ dependencies, signal });
  if (!finalState.ok) {
    return finalState;
  }
  return proveResidentsSnapshot({
    context: options.context,
    finalResidents: finalState.residents,
    expectedForeign: options.expectedForeign,
    nowMs: finalState.nowMs,
    minRemainingMs: READINESS_THRESHOLDS.afterAcquireMinRemainingMs,
    allowIndefinite: false,
    acquired: true,
    failureCode: "post-acquire-proof-failed",
    contextLabel: "post-acquire proof",
  });
}

/** Verifies an absent target according to phase and foreign residency. */
export async function verifyAbsentTarget(
  options: Readonly<{
    context: ReadinessContext;
    initialResidents: Readonly<ResidentsObservation>;
  }>,
): Promise<ReadinessResult> {
  if (options.context.phase !== "launch") {
    return buildPolicyFailure({
      code: "absent-during-session",
      message: `${MAGPIE_MODEL.id} is not resident in Ollama during the ${options.context.phase} check (observed 0 targets, required 1).`,
      fix: "Check `ollama ps`, wait for other work to finish if needed, then relaunch Magpie.",
    });
  }
  if (options.initialResidents.foreignCount > 0) {
    return buildPolicyFailure({
      code: "foreign-resident",
      message: `Cannot cold-load ${MAGPIE_MODEL.id} while ${options.initialResidents.foreignCount} other model(s) are loaded in Ollama (required 0 foreign residents).`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    });
  }
  return await _admitColdLoad(options.context);
}
