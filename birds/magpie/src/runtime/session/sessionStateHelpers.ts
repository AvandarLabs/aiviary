import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import { READINESS_THRESHOLDS } from "../readiness/readiness.ts";
import type {
  ReadinessResult,
  VerifiedResidentSnapshot,
} from "../readiness/readiness.ts";
import { buildStatus } from "./buildStatus.ts";
import type { SessionStatusHealth } from "./buildStatus.ts";
import type {
  ChildReadinessPhase,
  SessionFailure,
  SessionReservationToken,
  SessionRuntime,
} from "./session.types.ts";

/** Fixed idle heartbeat interval (2 minutes) for child Magpie sessions. */
export const SESSION_IDLE_HEARTBEAT_MS = 120_000 as const;

/** Failure returned when a session call runs before startup proof succeeds. */
export const NOT_READY_FAILURE: Readonly<SessionFailure> = Object.freeze({
  available: false,
  code: "session-not-ready",
  message: `Magpie session for ${MAGPIE_MODEL.id} is blocked until startup verification succeeds.`,
  fix: "Wait for startup verification or relaunch Magpie.",
});

/** Returns true when `snapshot` represents a >10m or indefinite lease. */
function _hadLongerLeaseSnapshot(
  snapshot: Readonly<VerifiedResidentSnapshot>,
): boolean {
  if (snapshot.isIndefiniteLease || snapshot.hasLongerLease) {
    return true;
  }
  return (
    Number.isSafeInteger(snapshot.expiresAtMs) &&
    Number.isSafeInteger(snapshot.checkedAtMs) &&
    snapshot.expiresAtMs - snapshot.checkedAtMs >
      READINESS_THRESHOLDS.skipRenewMs
  );
}

/** Returns true when `observed` has a strictly shorter lease than baseline. */
function _isObservedShorterThanBaseline(
  options: Readonly<{
    baseline: Readonly<VerifiedResidentSnapshot>;
    observed: Readonly<VerifiedResidentSnapshot>;
  }>,
): boolean {
  if (options.baseline.isIndefiniteLease) {
    return !options.observed.isIndefiniteLease;
  }
  return (
    !options.observed.isIndefiniteLease &&
    options.observed.expiresAtMs < options.baseline.expiresAtMs
  );
}

/** No-op callback used as a safe default or tail settler. */
export function noop(): void {}

/** Copies a failure object so callers and owners never share mutable state. */
export function cloneFailure(
  failure: Readonly<SessionFailure>,
): SessionFailure {
  return {
    available: false,
    message: failure.message,
    fix: failure.fix,
    ...(failure.code !== undefined ? { code: failure.code } : {}),
    ...(failure.cause !== undefined ? { cause: failure.cause } : {}),
  };
}

/** Copies a verified resident snapshot so callers receive mutable data. */
export function cloneResident(
  resident: Readonly<VerifiedResidentSnapshot>,
): VerifiedResidentSnapshot {
  return {
    ...resident,
    foreignIdentities: resident.foreignIdentities.map((entry) => {
      return { name: entry.name, digest: entry.digest };
    }),
    warnings: [...resident.warnings],
  };
}

/** Normalizes an abort reason into an `Error` instance for propagation. */
export function toAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    return reason;
  }
  const abortError = new Error("Magpie session operation aborted.", {
    cause: reason,
  });
  abortError.name = "AbortError";
  return abortError;
}

/** Creates an abort error describing a latched failure or session teardown. */
export function createSessionAbortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/** Converts a failed readiness result into a `SessionFailure`. */
export function readinessFailureToSessionFailure(
  result: Readonly<Extract<ReadinessResult, { ok: false }>>,
): SessionFailure {
  return cloneFailure({
    available: false,
    code: result.code,
    message: result.failure.message,
    fix: result.failure.fix,
    cause: result.cause,
  });
}

/** Builds a sanitized failure for an unexpected check exception. */
export function createUnexpectedCheckFailure(
  options: Readonly<{ phase: ChildReadinessPhase; cause: unknown }>,
): SessionFailure {
  return {
    available: false,
    code: "session-check-error",
    message: `Magpie runtime verification failed unexpectedly during the ${options.phase} check for ${MAGPIE_MODEL.id}.`,
    fix: "Check `ollama ps`, verify local Ollama health, then relaunch Magpie.",
    cause: options.cause,
  };
}

/** Combines the session abort signal with an optional caller abort signal. */
export function combineSignals(
  options: Readonly<{
    sessionSignal: AbortSignal;
    callerSignal: AbortSignal | undefined;
  }>,
): AbortSignal {
  if (options.callerSignal === undefined) {
    return options.sessionSignal;
  }
  return AbortSignal.any([options.sessionSignal, options.callerSignal]);
}

/** Returns true when `runtime` still owns the slot and is not disposed. */
export function isCurrentAlive(runtime: Readonly<SessionRuntime>): boolean {
  return !runtime.isDisposed && runtime.owner.isCurrent(runtime.identity);
}

/** Returns true when `runtime` is current, verified ready, and unlatched. */
export function isSessionReady(runtime: Readonly<SessionRuntime>): boolean {
  return (
    isCurrentAlive(runtime) &&
    runtime.owner.getFailure() === undefined &&
    runtime.isReadyState
  );
}

/** Returns true when generation, logical hold, or renewal wait is active. */
export function isGenerationReserved(
  runtime: Readonly<SessionRuntime>,
): boolean {
  return (
    runtime.logicalHoldToken !== undefined ||
    runtime.activeReservations.size > 0 ||
    runtime.pendingAttempts.size > 0 ||
    runtime.pendingRenewalWaiters.size > 0
  );
}

