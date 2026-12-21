import type { ReadinessResult } from "../readiness/readiness.ts";
import type {
  AbortedOutcomeOptions,
  AbortResolutionOptions,
  CheckRejectionOptions,
  ExecutePhaseCheckOptions,
  PhaseCheckResolution,
  PreGateResult,
  RaceWithSignalOptions,
  SerializedOperationOptions,
  SessionCheckOutcome,
  SessionFailure,
  SessionRuntime,
} from "./session.types.ts";
import {
  latchFailure,
  scheduleOnTail,
  syncIdleTimer,
} from "./sessionLifecycleHelpers.ts";
import {
  cloneFailure,
  cloneResident,
  combineSignals,
  createUnexpectedCheckFailure,
  getPreviousResidentForCheck,
  isCurrentAlive,
  noop,
  NOT_READY_FAILURE,
  readinessFailureToSessionFailure,
  toAbortError,
} from "./sessionStateHelpers.ts";

/** Classifies a thrown exception from `runtime.check`, latching if current. */
function _onCheckRejection(
  options: Readonly<CheckRejectionOptions>,
): SessionCheckOutcome {
  if (options.callerSignal?.aborted) {
    throw toAbortError(options.callerSignal.reason);
  }
  if (!isCurrentAlive(options.runtime)) {
    throw options.error;
  }
  const existingFailure = options.runtime.owner.getFailure();
  if (existingFailure !== undefined) {
    return { ok: false, failure: existingFailure };
  }
  if (options.runtime.controller.signal.aborted) {
    throw toAbortError(options.runtime.controller.signal.reason);
  }
  latchFailure({
    runtime: options.runtime,
    failure: createUnexpectedCheckFailure({
      phase: options.phase,
      cause: options.error,
    }),
  });
  throw options.error;
}

/** Evaluates pre-check latch and ready-state gates before running I/O. */
function _checkPhaseEntry(
  options: Readonly<ExecutePhaseCheckOptions>,
): PhaseCheckResolution | undefined {
  const preGate = checkOperationGate(options);
  if (preGate.kind === "latched") {
    return {
      kind: "outcome",
      outcome: { ok: false, failure: preGate.failure },
    };
  }
  if (options.phase !== "start" && !options.runtime.isReadyState) {
    return {
      kind: "outcome",
      outcome: { ok: false, failure: cloneFailure(NOT_READY_FAILURE) },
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
  const postGate = checkOperationGate(checkOptions);
  if (postGate.kind === "latched") {
    return {
      kind: "outcome",
      outcome: { ok: false, failure: postGate.failure },
    };
  }
  if (!result.ok) {
    return latchFailedCheck({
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
      outcome: { ok: true, resident: cloneResident(result.value) },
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
      previous: getPreviousResidentForCheck(options.runtime),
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
      outcome: _onCheckRejection({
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
    options.reject(toAbortError(options.callerSignal.reason));
    return;
  }
  if (!isCurrentAlive(options.runtime)) {
    options.reject(toAbortError(options.runtime.controller.signal.reason));
    return;
  }
  const latched = options.runtime.owner.getFailure();
  if (latched !== undefined) {
    options.resolve({ ok: false, failure: latched });
    return;
  }
  options.reject(toAbortError(options.combinedSignal.reason));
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
      stopRacing: noop,
    };
  }
  let settled = false;
  let detachAbort: () => void = noop;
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

/** Runs one queued phase check and releases tail bookkeeping in `finally`. */
async function _runSerializedTask(
  options: Readonly<ExecutePhaseCheckOptions & { onFinally: () => void }>,
): Promise<PhaseCheckResolution> {
  try {
    return await _executePhaseCheck(options);
  } finally {
    options.onFinally();
    options.runtime.pendingOperations -= 1;
    syncIdleTimer(options.runtime);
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

/** Checks ownership, caller abort, and latch before or after an await. */
export function checkOperationGate(
  options: Readonly<{
    runtime: Readonly<SessionRuntime>;
    callerSignal: AbortSignal | undefined;
  }>,
): { kind: "ok" } | { kind: "latched"; failure: SessionFailure } {
  if (options.callerSignal?.aborted) {
    throw toAbortError(options.callerSignal.reason);
  }
  if (!isCurrentAlive(options.runtime)) {
    throw toAbortError(options.runtime.controller.signal.reason);
  }
  const existingFailure = options.runtime.owner.getFailure();
  if (existingFailure !== undefined) {
    return { kind: "latched", failure: existingFailure };
  }
  if (options.runtime.controller.signal.aborted) {
    throw toAbortError(options.runtime.controller.signal.reason);
  }
  return { kind: "ok" };
}

/** Evaluates pre-entry abort, ownership, and latch without throwing sync. */
export function tryPreGate(
  options: Readonly<{
    runtime: Readonly<SessionRuntime>;
    callerSignal: AbortSignal | undefined;
  }>,
): PreGateResult {
  try {
    return checkOperationGate(options);
  } catch (error: unknown) {
    return { kind: "rejected", error: toAbortError(error) };
  }
}

/** Returns an early settled Promise when a non-start call is pre-blocked. */
export function checkReadyPreGate(
  options: Readonly<{
    runtime: Readonly<SessionRuntime>;
    callerSignal: AbortSignal | undefined;
  }>,
): Promise<SessionCheckOutcome> | undefined {
  const preGate = tryPreGate(options);
  if (preGate.kind === "rejected") {
    return Promise.reject(preGate.error);
  }
  if (preGate.kind === "latched") {
    return Promise.resolve({ ok: false, failure: preGate.failure });
  }
  if (!options.runtime.isReadyState) {
    return Promise.resolve({
      ok: false,
      failure: cloneFailure(NOT_READY_FAILURE),
    });
  }
  return undefined;
}

/** Converts a failed `ReadinessResult` into a latched outcome resolution. */
export function latchFailedCheck(
  options: Readonly<{
    runtime: SessionRuntime;
    result: Readonly<Extract<ReadinessResult, { ok: false }>>;
    stopRacing: () => void;
  }>,
): PhaseCheckResolution {
  options.stopRacing();
  const failure = readinessFailureToSessionFailure(options.result);
  return {
    kind: "outcome",
    outcome: {
      ok: false,
      failure: latchFailure({ runtime: options.runtime, failure }) ?? failure,
    },
  };
}

/** Enqueues a caller-driven verification operation on the serialized tail. */
export function enqueueSerializedOperation(
  options: Readonly<SerializedOperationOptions>,
): Promise<SessionCheckOutcome> {
  const { runtime, callerSignal } = options;
  const combinedSignal = combineSignals({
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
  let detachRace: () => void = noop;
  const queuedPromise = scheduleOnTail({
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
