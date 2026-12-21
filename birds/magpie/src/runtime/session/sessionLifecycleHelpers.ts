import type {
  ReadinessResult,
  VerifiedResidentSnapshot,
} from "../readiness/readiness.ts";
import type { SessionFailure, SessionRuntime } from "./session.types.ts";
import {
  applyVerifiedInput,
  canRunIdleHeartbeat,
  clearIdleTimer,
  clearMatchingLogicalHold,
  cloneFailure,
  cloneResident,
  createSessionAbortError,
  createUnexpectedCheckFailure,
  createUnrenewedLeaseFailure,
  getPreviousResidentForCheck,
  isCurrentAlive,
  isGenerationReserved,
  isSessionReady,
  noop,
  publishCurrentStatus,
  readinessFailureToSessionFailure,
  SESSION_IDLE_HEARTBEAT_MS,
} from "./sessionStateHelpers.ts";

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
    waiter.resolve({ ok: false, failure: cloneFailure(options.failure) });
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

/** Returns true when a background check can still apply its result. */
function _canApplyBackgroundCheck(runtime: Readonly<SessionRuntime>): boolean {
  return (
    isCurrentAlive(runtime) &&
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
    return canRunIdleHeartbeat(options.runtime);
  }
  return (
    isSessionReady(options.runtime) &&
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
    latchFailure({
      runtime,
      failure: readinessFailureToSessionFailure(result),
    });
    return;
  }
  if (phase === "complete" && result.value.needsRenewal) {
    latchFailure({
      runtime,
      failure: readinessFailureToSessionFailure(createUnrenewedLeaseFailure()),
    });
    return;
  }
  runtime.pendingLongerLeaseBaseline = undefined;
  runtime.lastResident = result.value;
  if (phase === "complete") {
    settleRenewalWaitersSuccess({ runtime, resident: result.value });
  }
  publishCurrentStatus(runtime);
}

/** Runs a queued background `"idle"` or deferred `"complete"` lease check. */
async function _runBackgroundCheck(
  options: Readonly<{ runtime: SessionRuntime; phase: "idle" | "complete" }>,
): Promise<void> {
  const { runtime, phase } = options;
  if (!_canRunBackgroundCheck({ runtime, phase })) {
    if (phase === "complete" && isSessionReady(runtime)) {
      runtime.needsDeferredComplete = true;
    }
    return;
  }
  try {
    const result = await runtime.check({
      phase,
      signal: runtime.controller.signal,
      previous: getPreviousResidentForCheck(runtime),
      allowRenew: true,
    });
    if (!_canApplyBackgroundCheck(runtime)) {
      return;
    }
    _applyBackgroundCheckResult({ runtime, phase, result });
  } catch (error: unknown) {
    if (_canApplyBackgroundCheck(runtime)) {
      latchFailure({
        runtime,
        failure: createUnexpectedCheckFailure({ phase, cause: error }),
      });
    }
  }
}

/** Queues a deferred `"complete"` check once all overlapping streams end. */
function _scheduleDeferredComplete(runtime: SessionRuntime): void {
  runtime.needsDeferredComplete = false;
  void scheduleOnTail({
    runtime,
    task: async () => {
      try {
        await _runBackgroundCheck({ runtime, phase: "complete" });
      } finally {
        runtime.pendingOperations -= 1;
        syncIdleTimer(runtime);
      }
    },
  });
}

/** Handles the single 2m idle timer firing by queueing a serialized check. */
function _onIdleTimerFired(runtime: SessionRuntime): void {
  runtime.idleTimer = undefined;
  if (!canRunIdleHeartbeat(runtime)) {
    return;
  }
  void scheduleOnTail({
    runtime,
    task: async () => {
      try {
        await _runBackgroundCheck({ runtime, phase: "idle" });
      } finally {
        runtime.pendingOperations -= 1;
        syncIdleTimer(runtime);
      }
    },
  });
}