/** Returns true when another active physical generation stream is open. */
export function hasOtherActiveStream(
  options: Readonly<{
    runtime: Readonly<SessionRuntime>;
    excludingToken: SessionReservationToken | undefined;
  }>,
): boolean {
  const { runtime, excludingToken } = options;
  if (
    excludingToken !== undefined &&
    runtime.activeReservations.has(excludingToken)
  ) {
    return runtime.activeReservations.size > 1;
  }
  return runtime.activeReservations.size > 0;
}

/** Updates `lastResident` on `request` while preserving unreported baseline. */
export function recordRequestResident(
  options: Readonly<{
    runtime: SessionRuntime;
    resident: VerifiedResidentSnapshot;
  }>,
): void {
  const priorBaseline =
    options.runtime.pendingLongerLeaseBaseline ?? options.runtime.lastResident;
  const shouldPreserveBaseline =
    priorBaseline !== undefined &&
    _hadLongerLeaseSnapshot(priorBaseline) &&
    _isObservedShorterThanBaseline({
      baseline: priorBaseline,
      observed: options.resident,
    });
  options.runtime.pendingLongerLeaseBaseline = shouldPreserveBaseline
    ? priorBaseline
    : undefined;
  options.runtime.lastResident = options.resident;
}

/** Returns the previous resident baseline passed to readiness verification. */
export function getPreviousResidentForCheck(
  runtime: Readonly<SessionRuntime>,
): VerifiedResidentSnapshot | undefined {
  return runtime.pendingLongerLeaseBaseline ?? runtime.lastResident;
}

/** Returns true when `token` is currently referenced by an open complete. */
export function isTokenCompleting(
  options: Readonly<{
    runtime: Readonly<SessionRuntime>;
    token: SessionReservationToken;
  }>,
): boolean {
  return [...options.runtime.pendingCompletes].some((entry) => {
    return entry.token === options.token;
  });
}

/** Releases one exact reservation token from `runtime.activeReservations`. */
export function settleReservationToken(
  options: Readonly<{
    runtime: SessionRuntime;
    token: SessionReservationToken | undefined;
  }>,
): boolean {
  const { runtime, token } = options;
  if (token === undefined) {
    return false;
  }
  const removed = runtime.activeReservations.delete(token);
  if (runtime.defaultGenerationToken === token) {
    runtime.defaultGenerationToken = undefined;
  }
  return removed;
}

/** Returns true when an idle heartbeat is permitted to run I/O. */
export function canRunIdleHeartbeat(
  runtime: Readonly<SessionRuntime>,
): boolean {
  return (
    isSessionReady(runtime) &&
    !runtime.controller.signal.aborted &&
    !isGenerationReserved(runtime)
  );
}

/** Computes the current footer health label from session state. */
export function selectSessionHealth(
  runtime: Readonly<SessionRuntime>,
): SessionStatusHealth {
  if (runtime.owner.getFailure() !== undefined) {
    return "blocked";
  }
  if (runtime.activeWaiters > 0) {
    return "waiting";
  }
  return runtime.isReadyState ? "ready" : "blocked";
}

/** Formats the current footer status line from `runtime`. */
export function formatCurrentStatus(runtime: Readonly<SessionRuntime>): string {
  return buildStatus({
    health: selectSessionHealth(runtime),
    lastVerifiedInput: runtime.lastVerifiedInput,
    activeContextWindow: runtime.lastResident?.contextLength,
    loadedBytes: runtime.lastResident?.size,
  });
}

/** Publishes the formatted status only while `runtime` is current and alive. */
export function publishCurrentStatus(runtime: Readonly<SessionRuntime>): void {
  if (!isCurrentAlive(runtime)) {
    return;
  }
  runtime.publish(formatCurrentStatus(runtime));
}

/** Cancels any armed idle heartbeat timer on `runtime`. */
export function clearIdleTimer(runtime: SessionRuntime): void {
  if (runtime.idleTimer === undefined) {
    return;
  }
  const timer = runtime.idleTimer;
  runtime.idleTimer = undefined;
  runtime.clock.clearTimeout(timer);
}

/** Builds a readiness failure when a renewing check still needs renewal. */
export function createUnrenewedLeaseFailure(): Extract<
  ReadinessResult,
  { ok: false }
> {
  return {
    ok: false,
    code: "final-proof-failed",
    failure: {
      available: false,
      message: `Resident ${MAGPIE_MODEL.id} still requires lease renewal after final completion check.`,
      fix: "Check `ollama ps`, wait for other work to finish, then relaunch Magpie.",
    },
  };
}

/** Clears `runtime.logicalHoldToken` only if it matches `expectedToken`. */
export function clearMatchingLogicalHold(
  options: Readonly<{
    runtime: SessionRuntime;
    expectedToken: SessionReservationToken | undefined;
  }>,
): boolean {
  if (
    options.expectedToken === undefined ||
    options.runtime.logicalHoldToken !== options.expectedToken
  ) {
    return false;
  }
  options.runtime.logicalHoldToken = undefined;
  return true;
}

/** Updates `lastVerifiedInput` when `verifiedInput` is a positive safe int. */
export function applyVerifiedInput(
  options: Readonly<{
    runtime: SessionRuntime;
    verifiedInput: number | undefined;
  }>,
): void {
  const { runtime, verifiedInput } = options;
  if (
    verifiedInput !== undefined &&
    Number.isSafeInteger(verifiedInput) &&
    verifiedInput > 0
  ) {
    runtime.lastVerifiedInput = verifiedInput;
  }
}
