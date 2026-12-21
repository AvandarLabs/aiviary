import { ensureReady } from "../readiness/readiness.ts";
import { runSessionComplete } from "./runSessionComplete.ts";
import type {
  BeforeAttemptOptions,
  ChildReadinessPhase,
  ChildSession,
  CompleteAttemptOptions,
  CreateReadinessCheckOptions,
  CreateSessionOptions,
  SessionCheck,
  SessionCheckOutcome,
  SessionCheckRequest,
  SessionClock,
  SessionFailure,
  SessionOwner,
  SessionReservationToken,
  SessionRuntime,
  SessionStateSnapshot,
  SessionTimerHandle,
} from "./session.types.ts";
import {
  cancelAttempt,
  reserveAttempt,
  runBeforeAttempt,
  runStart,
} from "./sessionAttemptHelpers.ts";
import {
  disposeRuntime,
  latchFailure,
  runDisposeHookOnce,
  teardownLocalState,
} from "./sessionLifecycleHelpers.ts";
import {
  cloneFailure,
  cloneResident,
  createSessionAbortError,
  formatCurrentStatus,
  isCurrentAlive,
  isGenerationReserved,
  isSessionReady,
  noop,
  publishCurrentStatus,
  selectSessionHealth,
  SESSION_IDLE_HEARTBEAT_MS,
} from "./sessionStateHelpers.ts";

export { SESSION_IDLE_HEARTBEAT_MS };

export type {
  BeforeAttemptOptions,
  ChildReadinessPhase,
  ChildSession,
  CompleteAttemptOptions,
  CreateReadinessCheckOptions,
  CreateSessionOptions,
  SessionCheck,
  SessionCheckOutcome,
  SessionCheckRequest,
  SessionClock,
  SessionFailure,
  SessionOwner,
  SessionReservationToken,
  SessionStateSnapshot,
  SessionTimerHandle,
};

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
        : cloneFailure(firstFailure);
    },
    latchFailure: (failure) => {
      if (firstFailure !== undefined) {
        return { latchedNow: false, failure: cloneFailure(firstFailure) };
      }
      firstFailure = cloneFailure(failure);
      return { latchedNow: true, failure: cloneFailure(firstFailure) };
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
 * Creates a child-only readiness checker backed by `ensureReady`, rejecting
 * `"launch"` defensively at runtime and omitting available memory reads.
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
    health: selectSessionHealth(runtime),
    resident:
      runtime.lastResident === undefined
        ? undefined
        : cloneResident(runtime.lastResident),
    lastVerifiedInput: runtime.lastVerifiedInput,
    isGenerating: isGenerationReserved(runtime),
    isReady: isSessionReady(runtime),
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
      return isCurrentAlive(runtime);
    },
    isReady: () => {
      return isSessionReady(runtime);
    },
    isBlocked: () => {
      return !isSessionReady(runtime);
    },
    getFailure: () => {
      return runtime.owner.getFailure();
    },
    getSnapshot: () => {
      return _createStateSnapshot(runtime);
    },
    getStatus: () => {
      return formatCurrentStatus(runtime);
    },
  };
}

/** Builds the public `ChildSession` facade bound to `runtime`. */
function _createSessionFacade(runtime: SessionRuntime): ChildSession {
  return {
    ..._createSessionQueries(runtime),
    start: (signal) => {
      return runStart({ runtime, signal });
    },
    reserveAttempt: () => {
      return reserveAttempt(runtime);
    },
    beforeAttempt: (signalOrOptions) => {
      return runBeforeAttempt({ runtime, signalOrOptions });
    },
    complete: (completeOptions) => {
      return runSessionComplete({ runtime, completeOptions });
    },
    cancelAttempt: (reservationToken) => {
      cancelAttempt({ runtime, reservationToken });
    },
    fail: (failure) => {
      return latchFailure({ runtime, failure });
    },
    dispose: () => {
      return disposeRuntime(runtime);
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
      teardownLocalState({ runtime, reason: "Magpie session replaced." });
      void runDisposeHookOnce(runtime).catch(noop);
    },
  });
  const existingFailure = runtime.owner.getFailure();
  if (existingFailure !== undefined) {
    runtime.controller.abort(createSessionAbortError(existingFailure.message));
  }
  publishCurrentStatus(runtime);
  return _createSessionFacade(runtime);
}