/** Appends a task to the serialized promise tail, starting now if idle. */
export function scheduleOnTail<TResult>(
  options: Readonly<{ runtime: SessionRuntime; task: () => Promise<TResult> }>,
): Promise<TResult> {
  const { runtime, task } = options;
  const wasIdle = runtime.pendingOperations === 0;
  runtime.pendingOperations += 1;
  const queuedPromise = wasIdle ? task() : runtime.tail.then(task);
  runtime.tail = queuedPromise.then(noop, noop);
  return queuedPromise;
}

/** Resolves all parked renewal waiters after a renewing check succeeds. */
export function settleRenewalWaitersSuccess(
  options: Readonly<{
    runtime: SessionRuntime;
    resident: Readonly<VerifiedResidentSnapshot>;
  }>,
): void {
  const waiters = [...options.runtime.pendingRenewalWaiters];
  options.runtime.pendingRenewalWaiters.clear();
  waiters.forEach((waiter) => {
    waiter.detachAbort();
    applyVerifiedInput({
      runtime: options.runtime,
      verifiedInput: waiter.verifiedInput,
    });
    clearMatchingLogicalHold({
      runtime: options.runtime,
      expectedToken: waiter.logicalHoldToClear,
    });
    waiter.resolve({ ok: true, resident: cloneResident(options.resident) });
  });
}

/** Synchronizes the single unreferenced idle timer with session invariants. */
export function syncIdleTimer(runtime: SessionRuntime): void {
  if (
    !isSessionReady(runtime) ||
    runtime.controller.signal.aborted ||
    runtime.pendingOperations > 0
  ) {
    clearIdleTimer(runtime);
    return;
  }
  if (
    runtime.activeReservations.size === 0 &&
    (runtime.needsDeferredComplete || runtime.pendingRenewalWaiters.size > 0)
  ) {
    clearIdleTimer(runtime);
    _scheduleDeferredComplete(runtime);
    return;
  }
  if (isGenerationReserved(runtime)) {
    clearIdleTimer(runtime);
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
export function latchFailure(
  options: Readonly<{
    runtime: SessionRuntime;
    failure: Readonly<SessionFailure>;
  }>,
): SessionFailure | undefined {
  const { runtime, failure } = options;
  if (!isCurrentAlive(runtime)) {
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
  clearIdleTimer(runtime);
  _settleRenewalWaitersFailure({ runtime, failure: firstFailure });
  publishCurrentStatus(runtime);
  if (!runtime.controller.signal.aborted) {
    runtime.controller.abort(createSessionAbortError(firstFailure.message));
  }
  runtime.onFailure?.(cloneFailure(firstFailure));
  return firstFailure;
}

/** Invokes `runtime.onDispose` at most once and memoizes its promise. */
export function runDisposeHookOnce(runtime: SessionRuntime): Promise<void> {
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
export function teardownLocalState(
  options: Readonly<{ runtime: SessionRuntime; reason: string }>,
): void {
  const { runtime, reason } = options;
  const abortError = createSessionAbortError(reason);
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
  clearIdleTimer(runtime);
  _rejectRenewalWaiters({ runtime, error: abortError });
  if (!runtime.controller.signal.aborted) {
    runtime.controller.abort(abortError);
  }
}

/** Disposes `runtime`, releasing ownership before aborting and clearing UI. */
export function disposeRuntime(runtime: SessionRuntime): Promise<void> {
  const wasCurrent = runtime.owner.release(runtime.identity);
  teardownLocalState({ runtime, reason: "Magpie session disposed." });
  if (wasCurrent && runtime.owner.getCurrent() === undefined) {
    runtime.publish(undefined);
  }
  return runDisposeHookOnce(runtime);
}

/** Tracks an active waiter on `runtime` and deduplicates status updates. */
export function acquireWaiter(runtime: SessionRuntime): {
  release: () => void;
  publishOnce: (options?: Readonly<{ skipIfLatched?: boolean }>) => void;
} {
  let released = false;
  let published = false;
  runtime.activeWaiters += 1;
  publishCurrentStatus(runtime);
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
      publishCurrentStatus(runtime);
    },
  };
}
