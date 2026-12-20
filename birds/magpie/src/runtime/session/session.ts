import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import { READINESS_THRESHOLDS, ensureReady } from "../readiness/readiness.ts";
import type {
  ReadinessOllamaAdapter,
  ReadinessPhase,
  ReadinessResult,
  VerifiedResidentSnapshot,
} from "../readiness/readiness.ts";
import { buildStatus } from "./status.ts";
import type { SessionStatusHealth } from "./status.ts";

/** Fixed idle heartbeat interval (2 minutes) for child Magpie sessions. */
export const SESSION_IDLE_HEARTBEAT_MS = 120_000 as const;

/** Readiness phases permitted inside a child Magpie session (never launch). */
export type ChildReadinessPhase = Exclude<ReadinessPhase, "launch">;

/** Sanitized runtime failure latched across child session replacements. */
export type SessionFailure = {
  available: false;
  message: string;
  fix: string;
  code?: string;
  cause?: unknown;
};

/** Handle returned by `SessionClock.setTimeout` supporting unreferencing. */
export type SessionTimerHandle = {
  unref?: () => void;
};

/** Timer abstraction for scheduling and clearing unreferenced idle timers. */
export type SessionClock = {
  setTimeout: (callback: () => void, delayMs: number) => SessionTimerHandle;
  clearTimeout: (handle: SessionTimerHandle) => void;
};

/** Opaque reservation handle identifying one live generation stream. */
export type SessionReservationToken = object;

/** Request arguments supplied to a child session's readiness checker. */
export type SessionCheckRequest = {
  phase: ChildReadinessPhase;
  signal: AbortSignal;
  previous: Readonly<VerifiedResidentSnapshot> | undefined;
  /** Whether solo warm renewal via `acquire` is permitted for this check. */
  allowRenew?: boolean;
};

/** Async readiness checker bound to a child session. */
export type SessionCheck = (
  request: Readonly<SessionCheckRequest>,
) => Promise<ReadinessResult>;

/** Discriminated outcome of a serialized child session verification step. */
export type SessionCheckOutcome =
  | { ok: true; resident: VerifiedResidentSnapshot }
  | { ok: false; failure: SessionFailure };

/** Options for admitting a physical generation attempt. */
export type BeforeAttemptOptions = {
  /** Optional caller cancellation signal for the readiness check. */
  signal?: AbortSignal;
  /** Explicit stream reservation token owned by one physical stream. */
  reservationToken?: SessionReservationToken;
};

/** Options for mandatory post-chat verification and input acceptance. */
export type CompleteAttemptOptions = {
  /** Accepted verified input token count from input integrity checking. */
  verifiedInput?: number;
  /** Optional caller cancellation signal for the post-chat check. */
  signal?: AbortSignal;
  /** Explicit stream reservation token to settle instead of default slot. */
  reservationToken?: SessionReservationToken;
};

/** Point-in-time read-only view of a child session's runtime state. */
export type SessionStateSnapshot = {
  health: SessionStatusHealth;
  resident: VerifiedResidentSnapshot | undefined;
  lastVerifiedInput: number | undefined;
  isGenerating: boolean;
  isReady: boolean;
  isDisposed: boolean;
  failure: SessionFailure | undefined;
};

/** Process-scoped owner holding current session identity and first latch. */
export type SessionOwner = {
  /** Returns true when `identity` is the currently active session. */
  isCurrent: (identity: object) => boolean;
  /** Returns the currently active session identity, if any. */
  getCurrent: () => object | undefined;
  /** Returns the first latched child failure, if any. */
  getFailure: () => SessionFailure | undefined;
  /** Latches the first failure once without overwriting an earlier fault. */
  latchFailure: (failure: Readonly<SessionFailure>) => {
    latchedNow: boolean;
    failure: SessionFailure;
  };
  /** Claims ownership for a new session, silently cleaning up any prior. */
  claim: (
    options: Readonly<{ identity: object; onSuperseded: () => void }>,
  ) => void;
  /** Releases ownership only when `identity` is still current. */
  release: (identity: object) => boolean;
};

/** Dependencies and callbacks for creating a child Magpie session. */
export type CreateSessionOptions = {
  /** Process-scoped owner holding current session identity and first latch. */
  owner: SessionOwner;
  /** Child-only readiness checker (never invokes `launch`). */
  check: SessionCheck;
  /** Optional wall-clock and timer provider (defaults to global timers). */
  clock?: Readonly<SessionClock>;
  /** Footer status publisher (`undefined` removes the outgoing footer). */
  publish: (status: string | undefined) => void;
  /** Optional callback invoked once when the first failure latches. */
  onFailure?: (failure: Readonly<SessionFailure>) => void;
  /** Optional cleanup hook invoked once on disposal or replacement. */
  onDispose?: () => Promise<void> | void;
};

/** Dependencies for binding Task 3 `ensureReady` to a child session. */
export type CreateReadinessCheckOptions = {
  ollama: Readonly<ReadinessOllamaAdapter>;
  now: () => number;
  onWarning?: (message: string) => void;
};

/** Serialized lease coordinator and lifetime owner for one child session. */
export type ChildSession = {
  /** Fresh object identity distinguishing this session in its process. */
  readonly identity: object;
  /** Session abort signal cancelled on failure, disposal, or replacement. */
  readonly signal: AbortSignal;
  /** Returns true when this session still owns the process slot. */
  isCurrent: () => boolean;
  /** Returns true when current, verified ready, and not latched. */
  isReady: () => boolean;
  /** Returns true when generation must be blocked. */
  isBlocked: () => boolean;
  /** Returns the latched failure from the owner, if any. */
  getFailure: () => SessionFailure | undefined;
  /** Returns a point-in-time snapshot of the session's runtime state. */
  getSnapshot: () => SessionStateSnapshot;
  /** Formats the session's current status line. */
  getStatus: () => string;
  /** Runs child-only `start` verification after model selection. */
  start: (signal?: AbortSignal) => Promise<SessionCheckOutcome>;
  /** Synchronously reserves generation and cancels any idle timer. */
  reserveAttempt: () => boolean;
  /** Reserves generation, awaits prior work, and runs `request` check. */
  beforeAttempt: (
    signalOrOptions?: AbortSignal | Readonly<BeforeAttemptOptions>,
  ) => Promise<SessionCheckOutcome>;
  /** Runs mandatory post-chat check/renewal and accepts verified input. */
  complete: (
    options?: Readonly<CompleteAttemptOptions>,
  ) => Promise<SessionCheckOutcome>;
  /** Releases an aborted or failed generation reservation. */
  cancelAttempt: (reservationToken?: SessionReservationToken) => void;
  /** Synchronously latches a failure if this session is still current. */
  fail: (failure: Readonly<SessionFailure>) => SessionFailure | undefined;
  /** Tears down ownership, timers, pending checks, and outgoing footer. */
  dispose: () => Promise<void>;
};

type CompletingCall = {
  token: SessionReservationToken | undefined;
};

type RenewalWaiter = {
  verifiedInput: number | undefined;
  logicalHoldToClear: SessionReservationToken | undefined;
  detachAbort: () => void;
  resolve: (outcome: SessionCheckOutcome) => void;
  reject: (reason?: unknown) => void;
};

type PhaseCheckResolution =
  | { kind: "outcome"; outcome: SessionCheckOutcome }
  | { kind: "deferred"; waiterPromise: Promise<SessionCheckOutcome> };

