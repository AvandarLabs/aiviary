import type {
  AbortPendingCompleteOptions,
  ApplyCompletedAttemptOptions,
  CompleteAttemptOptions,
  CompleteWithDeferredRenewalOptions,
  CompletingCall,
  EnqueueCompleteOptions,
  ParkRenewalWaiterOptions,
  PhaseCheckResolution,
  RenewalWaiter,
  SessionCheckOutcome,
  SessionReservationToken,
  SessionRuntime,
} from "./session.types.ts";
import {
  settleRenewalWaitersSuccess,
  syncIdleTimer,
} from "./sessionLifecycleHelpers.ts";
import {
  checkOperationGate,
  checkReadyPreGate,
  enqueueSerializedOperation,
  latchFailedCheck,
} from "./sessionQueueHelpers.ts";
import {
  applyVerifiedInput,
  clearIdleTimer,
  clearMatchingLogicalHold,
  cloneResident,
  createUnrenewedLeaseFailure,
  getPreviousResidentForCheck,
  hasOtherActiveStream,
  isTokenCompleting,
  noop,
  publishCurrentStatus,
  settleReservationToken,
  toAbortError,
} from "./sessionStateHelpers.ts";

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
    settleRenewalWaitersSuccess({ runtime, resident });
  } else {
    runtime.needsDeferredComplete = true;
  }
  applyVerifiedInput({ runtime, verifiedInput });
  settleReservationToken({ runtime, token: completingToken });
  clearMatchingLogicalHold({ runtime, expectedToken: logicalHoldToClear });
  publishCurrentStatus(runtime);
}

/** Parks a completing caller until sibling streams drain and renewal runs. */
function _parkRenewalWaiter(
  options: Readonly<ParkRenewalWaiterOptions>,
): Promise<SessionCheckOutcome> {
  const { runtime, callerSignal, verifiedInput, logicalHoldToClear } = options;
  if (callerSignal?.aborted) {
    clearMatchingLogicalHold({ runtime, expectedToken: logicalHoldToClear });
    syncIdleTimer(runtime);
    const rejected = Promise.reject(toAbortError(callerSignal.reason));
    void rejected.catch(noop);
    return rejected;
  }
  const waiterPromise = new Promise<SessionCheckOutcome>((resolve, reject) => {
    const waiter: RenewalWaiter = {
      verifiedInput,
      logicalHoldToClear,
      detachAbort: noop,
      resolve,
      reject,
    };
    if (callerSignal !== undefined) {
      const onAbort = (): void => {
        runtime.pendingRenewalWaiters.delete(waiter);
        clearMatchingLogicalHold({
          runtime,
          expectedToken: logicalHoldToClear,
        });
        syncIdleTimer(runtime);
        reject(toAbortError(callerSignal.reason));
      };
      waiter.detachAbort = () => {
        callerSignal.removeEventListener("abort", onAbort);
      };
      callerSignal.addEventListener("abort", onAbort, { once: true });
    }
    runtime.pendingRenewalWaiters.add(waiter);
  });
  void waiterPromise.catch(noop);
  return waiterPromise;
}

/** Executes immediate final renewal when siblings already drained. */
async function _runImmediateFinalRenewal(
  options: Readonly<CompleteWithDeferredRenewalOptions>,
): Promise<PhaseCheckResolution> {
  const { runtime, verifiedInput, logicalHoldToClear, callerSignal } = options;
  const renewed = await runtime.check({
    phase: "complete",
    signal: options.combinedSignal,
    previous: getPreviousResidentForCheck(runtime),
    allowRenew: true,
  });
  const postGate = checkOperationGate({ runtime, callerSignal });
  if (postGate.kind === "latched") {
    return {
      kind: "outcome",
      outcome: { ok: false, failure: postGate.failure },
    };
  }
  if (!renewed.ok) {
    return latchFailedCheck({
      runtime,
      result: renewed,
      stopRacing: options.stopRacing,
    });
  }
  if (renewed.value.needsRenewal) {
    return latchFailedCheck({
      runtime,
      result: createUnrenewedLeaseFailure(),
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
    outcome: { ok: true, resident: cloneResident(renewed.value) },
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
  settleReservationToken({ runtime, token: completingToken });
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

/** Releases a completing attempt's reservation when aborted before proof. */
function _abortPendingComplete(
  options: Readonly<AbortPendingCompleteOptions>,
): void {
  const { runtime, completingToken, logicalHoldToClear, clearCall } = options;
  clearCall();
  if (
    completingToken !== undefined &&
    !isTokenCompleting({ runtime, token: completingToken })
  ) {
    settleReservationToken({ runtime, token: completingToken });
  }
  clearMatchingLogicalHold({ runtime, expectedToken: logicalHoldToClear });
  syncIdleTimer(runtime);
}

/** Settles post-proof completion, deferring acceptance when renewal is due. */
function _settleCompleteProofSuccess(
  options: Readonly<
    CompleteWithDeferredRenewalOptions & { allowRenew: boolean }
  >,
): Promise<PhaseCheckResolution> | PhaseCheckResolution | undefined {
  if (options.resident.needsRenewal) {
    if (options.allowRenew) {
      return latchFailedCheck({
        runtime: options.runtime,
        result: createUnrenewedLeaseFailure(),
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
  clearIdleTimer(runtime);
  return enqueueSerializedOperation({
    runtime,
    phase: "complete",
    callerSignal,
    getAllowRenew: () => {
      return !hasOtherActiveStream({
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
      return _settleCompleteProofSuccess({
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
export function runSessionComplete(
  options: Readonly<{
    runtime: SessionRuntime;
    completeOptions: Readonly<CompleteAttemptOptions> | undefined;
  }>,
): Promise<SessionCheckOutcome> {
  const { runtime, completeOptions } = options;
  const callerSignal = completeOptions?.signal;
  const blocked = checkReadyPreGate({ runtime, callerSignal });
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
