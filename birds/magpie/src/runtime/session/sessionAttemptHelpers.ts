import type {
  BeforeAttemptOptions,
  EnqueueBeforeAttemptOptions,
  SessionCheckOutcome,
  SessionReservationToken,
  SessionRuntime,
} from "./session.types.ts";
import { acquireWaiter, syncIdleTimer } from "./sessionLifecycleHelpers.ts";
import {
  checkReadyPreGate,
  enqueueSerializedOperation,
  tryPreGate,
} from "./sessionQueueHelpers.ts";
import {
  clearIdleTimer,
  hasOtherActiveStream,
  isCurrentAlive,
  isSessionReady,
  isTokenCompleting,
  publishCurrentStatus,
  recordRequestResident,
  settleReservationToken,
} from "./sessionStateHelpers.ts";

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
    !isTokenCompleting({ runtime, token: priorDefault })
  ) {
    runtime.activeReservations.delete(priorDefault);
  }
  runtime.logicalHoldToken = undefined;
  runtime.defaultGenerationToken = attemptToken;
  runtime.activeReservations.add(attemptToken);
}

/** Enqueues one serialized `"request"` readiness check for an attempt. */
function _enqueueBeforeAttempt(
  options: Readonly<EnqueueBeforeAttemptOptions>,
): Promise<SessionCheckOutcome> {
  const { runtime, signal, attemptToken, isExplicitToken } = options;
  runtime.pendingAttempts.add(attemptToken);
  clearIdleTimer(runtime);
  const waiter = acquireWaiter(runtime);
  const releasePending = () => {
    runtime.pendingAttempts.delete(attemptToken);
    waiter.release();
    waiter.publishOnce({ skipIfLatched: true });
  };
  return enqueueSerializedOperation({
    runtime,
    phase: "request",
    callerSignal: signal,
    getAllowRenew: () => {
      const excludingToken = isExplicitToken
        ? attemptToken
        : runtime.defaultGenerationToken;
      return !hasOtherActiveStream({ runtime, excludingToken });
    },
    onEarlyAbort: () => {
      releasePending();
      syncIdleTimer(runtime);
    },
    onSuccess: (resident) => {
      recordRequestResident({ runtime, resident });
      _commitAttemptReservation({ runtime, attemptToken, isExplicitToken });
      waiter.release();
      waiter.publishOnce();
    },
    onFinally: releasePending,
  });
}

/** Runs child-only `start` verification and arms the idle timer on success. */
export function runStart(
  options: Readonly<{
    runtime: SessionRuntime;
    signal: AbortSignal | undefined;
  }>,
): Promise<SessionCheckOutcome> {
  const { runtime, signal } = options;
  const preGate = tryPreGate({ runtime, callerSignal: signal });
  if (preGate.kind === "rejected") {
    return Promise.reject(preGate.error);
  }
  if (preGate.kind === "latched") {
    return Promise.resolve({ ok: false, failure: preGate.failure });
  }
  clearIdleTimer(runtime);
  const waiter = acquireWaiter(runtime);
  return enqueueSerializedOperation({
    runtime,
    phase: "start",
    callerSignal: signal,
    onEarlyAbort: () => {
      waiter.release();
      waiter.publishOnce({ skipIfLatched: true });
      syncIdleTimer(runtime);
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

/** Reserves generation synchronously, awaits prior work, and checks request. */
export function runBeforeAttempt(
  options: Readonly<{
    runtime: SessionRuntime;
    signalOrOptions: AbortSignal | Readonly<BeforeAttemptOptions> | undefined;
  }>,
): Promise<SessionCheckOutcome> {
  const { runtime } = options;
  const { signal, reservationToken } = _normalizeBeforeAttemptInput(
    options.signalOrOptions,
  );
  const blocked = checkReadyPreGate({ runtime, callerSignal: signal });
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

/** Synchronously holds a logical preparation slot and cancels idle timer. */
export function reserveAttempt(runtime: SessionRuntime): boolean {
  if (!isSessionReady(runtime)) {
    return false;
  }
  runtime.logicalHoldToken ??= {};
  clearIdleTimer(runtime);
  return true;
}

/** Releases one active generation reservation and syncs status and timer. */
export function cancelAttempt(
  options: Readonly<{
    runtime: SessionRuntime;
    reservationToken: SessionReservationToken | undefined;
  }>,
): void {
  const { runtime, reservationToken } = options;
  if (!isCurrentAlive(runtime)) {
    return;
  }
  const targetToken = reservationToken ?? runtime.defaultGenerationToken;
  const hadReservation = settleReservationToken({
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
    publishCurrentStatus(runtime);
  }
  syncIdleTimer(runtime);
}