type SessionRuntime = {
  identity: object;
  owner: SessionOwner;
  check: SessionCheck;
  clock: Readonly<SessionClock>;
  publish: (status: string | undefined) => void;
  onFailure: ((failure: Readonly<SessionFailure>) => void) | undefined;
  onDispose: (() => Promise<void> | void) | undefined;
  controller: AbortController;
  tail: Promise<void>;
  idleTimer: SessionTimerHandle | undefined;
  lastResident: VerifiedResidentSnapshot | undefined;
  pendingLongerLeaseBaseline: VerifiedResidentSnapshot | undefined;
  lastVerifiedInput: number | undefined;
  logicalHoldToken: SessionReservationToken | undefined;
  defaultGenerationToken: SessionReservationToken | undefined;
  activeReservations: Set<SessionReservationToken>;
  needsDeferredComplete: boolean;
  pendingRenewalWaiters: Set<RenewalWaiter>;
  pendingCompletes: Set<CompletingCall>;
  pendingAttempts: Set<SessionReservationToken>;
  isReadyState: boolean;
  isDisposed: boolean;
  activeWaiters: number;
  pendingOperations: number;
  disposePromise: Promise<void> | undefined;
};

type SerializedOperationOptions = {
  runtime: SessionRuntime;
  phase: ChildReadinessPhase;
  callerSignal: AbortSignal | undefined;
  getAllowRenew?: () => boolean;
  onEarlyAbort: () => void;
  onSuccess: (
    resident: VerifiedResidentSnapshot,
    allowRenew: boolean,
    combinedSignal: AbortSignal,
    stopRacing: () => void,
  ) => Promise<PhaseCheckResolution> | PhaseCheckResolution | void;
  onFinally: () => void;
};

type ExecutePhaseCheckOptions = {
  runtime: SessionRuntime;
  phase: ChildReadinessPhase;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
  getAllowRenew?: () => boolean;
  stopRacing: () => void;
  onSuccess: (
    resident: VerifiedResidentSnapshot,
    allowRenew: boolean,
    combinedSignal: AbortSignal,
    stopRacing: () => void,
  ) => Promise<PhaseCheckResolution> | PhaseCheckResolution | void;
};

type CheckRejectionOptions = {
  runtime: SessionRuntime;
  phase: ChildReadinessPhase;
  callerSignal: AbortSignal | undefined;
  error: unknown;
};

type AbortedOutcomeOptions = {
  runtime: Readonly<SessionRuntime>;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
  onEarlyAbort: () => void;
};

type RaceWithSignalOptions = AbortedOutcomeOptions & {
  queuedPromise: Promise<PhaseCheckResolution>;
};

type AbortResolutionOptions = AbortedOutcomeOptions & {
  resolve: (outcome: SessionCheckOutcome) => void;
  reject: (reason?: unknown) => void;
};

type ApplyCompletedAttemptOptions = {
  runtime: SessionRuntime;
  resident: VerifiedResidentSnapshot;
  verifiedInput: number | undefined;
  completingToken: object | undefined;
  logicalHoldToClear: SessionReservationToken | undefined;
  allowRenew: boolean;
};

type PreGateResult =
  | { kind: "ok" }
  | { kind: "latched"; failure: SessionFailure }
  | { kind: "rejected"; error: Error };

const NOT_READY_FAILURE: Readonly<SessionFailure> = Object.freeze({
  available: false,
  code: "session-not-ready",
  message: `Magpie session for ${MAGPIE_MODEL.id} is blocked until startup verification succeeds.`,
  fix: "Wait for startup verification or relaunch Magpie.",
});

/** No-op callback used as a safe default or tail settler. */
function _noop(): void {}

/** Copies a failure object so callers and owners never share mutable state. */
function _cloneFailure(failure: Readonly<SessionFailure>): SessionFailure {
  const cloned: SessionFailure = {
    available: false,
    message: failure.message,
    fix: failure.fix,
  };
  if (failure.code !== undefined) {
    cloned.code = failure.code;
  }
  if (failure.cause !== undefined) {
    cloned.cause = failure.cause;
  }
  return cloned;
}

/** Copies a verified resident snapshot so callers receive mutable data. */
function _cloneResident(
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
function _toAbortError(reason: unknown): Error {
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
function _createSessionAbortError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/** Converts a failed Task 3 readiness result into a `SessionFailure`. */
function _readinessFailureToSessionFailure(
  result: Readonly<Extract<ReadinessResult, { ok: false }>>,
): SessionFailure {
  return _cloneFailure({
    available: false,
    code: result.code,
    message: result.failure.message,
    fix: result.failure.fix,
    cause: result.cause,
  });
}

/** Builds a sanitized failure for an unexpected check exception. */
function _createUnexpectedCheckFailure(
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
function _combineSignals(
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
function _isCurrentAlive(runtime: Readonly<SessionRuntime>): boolean {
  return !runtime.isDisposed && runtime.owner.isCurrent(runtime.identity);
}

/** Returns true when `runtime` is current, verified ready, and unlatched. */
function _isSessionReady(runtime: Readonly<SessionRuntime>): boolean {
  return (
    _isCurrentAlive(runtime) &&
    runtime.owner.getFailure() === undefined &&
    runtime.isReadyState
  );
}

/** Returns true when generation, logical hold, or renewal wait is active. */
function _isGenerationReserved(runtime: Readonly<SessionRuntime>): boolean {
  return (
    runtime.logicalHoldToken !== undefined ||
    runtime.activeReservations.size > 0 ||
    runtime.pendingAttempts.size > 0 ||
    runtime.pendingRenewalWaiters.size > 0
  );
}

/** Returns true when another active physical generation stream is open. */
function _hasOtherActiveStream(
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

/** Updates `lastResident` on `request` while preserving unreported baseline. */
function _recordRequestResident(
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
function _getPreviousResidentForCheck(
  runtime: Readonly<SessionRuntime>,
): VerifiedResidentSnapshot | undefined {
  return runtime.pendingLongerLeaseBaseline ?? runtime.lastResident;
}

/** Returns true when `token` is currently referenced by an open complete. */
function _isTokenCompleting(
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
function _settleReservationToken(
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
function _canRunIdleHeartbeat(runtime: Readonly<SessionRuntime>): boolean {
  return (
    _isSessionReady(runtime) &&
    !runtime.controller.signal.aborted &&
    !_isGenerationReserved(runtime)
  );
}

/** Computes the current footer health label from session state. */
function _resolveHealth(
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
function _formatCurrentStatus(runtime: Readonly<SessionRuntime>): string {
  return buildStatus({
    health: _resolveHealth(runtime),
    lastVerifiedInput: runtime.lastVerifiedInput,
    activeContextWindow: runtime.lastResident?.contextLength,
    loadedBytes: runtime.lastResident?.size,
  });
}

/** Publishes the formatted status only while `runtime` is current and alive. */
function _publishCurrentStatus(runtime: Readonly<SessionRuntime>): void {
  if (!_isCurrentAlive(runtime)) {
    return;
  }
  runtime.publish(_formatCurrentStatus(runtime));
}

/** Cancels any armed idle heartbeat timer on `runtime`. */
function _clearIdleTimer(runtime: SessionRuntime): void {
  if (runtime.idleTimer === undefined) {
    return;
  }
  const timer = runtime.idleTimer;
  runtime.idleTimer = undefined;
  runtime.clock.clearTimeout(timer);
}

/** Builds a readiness failure when a renewing check still needs renewal. */
function _createUnrenewedLeaseFailure(): Extract<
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
function _clearMatchingLogicalHold(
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

/** Resolves all parked renewal waiters after a renewing check succeeds. */
function _settleRenewalWaitersSuccess(
  options: Readonly<{
    runtime: SessionRuntime;
    resident: Readonly<VerifiedResidentSnapshot>;
  }>,
): void {
  const waiters = [...options.runtime.pendingRenewalWaiters];
  options.runtime.pendingRenewalWaiters.clear();
  waiters.forEach((waiter) => {
    waiter.detachAbort();
    _applyVerifiedInput({
      runtime: options.runtime,
      verifiedInput: waiter.verifiedInput,
    });
    _clearMatchingLogicalHold({
      runtime: options.runtime,
      expectedToken: waiter.logicalHoldToClear,
    });
    waiter.resolve({ ok: true, resident: _cloneResident(options.resident) });
  });
}

/** Settles all parked renewal waiters with the latched failure outcome. */
function _settleRenewalWaitersFailure(
  options: Readonly<{
    runtime: SessionRuntime;
    failure: Readonly<SessionFailure>;
  }>,
): void {
  const waiters = [...options.runtime.pendingRenewalWaiters];
  options.runtime.pendingRenewalWaiters.clear();
  waiters.forEach((waiter) => {
    waiter.detachAbort();
    waiter.resolve({ ok: false, failure: _cloneFailure(options.failure) });
  });
}

/** Rejects all parked renewal waiters when the session disposes or resets. */
function _rejectRenewalWaiters(
  options: Readonly<{ runtime: SessionRuntime; error: Error }>,
): void {
  const waiters = [...options.runtime.pendingRenewalWaiters];
  options.runtime.pendingRenewalWaiters.clear();
  waiters.forEach((waiter) => {
    waiter.detachAbort();
    waiter.reject(options.error);
  });
}

/** Synchronizes the single unreferenced idle timer with session invariants. */
function _syncIdleTimer(runtime: SessionRuntime): void {
  if (
    !_isSessionReady(runtime) ||
    runtime.controller.signal.aborted ||
    runtime.pendingOperations > 0
  ) {
    _clearIdleTimer(runtime);
    return;
  }
  if (
    runtime.activeReservations.size === 0 &&
    (runtime.needsDeferredComplete || runtime.pendingRenewalWaiters.size > 0)
  ) {
    _clearIdleTimer(runtime);
    _scheduleDeferredComplete(runtime);
    return;
  }
  if (_isGenerationReserved(runtime)) {
    _clearIdleTimer(runtime);
    return;
  }
  if (runtime.idleTimer !== undefined) {
    return;
  }
  const handle = runtime.clock.setTimeout(() => {
    _onIdleTimerFired(runtime);
  }, SESSION_IDLE_HEARTBEAT_MS);
  handle.unref?.();
  runtime.idleTimer = handle;
}

/** Synchronously latches a failure if `runtime` is still current and alive. */
function _latchFailure(
  options: Readonly<{
    runtime: SessionRuntime;
    failure: Readonly<SessionFailure>;
  }>,
): SessionFailure | undefined {
  const { runtime, failure } = options;
  if (!_isCurrentAlive(runtime)) {
    return runtime.owner.getFailure();
  }
  const { latchedNow, failure: firstFailure } =
    runtime.owner.latchFailure(failure);
  if (!latchedNow) {
    return firstFailure;
  }
  runtime.isReadyState = false;
  runtime.logicalHoldToken = undefined;
  runtime.defaultGenerationToken = undefined;
  runtime.activeReservations.clear();
  runtime.needsDeferredComplete = false;
  runtime.pendingCompletes.clear();
  runtime.pendingAttempts.clear();
  runtime.lastResident = undefined;
  runtime.pendingLongerLeaseBaseline = undefined;
  runtime.lastVerifiedInput = undefined;
  _clearIdleTimer(runtime);
  _settleRenewalWaitersFailure({ runtime, failure: firstFailure });
  _publishCurrentStatus(runtime);
  if (!runtime.controller.signal.aborted) {
    runtime.controller.abort(_createSessionAbortError(firstFailure.message));
  }
  runtime.onFailure?.(_cloneFailure(firstFailure));
  return firstFailure;
}

/** Invokes `runtime.onDispose` at most once and memoizes its promise. */
function _runDisposeHookOnce(runtime: SessionRuntime): Promise<void> {
  if (runtime.disposePromise === undefined) {
    try {
      runtime.disposePromise = Promise.resolve(runtime.onDispose?.());
    } catch (error: unknown) {
      runtime.disposePromise = Promise.reject(error);
    }
  }
  return runtime.disposePromise;
}

/** Clears local runtime state and aborts pending work during teardown. */
function _teardownLocalState(
  options: Readonly<{ runtime: SessionRuntime; reason: string }>,
): void {
  const { runtime, reason } = options;
  const abortError = _createSessionAbortError(reason);
  runtime.isDisposed = true;
  runtime.isReadyState = false;
  runtime.logicalHoldToken = undefined;
  runtime.defaultGenerationToken = undefined;
  runtime.activeReservations.clear();
  runtime.needsDeferredComplete = false;
  runtime.pendingCompletes.clear();
  runtime.pendingAttempts.clear();
  runtime.lastResident = undefined;
  runtime.pendingLongerLeaseBaseline = undefined;
  runtime.lastVerifiedInput = undefined;
  runtime.activeWaiters = 0;
  _clearIdleTimer(runtime);
  _rejectRenewalWaiters({ runtime, error: abortError });
  if (!runtime.controller.signal.aborted) {
    runtime.controller.abort(abortError);
  }
}

/** Returns true when a background check can still apply its result. */
function _canApplyBackgroundCheck(runtime: Readonly<SessionRuntime>): boolean {
  return (
    _isCurrentAlive(runtime) &&
    !runtime.controller.signal.aborted &&
    runtime.owner.getFailure() === undefined
  );
}

/** Returns true when a queued background check may execute I/O now. */
function _canRunBackgroundCheck(
  options: Readonly<{
    runtime: Readonly<SessionRuntime>;
    phase: "idle" | "complete";
  }>,
): boolean {
  if (options.phase === "idle") {
    return _canRunIdleHeartbeat(options.runtime);
  }
  return (
    _isSessionReady(options.runtime) &&
    !options.runtime.controller.signal.aborted &&
    options.runtime.activeReservations.size === 0
  );
}

/** Applies a background check result after post-await guards pass. */
function _applyBackgroundCheckResult(
  options: Readonly<{
    runtime: SessionRuntime;
    phase: "idle" | "complete";
    result: ReadinessResult;
  }>,
): void {
  const { runtime, phase, result } = options;
  if (!result.ok) {
    _latchFailure({
      runtime,
      failure: _readinessFailureToSessionFailure(result),
    });
    return;
  }
  if (phase === "complete" && result.value.needsRenewal) {
    _latchFailure({
      runtime,
      failure: _readinessFailureToSessionFailure(
        _createUnrenewedLeaseFailure(),
      ),
    });
    return;
  }
  runtime.pendingLongerLeaseBaseline = undefined;
  runtime.lastResident = result.value;
  if (phase === "complete") {
    _settleRenewalWaitersSuccess({ runtime, resident: result.value });
  }
  _publishCurrentStatus(runtime);
}

/** Runs a queued background `"idle"` or deferred `"complete"` lease check. */
async function _runBackgroundCheck(
  options: Readonly<{ runtime: SessionRuntime; phase: "idle" | "complete" }>,
): Promise<void> {
  const { runtime, phase } = options;
  if (!_canRunBackgroundCheck({ runtime, phase })) {
    if (phase === "complete" && _isSessionReady(runtime)) {
      runtime.needsDeferredComplete = true;
    }
    return;
  }
  try {
    const result = await runtime.check({
      phase,
      signal: runtime.controller.signal,
      previous: _getPreviousResidentForCheck(runtime),
      allowRenew: true,
    });
    if (!_canApplyBackgroundCheck(runtime)) {
      return;
    }
    _applyBackgroundCheckResult({ runtime, phase, result });
  } catch (error: unknown) {
    if (_canApplyBackgroundCheck(runtime)) {
      _latchFailure({
        runtime,
        failure: _createUnexpectedCheckFailure({ phase, cause: error }),
      });
    }
  }
}

/** Queues a deferred `"complete"` check once all overlapping streams end. */
function _scheduleDeferredComplete(runtime: SessionRuntime): void {
  runtime.needsDeferredComplete = false;
  void _scheduleOnTail({
    runtime,
    task: async () => {
      try {
        await _runBackgroundCheck({ runtime, phase: "complete" });
      } finally {
        runtime.pendingOperations -= 1;
        _syncIdleTimer(runtime);
      }
    },
  });
}

/** Handles the single 2m idle timer firing by queueing a serialized check. */
function _onIdleTimerFired(runtime: SessionRuntime): void {
  runtime.idleTimer = undefined;
  if (!_canRunIdleHeartbeat(runtime)) {
    return;
  }
  void _scheduleOnTail({
    runtime,
    task: async () => {
      try {
        await _runBackgroundCheck({ runtime, phase: "idle" });
      } finally {
        runtime.pendingOperations -= 1;
        _syncIdleTimer(runtime);
      }
    },
  });
}

/** Checks ownership, caller abort, and latch before or after an await. */
function _checkOperationGate(
  options: Readonly<{
    runtime: Readonly<SessionRuntime>;
    callerSignal: AbortSignal | undefined;
  }>,
): { kind: "ok" } | { kind: "latched"; failure: SessionFailure } {
  if (options.callerSignal?.aborted) {
    throw _toAbortError(options.callerSignal.reason);
  }
  if (!_isCurrentAlive(options.runtime)) {
    throw _toAbortError(options.runtime.controller.signal.reason);
  }
  const existingFailure = options.runtime.owner.getFailure();
  if (existingFailure !== undefined) {
    return { kind: "latched", failure: existingFailure };
  }
  if (options.runtime.controller.signal.aborted) {
    throw _toAbortError(options.runtime.controller.signal.reason);
  }
  return { kind: "ok" };
}

/** Evaluates pre-entry abort, ownership, and latch without throwing sync. */
function _tryPreGate(
  options: Readonly<{
    runtime: Readonly<SessionRuntime>;
    callerSignal: AbortSignal | undefined;
  }>,
): PreGateResult {
  try {
    return _checkOperationGate(options);
  } catch (error: unknown) {
    return { kind: "rejected", error: _toAbortError(error) };
  }
}

/** Handles a thrown exception from `runtime.check`, latching if current. */
function _handleCheckRejection(
  options: Readonly<CheckRejectionOptions>,
): SessionCheckOutcome {
  if (options.callerSignal?.aborted) {
    throw _toAbortError(options.callerSignal.reason);
  }
  if (!_isCurrentAlive(options.runtime)) {
    throw options.error;
  }
  const existingFailure = options.runtime.owner.getFailure();
  if (existingFailure !== undefined) {
    return { ok: false, failure: existingFailure };
  }
  if (options.runtime.controller.signal.aborted) {
    throw _toAbortError(options.runtime.controller.signal.reason);
  }
  _latchFailure({
    runtime: options.runtime,
    failure: _createUnexpectedCheckFailure({
      phase: options.phase,
      cause: options.error,
    }),
  });
  throw options.error;
}

/** Converts a failed `ReadinessResult` into a latched outcome resolution. */
function _resolveFailedCheck(
  options: Readonly<{
    runtime: SessionRuntime;
    result: Readonly<Extract<ReadinessResult, { ok: false }>>;
    stopRacing: () => void;
  }>,
): PhaseCheckResolution {
  options.stopRacing();
  const failure = _readinessFailureToSessionFailure(options.result);
  return {
    kind: "outcome",
    outcome: {
      ok: false,
      failure: _latchFailure({ runtime: options.runtime, failure }) ?? failure,
    },
  };
}

/** Evaluates pre-check latch and ready-state gates before running I/O. */
function _checkPhaseEntry(
  options: Readonly<ExecutePhaseCheckOptions>,
): PhaseCheckResolution | undefined {
  const preGate = _checkOperationGate(options);
  if (preGate.kind === "latched") {
    return {
      kind: "outcome",
      outcome: { ok: false, failure: preGate.failure },
    };
  }
  if (options.phase !== "start" && !options.runtime.isReadyState) {
    return {
      kind: "outcome",
      outcome: { ok: false, failure: _cloneFailure(NOT_READY_FAILURE) },
    };
  }
  return undefined;
}

/** Processes a completed `runtime.check` result under post-await gates. */
async function _finalizePhaseCheckResult(
  options: Readonly<{
    checkOptions: Readonly<ExecutePhaseCheckOptions>;
    result: ReadinessResult;
    allowRenew: boolean;
  }>,
): Promise<PhaseCheckResolution> {
  const { checkOptions, result, allowRenew } = options;
  const postGate = _checkOperationGate(checkOptions);
  if (postGate.kind === "latched") {
    return {
      kind: "outcome",
      outcome: { ok: false, failure: postGate.failure },
    };
  }
  if (!result.ok) {
    return _resolveFailedCheck({
      runtime: checkOptions.runtime,
      result,
      stopRacing: checkOptions.stopRacing,
    });
  }
  const custom = await checkOptions.onSuccess(
    result.value,
    allowRenew,
    checkOptions.combinedSignal,
    checkOptions.stopRacing,
  );
  return (
    custom ?? {
      kind: "outcome",
      outcome: { ok: true, resident: _cloneResident(result.value) },
    }
  );
}

/** Runs one caller-driven phase check inside the serialized queue. */
async function _executePhaseCheck(
  options: Readonly<ExecutePhaseCheckOptions>,
): Promise<PhaseCheckResolution> {
  const blocked = _checkPhaseEntry(options);
  if (blocked !== undefined) {
    return blocked;
  }
  const allowRenew = options.getAllowRenew?.() ?? true;
  try {
    const result = await options.runtime.check({
      phase: options.phase,
      signal: options.combinedSignal,
      previous: _getPreviousResidentForCheck(options.runtime),
      allowRenew,
    });
    return await _finalizePhaseCheckResult({
      checkOptions: options,
      result,
      allowRenew,
    });
  } catch (error: unknown) {
    options.stopRacing();
    return {
      kind: "outcome",
      outcome: _handleCheckRejection({
        runtime: options.runtime,
        phase: options.phase,
        callerSignal: options.callerSignal,
        error,
      }),
    };
  }
}

/** Resolves or rejects a raced caller promise when its abort signal fires. */
function _settleFromAbort(options: Readonly<AbortResolutionOptions>): void {
  options.onEarlyAbort();
  if (options.callerSignal?.aborted) {
    options.reject(_toAbortError(options.callerSignal.reason));
    return;
  }
  if (!_isCurrentAlive(options.runtime)) {
    options.reject(_toAbortError(options.runtime.controller.signal.reason));
    return;
  }
  const latched = options.runtime.owner.getFailure();
  if (latched !== undefined) {
    options.resolve({ ok: false, failure: latched });
    return;
  }
  options.reject(_toAbortError(options.combinedSignal.reason));
}

/** Immediately settles a Promise from an already-aborted combined signal. */
function _createAbortedOutcomePromise(
  options: Readonly<AbortedOutcomeOptions>,
): Promise<SessionCheckOutcome> {
  return new Promise<SessionCheckOutcome>((resolve, reject) => {
    _settleFromAbort({ ...options, resolve, reject });
  });
}

/** Resolves `resolution` onto a raced caller promise's settle callbacks. */
function _forwardPhaseResolution(
  options: Readonly<{
    resolution: PhaseCheckResolution;
    resolve: (outcome: SessionCheckOutcome) => void;
    reject: (reason?: unknown) => void;
  }>,
): void {
  if (options.resolution.kind === "deferred") {
    options.resolution.waiterPromise.then(options.resolve, options.reject);
    return;
  }
  options.resolve(options.resolution.outcome);
}

/** Races a queued check against cancellation so callers never hang on abort. */
function _raceQueuedWithSignal(options: Readonly<RaceWithSignalOptions>): {
  promise: Promise<SessionCheckOutcome>;
  stopRacing: () => void;
} {
  if (options.combinedSignal.aborted) {
    return {
      promise: _createAbortedOutcomePromise(options),
      stopRacing: _noop,
    };
  }
  let settled = false;
  let detachAbort: () => void = _noop;
  const finish = (apply: () => void) => {
    if (!settled) {
      settled = true;
      detachAbort();
      apply();
    }
  };
  const promise = new Promise<SessionCheckOutcome>((resolve, reject) => {
    const onAbort = () => {
      finish(() => {
        _settleFromAbort({ ...options, resolve, reject });
      });
    };
    detachAbort = () => {
      options.combinedSignal.removeEventListener("abort", onAbort);
    };
    options.combinedSignal.addEventListener("abort", onAbort, { once: true });
    options.queuedPromise.then(
      (resolution) => {
        finish(() => {
          _forwardPhaseResolution({ resolution, resolve, reject });
        });
      },
      (error: unknown) => {
        finish(() => {
          reject(error);
        });
      },
    );
  });
  return { promise, stopRacing: detachAbort };
}

/** Appends a task to the serialized promise tail, starting now if idle. */
function _scheduleOnTail<TResult>(
  options: Readonly<{ runtime: SessionRuntime; task: () => Promise<TResult> }>,
): Promise<TResult> {
  const { runtime, task } = options;
  const wasIdle = runtime.pendingOperations === 0;
  runtime.pendingOperations += 1;
  const queuedPromise = wasIdle ? task() : runtime.tail.then(task);
  runtime.tail = queuedPromise.then(_noop, _noop);
  return queuedPromise;
}

/** Runs one queued phase check and releases tail bookkeeping in `finally`. */
async function _runSerializedTask(
  options: Readonly<ExecutePhaseCheckOptions & { onFinally: () => void }>,
): Promise<PhaseCheckResolution> {
  try {
    return await _executePhaseCheck(options);
  } finally {
    options.onFinally();
    options.runtime.pendingOperations -= 1;
    _syncIdleTimer(options.runtime);
  }
}

/** Unwraps a `PhaseCheckResolution` into its final `SessionCheckOutcome`. */
function _unwrapResolution(
  promise: Promise<PhaseCheckResolution>,
): Promise<SessionCheckOutcome> {
  return promise.then((resolution) => {
    return resolution.kind === "deferred"
      ? resolution.waiterPromise
      : resolution.outcome;
  });
}

/** Enqueues a caller-driven verification operation on the serialized tail. */
function _enqueueSerializedOperation(
  options: Readonly<SerializedOperationOptions>,
): Promise<SessionCheckOutcome> {
  const { runtime, callerSignal } = options;
  const combinedSignal = _combineSignals({
    sessionSignal: runtime.controller.signal,
    callerSignal,
  });
  const abortOptions: AbortedOutcomeOptions = {
    runtime,
    callerSignal,
    combinedSignal,
    onEarlyAbort: options.onEarlyAbort,
  };
  if (combinedSignal.aborted) {
    return _createAbortedOutcomePromise(abortOptions);
  }
  let raceStopped = false;
  let detachRace: () => void = _noop;
  const queuedPromise = _scheduleOnTail({
    runtime,
    task: () => {
      return _runSerializedTask({
        ...options,
        combinedSignal,
        stopRacing: () => {
          raceStopped = true;
          detachRace();
        },
      });
    },
  });
  if (raceStopped) {
    return _unwrapResolution(queuedPromise);
  }
  const raced = _raceQueuedWithSignal({ ...abortOptions, queuedPromise });
  detachRace = raced.stopRacing;
  return raced.promise;
}

/** Tracks an active waiter on `runtime` and deduplicates status updates. */
function _acquireWaiter(runtime: SessionRuntime): {
  release: () => void;
  publishOnce: (options?: Readonly<{ skipIfLatched?: boolean }>) => void;
} {
  let released = false;
  let published = false;
  runtime.activeWaiters += 1;
  _publishCurrentStatus(runtime);
  return {
    release: () => {
      if (!released) {
        released = true;
        runtime.activeWaiters = Math.max(0, runtime.activeWaiters - 1);
      }
    },
    publishOnce: (options) => {
      if (published) {
        return;
      }
      if (
        options?.skipIfLatched === true &&
        runtime.owner.getFailure() !== undefined
      ) {
        return;
      }
      published = true;
      _publishCurrentStatus(runtime);
    },
  };
}

/** Runs child-only `start` verification and arms the idle timer on success. */
function _runStart(
  options: Readonly<{
    runtime: SessionRuntime;
    signal: AbortSignal | undefined;
  }>,
): Promise<SessionCheckOutcome> {
  const { runtime, signal } = options;
  const preGate = _tryPreGate({ runtime, callerSignal: signal });
  if (preGate.kind === "rejected") {
    return Promise.reject(preGate.error);
  }
  if (preGate.kind === "latched") {
    return Promise.resolve({ ok: false, failure: preGate.failure });
  }
  _clearIdleTimer(runtime);
  const waiter = _acquireWaiter(runtime);
  return _enqueueSerializedOperation({
    runtime,
    phase: "start",
    callerSignal: signal,
    onEarlyAbort: () => {
      waiter.release();
      waiter.publishOnce({ skipIfLatched: true });
      _syncIdleTimer(runtime);
    },
    onSuccess: (resident) => {
      runtime.pendingLongerLeaseBaseline = undefined;
      runtime.lastResident = resident;
      runtime.isReadyState = true;
      waiter.release();
      waiter.publishOnce();
    },
    onFinally: () => {
      waiter.release();
      waiter.publishOnce({ skipIfLatched: true });
    },
  });
}

/** Normalizes `beforeAttempt` input into optional signal and token. */
function _normalizeBeforeAttemptInput(
  signalOrOptions: AbortSignal | Readonly<BeforeAttemptOptions> | undefined,
): {
  signal: AbortSignal | undefined;
  reservationToken: SessionReservationToken | undefined;
} {
  if (signalOrOptions === undefined) {
    return { signal: undefined, reservationToken: undefined };
  }
  if (signalOrOptions instanceof AbortSignal) {
    return { signal: signalOrOptions, reservationToken: undefined };
  }
  return {
    signal: signalOrOptions.signal,
    reservationToken: signalOrOptions.reservationToken,
  };
}

/** Commits a verified attempt reservation into `runtime.activeReservations`. */
function _commitAttemptReservation(
  options: Readonly<{
    runtime: SessionRuntime;
    attemptToken: SessionReservationToken;
    isExplicitToken: boolean;
  }>,
): void {
  const { runtime, attemptToken, isExplicitToken } = options;
  runtime.pendingAttempts.delete(attemptToken);
  if (isExplicitToken) {
    runtime.activeReservations.add(attemptToken);
    return;
  }
  const priorDefault = runtime.defaultGenerationToken;
  if (
    priorDefault !== undefined &&
    !_isTokenCompleting({ runtime, token: priorDefault })
  ) {
    runtime.activeReservations.delete(priorDefault);
  }
  runtime.logicalHoldToken = undefined;
  runtime.defaultGenerationToken = attemptToken;
  runtime.activeReservations.add(attemptToken);
}

/** Returns an early settled Promise when a non-start call is pre-blocked. */
function _resolveReadyPreGate(
  options: Readonly<{
    runtime: Readonly<SessionRuntime>;
    callerSignal: AbortSignal | undefined;
  }>,
): Promise<SessionCheckOutcome> | undefined {
  const preGate = _tryPreGate(options);
  if (preGate.kind === "rejected") {
    return Promise.reject(preGate.error);
  }
  if (preGate.kind === "latched") {
    return Promise.resolve({ ok: false, failure: preGate.failure });
  }
  if (!options.runtime.isReadyState) {
    return Promise.resolve({
      ok: false,
      failure: _cloneFailure(NOT_READY_FAILURE),
    });
  }
  return undefined;
}

type EnqueueBeforeAttemptOptions = {
  runtime: SessionRuntime;
  signal: AbortSignal | undefined;
  attemptToken: SessionReservationToken;
  isExplicitToken: boolean;
};

/** Enqueues one serialized `"request"` readiness check for an attempt. */
function _enqueueBeforeAttempt(
  options: Readonly<EnqueueBeforeAttemptOptions>,
): Promise<SessionCheckOutcome> {
  const { runtime, signal, attemptToken, isExplicitToken } = options;
  runtime.pendingAttempts.add(attemptToken);
  _clearIdleTimer(runtime);
  const waiter = _acquireWaiter(runtime);
  const releasePending = () => {
    runtime.pendingAttempts.delete(attemptToken);
    waiter.release();
    waiter.publishOnce({ skipIfLatched: true });
  };
  return _enqueueSerializedOperation({
    runtime,
    phase: "request",
    callerSignal: signal,
    getAllowRenew: () => {
      const excludingToken = isExplicitToken
        ? attemptToken
        : runtime.defaultGenerationToken;
      return !_hasOtherActiveStream({ runtime, excludingToken });
    },
    onEarlyAbort: () => {
      releasePending();
      _syncIdleTimer(runtime);
    },
    onSuccess: (resident) => {
      _recordRequestResident({ runtime, resident });
      _commitAttemptReservation({ runtime, attemptToken, isExplicitToken });
      waiter.release();
      waiter.publishOnce();
    },
    onFinally: releasePending,
  });
}

/** Reserves generation synchronously, awaits prior work, and checks request. */
function _runBeforeAttempt(
  options: Readonly<{
    runtime: SessionRuntime;
    signalOrOptions: AbortSignal | Readonly<BeforeAttemptOptions> | undefined;
  }>,
): Promise<SessionCheckOutcome> {
  const { runtime } = options;
  const { signal, reservationToken } = _normalizeBeforeAttemptInput(
    options.signalOrOptions,
  );
  const blocked = _resolveReadyPreGate({ runtime, callerSignal: signal });
  if (blocked !== undefined) {
    return blocked;
  }
  return _enqueueBeforeAttempt({
    runtime,
    signal,
    attemptToken: reservationToken ?? {},
    isExplicitToken: reservationToken !== undefined,
  });
}

/** Updates `lastVerifiedInput` when `verifiedInput` is a positive safe int. */
function _applyVerifiedInput(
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

/** Commits verified resident, accepted input count, and reservation release. */
function _applyCompletedAttempt(
  options: Readonly<ApplyCompletedAttemptOptions>,
): void {
  const {
    runtime,
    resident,
    verifiedInput,
    completingToken,
    logicalHoldToClear,
    allowRenew,
  } = options;
  runtime.pendingLongerLeaseBaseline = undefined;
  runtime.lastResident = resident;
  if (allowRenew) {
    runtime.needsDeferredComplete = false;
    _settleRenewalWaitersSuccess({ runtime, resident });
  } else {
    runtime.needsDeferredComplete = true;
  }
  _applyVerifiedInput({ runtime, verifiedInput });
  _settleReservationToken({ runtime, token: completingToken });
  _clearMatchingLogicalHold({ runtime, expectedToken: logicalHoldToClear });
  _publishCurrentStatus(runtime);
}

type ParkRenewalWaiterOptions = {
  runtime: SessionRuntime;
  callerSignal: AbortSignal | undefined;
  verifiedInput: number | undefined;
  logicalHoldToClear: SessionReservationToken | undefined;
};

/** Parks a completing caller until sibling streams drain and renewal runs. */
function _parkRenewalWaiter(
  options: Readonly<ParkRenewalWaiterOptions>,
): Promise<SessionCheckOutcome> {
  const { runtime, callerSignal, verifiedInput, logicalHoldToClear } = options;
  if (callerSignal?.aborted) {
    _clearMatchingLogicalHold({ runtime, expectedToken: logicalHoldToClear });
    _syncIdleTimer(runtime);
    const rejected = Promise.reject(_toAbortError(callerSignal.reason));
    void rejected.catch(_noop);
    return rejected;
  }
  const waiterPromise = new Promise<SessionCheckOutcome>((resolve, reject) => {
    const waiter: RenewalWaiter = {
      verifiedInput,
      logicalHoldToClear,
      detachAbort: _noop,
      resolve,
      reject,
    };
    if (callerSignal !== undefined) {
      const onAbort = (): void => {
        runtime.pendingRenewalWaiters.delete(waiter);
        _clearMatchingLogicalHold({
          runtime,
          expectedToken: logicalHoldToClear,
        });
        _syncIdleTimer(runtime);
        reject(_toAbortError(callerSignal.reason));
      };
      waiter.detachAbort = () => {
        callerSignal.removeEventListener("abort", onAbort);
      };
      callerSignal.addEventListener("abort", onAbort, { once: true });
    }
    runtime.pendingRenewalWaiters.add(waiter);
  });
  void waiterPromise.catch(_noop);
  return waiterPromise;
}

type CompleteWithDeferredRenewalOptions = {
  runtime: SessionRuntime;
  resident: VerifiedResidentSnapshot;
  verifiedInput: number | undefined;
  completingToken: SessionReservationToken | undefined;
  logicalHoldToClear: SessionReservationToken | undefined;
  callerSignal: AbortSignal | undefined;
  combinedSignal: AbortSignal;
  stopRacing: () => void;
};

/** Executes immediate final renewal when siblings already drained. */
async function _runImmediateFinalRenewal(
  options: Readonly<CompleteWithDeferredRenewalOptions>,
): Promise<PhaseCheckResolution> {
  const { runtime, verifiedInput, logicalHoldToClear, callerSignal } = options;
  const renewed = await runtime.check({
    phase: "complete",
    signal: options.combinedSignal,
    previous: _getPreviousResidentForCheck(runtime),
    allowRenew: true,
  });
  const postGate = _checkOperationGate({ runtime, callerSignal });
  if (postGate.kind === "latched") {
    return {
      kind: "outcome",
      outcome: { ok: false, failure: postGate.failure },
    };
  }
  if (!renewed.ok) {
    return _resolveFailedCheck({
      runtime,
      result: renewed,
      stopRacing: options.stopRacing,
    });
  }
  if (renewed.value.needsRenewal) {
    return _resolveFailedCheck({
      runtime,
      result: _createUnrenewedLeaseFailure(),
      stopRacing: options.stopRacing,
    });
  }
  _applyCompletedAttempt({
    runtime,
    resident: renewed.value,
    verifiedInput,
    completingToken: undefined,
    logicalHoldToClear,
    allowRenew: true,
  });
  return {
    kind: "outcome",
    outcome: { ok: true, resident: _cloneResident(renewed.value) },
  };
}

/** Runs immediate renewal if siblings drained, or parks waiter until ready. */
function _completeAfterDeferredRenewal(
  options: Readonly<CompleteWithDeferredRenewalOptions>,
): Promise<PhaseCheckResolution> | PhaseCheckResolution {
  const { runtime, resident, completingToken } = options;
  runtime.pendingLongerLeaseBaseline = undefined;
  runtime.lastResident = resident;
  runtime.needsDeferredComplete = true;
  _settleReservationToken({ runtime, token: completingToken });
  if (runtime.activeReservations.size > 0) {
    return {
      kind: "deferred",
      waiterPromise: _parkRenewalWaiter({
        runtime,
        callerSignal: options.callerSignal,
        verifiedInput: options.verifiedInput,
        logicalHoldToClear: options.logicalHoldToClear,
      }),
    };
  }
  return _runImmediateFinalRenewal(options);
}

/** Tracks an open `complete` call and returns an idempotent cleanup handle. */
function _trackCompletingCall(
  options: Readonly<{
    runtime: SessionRuntime;
    token: SessionReservationToken | undefined;
  }>,
): () => void {
  const call: CompletingCall = { token: options.token };
  options.runtime.pendingCompletes.add(call);
  return () => {
    options.runtime.pendingCompletes.delete(call);
  };
}

type EnqueueCompleteOptions = {
  runtime: SessionRuntime;
  callerSignal: AbortSignal | undefined;
  completingToken: SessionReservationToken | undefined;
  logicalHoldToClear: SessionReservationToken | undefined;
  verifiedInput: number | undefined;
};

/** Releases a completing attempt's reservation when aborted before proof. */
function _abortPendingComplete(
  options: Readonly<{
    runtime: SessionRuntime;
    completingToken: SessionReservationToken | undefined;
    logicalHoldToClear: SessionReservationToken | undefined;
    clearCall: () => void;
  }>,
): void {
  const { runtime, completingToken, logicalHoldToClear, clearCall } = options;
  clearCall();
  if (
    completingToken !== undefined &&
    !_isTokenCompleting({ runtime, token: completingToken })
  ) {
    _settleReservationToken({ runtime, token: completingToken });
  }
  _clearMatchingLogicalHold({ runtime, expectedToken: logicalHoldToClear });
  _syncIdleTimer(runtime);
}

/** Handles post-proof completion, deferring acceptance when renewal is due. */
function _handleCompleteProofSuccess(
  options: Readonly<
    CompleteWithDeferredRenewalOptions & { allowRenew: boolean }
  >,
): Promise<PhaseCheckResolution> | PhaseCheckResolution | undefined {
  if (options.resident.needsRenewal) {
    if (options.allowRenew) {
      return _resolveFailedCheck({
        runtime: options.runtime,
        result: _createUnrenewedLeaseFailure(),
        stopRacing: options.stopRacing,
      });
    }
    return _completeAfterDeferredRenewal(options);
  }
  _applyCompletedAttempt(options);
  return undefined;
}

/** Enqueues one serialized post-chat completion on the session tail. */
function _enqueueCompleteCheck(
  options: Readonly<EnqueueCompleteOptions>,
): Promise<SessionCheckOutcome> {
  const { runtime, callerSignal, completingToken, logicalHoldToClear } =
    options;
  const clearCall = _trackCompletingCall({ runtime, token: completingToken });
  _clearIdleTimer(runtime);
  return _enqueueSerializedOperation({
    runtime,
    phase: "complete",
    callerSignal,
    getAllowRenew: () => {
      return !_hasOtherActiveStream({
        runtime,
        excludingToken: completingToken,
      });
    },
    onEarlyAbort: () => {
      _abortPendingComplete({
        runtime,
        completingToken,
        logicalHoldToClear,
        clearCall,
      });
    },
    onSuccess: (resident, allowRenew, combinedSignal, stopRacing) => {
      return _handleCompleteProofSuccess({
        ...options,
        resident,
        allowRenew,
        combinedSignal,
        stopRacing,
      });
    },
    onFinally: clearCall,
  });
}

/** Runs mandatory post-chat check/renewal and accepts verified input. */
function _runComplete(
  options: Readonly<{
    runtime: SessionRuntime;
    completeOptions: Readonly<CompleteAttemptOptions> | undefined;
  }>,
): Promise<SessionCheckOutcome> {
  const { runtime, completeOptions } = options;
  const callerSignal = completeOptions?.signal;
  const blocked = _resolveReadyPreGate({ runtime, callerSignal });
  if (blocked !== undefined) {
    return blocked;
  }
  const explicitToken = completeOptions?.reservationToken;
  return _enqueueCompleteCheck({
    runtime,
    callerSignal,
    completingToken: explicitToken ?? runtime.defaultGenerationToken,
    logicalHoldToClear:
      explicitToken === undefined ? runtime.logicalHoldToken : undefined,
    verifiedInput: completeOptions?.verifiedInput,
  });
}

/** Synchronously holds a logical preparation slot and cancels idle timer. */
function _reserveAttempt(runtime: SessionRuntime): boolean {
  if (!_isSessionReady(runtime)) {
    return false;
  }
  runtime.logicalHoldToken ??= {};
  _clearIdleTimer(runtime);
  return true;
}

/** Releases one active generation reservation and syncs status and timer. */
function _cancelAttempt(
  options: Readonly<{
    runtime: SessionRuntime;
    reservationToken: SessionReservationToken | undefined;
  }>,
): void {
  const { runtime, reservationToken } = options;
  if (!_isCurrentAlive(runtime)) {
    return;
  }
  const targetToken = reservationToken ?? runtime.defaultGenerationToken;
  const hadReservation = _settleReservationToken({
    runtime,
    token: targetToken,
  });
  const hadLogicalHold =
    reservationToken === undefined && runtime.logicalHoldToken !== undefined;
  if (hadLogicalHold) {
    runtime.logicalHoldToken = undefined;
  }
  if (targetToken !== undefined) {
    runtime.pendingCompletes.forEach((entry) => {
      if (entry.token === targetToken) {
        runtime.pendingCompletes.delete(entry);
      }
    });
  }
  if (
    (hadReservation || hadLogicalHold) &&
    runtime.owner.getFailure() === undefined
  ) {
    _publishCurrentStatus(runtime);
  }
  _syncIdleTimer(runtime);
}

/** Disposes `runtime`, releasing ownership before aborting and clearing UI. */
function _disposeRuntime(runtime: SessionRuntime): Promise<void> {
  const wasCurrent = runtime.owner.release(runtime.identity);
  _teardownLocalState({ runtime, reason: "Magpie session disposed." });
  if (wasCurrent && runtime.owner.getCurrent() === undefined) {
    runtime.publish(undefined);
  }
  return _runDisposeHookOnce(runtime);
}

/** Creates the default global-timer clock supporting fake timers and unref. */
export function createDefaultSessionClock(): SessionClock {
  return {
    setTimeout: (callback, delayMs) => {
      const handle = globalThis.setTimeout(callback, delayMs);
      handle.unref?.();
      return handle;
    },
    clearTimeout: (handle) => {
      globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  };
}

/**
 * Creates a process-scoped owner tracking only the current child session
 * identity and the first latched runtime failure across replacements.
 */
export function createSessionOwner(): SessionOwner {
  let currentIdentity: object | undefined;
  let currentCancel: (() => void) | undefined;
  let firstFailure: SessionFailure | undefined;

  return {
    isCurrent: (identity) => {
      return currentIdentity === identity;
    },
    getCurrent: () => {
      return currentIdentity;
    },
    getFailure: () => {
      return firstFailure === undefined
        ? undefined
        : _cloneFailure(firstFailure);
    },
    latchFailure: (failure) => {
      if (firstFailure !== undefined) {
        return { latchedNow: false, failure: _cloneFailure(firstFailure) };
      }
      firstFailure = _cloneFailure(failure);
      return { latchedNow: true, failure: _cloneFailure(firstFailure) };
    },
    claim: (options) => {
      const priorCancel = currentCancel;
      currentIdentity = options.identity;
      currentCancel = options.onSuperseded;
      if (priorCancel !== undefined) {
        priorCancel();
      }
    },
    release: (identity) => {
      if (currentIdentity !== identity) {
        return false;
      }
      currentIdentity = undefined;
      currentCancel = undefined;
      return true;
    },
  };
}

/**
 * Creates a child-only readiness checker backed by Task 3's `ensureReady`.
 *
 * Rejects `"launch"` defensively at runtime as well as in the type system,
 * omits available memory reads, and leaves adapter closure to the owner.
 */
export function createReadinessCheck(
  options: Readonly<CreateReadinessCheckOptions>,
): SessionCheck {
  return (request) => {
    if ((request.phase as string) === "launch") {
      throw new Error("Child session checks cannot run the launch phase.");
    }
    return ensureReady({
      phase: request.phase,
      signal: request.signal,
      previous: request.previous,
      allowRenew: request.allowRenew,
      dependencies: {
        ollama: options.ollama,
        now: options.now,
        onWarning: options.onWarning,
      },
    });
  };
}

/** Creates a mutable point-in-time state snapshot for `session.getSnapshot`. */
function _createStateSnapshot(
  runtime: Readonly<SessionRuntime>,
): SessionStateSnapshot {
  const failure = runtime.owner.getFailure();
  return {
    health: _resolveHealth(runtime),
    resident:
      runtime.lastResident === undefined
        ? undefined
        : _cloneResident(runtime.lastResident),
    lastVerifiedInput: runtime.lastVerifiedInput,
    isGenerating: _isGenerationReserved(runtime),
    isReady: _isSessionReady(runtime),
    isDisposed: runtime.isDisposed,
    failure,
  };
}

/** Builds the read-only query methods of a `ChildSession`. */
function _createSessionQueries(
  runtime: Readonly<SessionRuntime>,
): Pick<
  ChildSession,
  | "identity"
  | "signal"
  | "isCurrent"
  | "isReady"
  | "isBlocked"
  | "getFailure"
  | "getSnapshot"
  | "getStatus"
> {
  return {
    identity: runtime.identity,
    signal: runtime.controller.signal,
    isCurrent: () => {
      return _isCurrentAlive(runtime);
    },
    isReady: () => {
      return _isSessionReady(runtime);
    },
    isBlocked: () => {
      return !_isSessionReady(runtime);
    },
    getFailure: () => {
      return runtime.owner.getFailure();
    },
    getSnapshot: () => {
      return _createStateSnapshot(runtime);
    },
    getStatus: () => {
      return _formatCurrentStatus(runtime);
    },
  };
}

/** Builds the public `ChildSession` facade bound to `runtime`. */
function _createSessionFacade(runtime: SessionRuntime): ChildSession {
  return {
    ..._createSessionQueries(runtime),
    start: (signal) => {
      return _runStart({ runtime, signal });
    },
    reserveAttempt: () => {
      return _reserveAttempt(runtime);
    },
    beforeAttempt: (signalOrOptions) => {
      return _runBeforeAttempt({ runtime, signalOrOptions });
    },
    complete: (completeOptions) => {
      return _runComplete({ runtime, completeOptions });
    },
    cancelAttempt: (reservationToken) => {
      _cancelAttempt({ runtime, reservationToken });
    },
    fail: (failure) => {
      return _latchFailure({ runtime, failure });
    },
    dispose: () => {
      return _disposeRuntime(runtime);
    },
  };
}

/** Creates the initial mutable `SessionRuntime` record for `createSession`. */
function _createSessionRuntime(
  options: Readonly<CreateSessionOptions>,
): SessionRuntime {
  return {
    identity: {},
    owner: options.owner,
    check: options.check,
    clock: options.clock ?? createDefaultSessionClock(),
    publish: options.publish,
    onFailure: options.onFailure,
    onDispose: options.onDispose,
    controller: new AbortController(),
    tail: Promise.resolve(),
    idleTimer: undefined,
    lastResident: undefined,
    pendingLongerLeaseBaseline: undefined,
    lastVerifiedInput: undefined,
    logicalHoldToken: undefined,
    defaultGenerationToken: undefined,
    activeReservations: new Set(),
    needsDeferredComplete: false,
    pendingRenewalWaiters: new Set(),
    pendingCompletes: new Set(),
    pendingAttempts: new Set(),
    isReadyState: false,
    isDisposed: false,
    activeWaiters: 0,
    pendingOperations: 0,
    disposePromise: undefined,
  };
}

/**
 * Creates a serialized child session coordinator owning one `AbortController`,
 * promise tail, unreferenced 2m idle timer, generation reservation, last
 * verified resident, and last verified input count.
 */
export function createSession(
  options: Readonly<CreateSessionOptions>,
): ChildSession {
  const runtime = _createSessionRuntime(options);
  runtime.owner.claim({
    identity: runtime.identity,
    onSuperseded: () => {
      _teardownLocalState({ runtime, reason: "Magpie session replaced." });
      void _runDisposeHookOnce(runtime).catch(_noop);
    },
  });
  const existingFailure = runtime.owner.getFailure();
  if (existingFailure !== undefined) {
    runtime.controller.abort(_createSessionAbortError(existingFailure.message));
  }
  _publishCurrentStatus(runtime);
  return _createSessionFacade(runtime);
}
