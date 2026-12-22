import {
  AgentSession,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";

const _SESSION_ABORT_OBSERVER_SYMBOL = Symbol.for(
  "avandar.magpie.sessionAbortObserver.v1",
);

/** Callback registration invoked when a matching pi `AgentSession` aborts. */
export type SessionAbortObserverEntry = {
  getSessionManager: () => unknown;
  onAbort: () => void;
};

type SessionAbortFunction = (this: unknown, ...args: unknown[]) => unknown;

type SessionAbortObserverRecord = {
  originalAbort: SessionAbortFunction;
  wrapper: SessionAbortFunction;
  observers: Set<SessionAbortObserverEntry>;
};

type ObservableSessionPrototype = {
  abort?: SessionAbortFunction;
  [_SESSION_ABORT_OBSERVER_SYMBOL]?: SessionAbortObserverRecord;
};

/** Safely reads `ctx.sessionManager`, returning `undefined` on stale ctx. */
export function readContextSessionManager(
  ctx: ExtensionContext | undefined,
): unknown {
  if (ctx === undefined) {
    return undefined;
  }
  try {
    return ctx.sessionManager;
  } catch {
    return undefined;
  }
}

/** Reads `session.sessionManager` safely from an `AgentSession` receiver. */
function _readSessionManagerFromReceiver(session: unknown): unknown {
  if (typeof session !== "object" || session === null) {
    return undefined;
  }
  if (!("sessionManager" in session)) {
    return undefined;
  }
  try {
    return Reflect.get(session, "sessionManager");
  } catch {
    return undefined;
  }
}

/** Notifies every registered observer bound to `session`'s sessionManager. */
function _notifyMatchingObservers(
  options: Readonly<{
    session: unknown;
    record: SessionAbortObserverRecord;
  }>,
): void {
  const sessionManager = _readSessionManagerFromReceiver(options.session);
  if (sessionManager === undefined) {
    return;
  }
  Array.from(options.record.observers).forEach((observer) => {
    try {
      if (observer.getSessionManager() === sessionManager) {
        observer.onAbort();
      }
    } catch {
      // Never prevent pi's own abort path from completing.
    }
  });
}

/** Installs one non-stacking observer wrapper on `prototype.abort`. */
function _ensurePrototypeObserver(
  prototypeTarget: ObservableSessionPrototype,
): SessionAbortObserverRecord | undefined {
  const existing = prototypeTarget[_SESSION_ABORT_OBSERVER_SYMBOL];
  if (existing !== undefined) {
    return existing;
  }
  const originalAbort = prototypeTarget.abort;
  if (typeof originalAbort !== "function") {
    return undefined;
  }
  const observers = new Set<SessionAbortObserverEntry>();
  const wrapper: SessionAbortFunction = function observedAgentSessionAbort(
    this: unknown,
    ...args: unknown[]
  ): unknown {
    _notifyMatchingObservers({ session: this, record });
    return Reflect.apply(record.originalAbort, this, args);
  };
  const record: SessionAbortObserverRecord = {
    originalAbort,
    wrapper,
    observers,
  };
  prototypeTarget.abort = wrapper;
  Object.defineProperty(prototypeTarget, _SESSION_ABORT_OBSERVER_SYMBOL, {
    value: record,
    enumerable: false,
    configurable: true,
  });
  return record;
}

/** Restores `prototypeTarget.abort` only if Magpie still owns the slot. */
function _detachPrototypeObserverIfEmpty(
  options: Readonly<{
    prototypeTarget: ObservableSessionPrototype;
    record: SessionAbortObserverRecord;
  }>,
): void {
  const { prototypeTarget, record } = options;
  if (
    record.observers.size > 0 ||
    prototypeTarget[_SESSION_ABORT_OBSERVER_SYMBOL] !== record ||
    prototypeTarget.abort !== record.wrapper
  ) {
    return;
  }
  prototypeTarget.abort = record.originalAbort;
  Reflect.deleteProperty(prototypeTarget, _SESSION_ABORT_OBSERVER_SYMBOL);
}

/**
 * Observes `AgentSession.prototype.abort()` without stacking wrappers so
 * late RPC or direct `session.abort()` calls during `agent_before_settle` or
 * `agent_settled` immediately notify the matching Magpie `GuardController`.
 *
 * Returns an idempotent unsubscribe function that restores the original
 * method once no observers remain.
 */
export function observeAgentSessionAbort(
  entry: Readonly<SessionAbortObserverEntry>,
): () => void {
  // AgentSession.prototype omits our private non-enumerable symbol slot.
  const prototypeTarget =
    AgentSession.prototype as unknown as ObservableSessionPrototype;
  const record = _ensurePrototypeObserver(prototypeTarget);
  if (record === undefined) {
    return () => {};
  }
  const trackedEntry: SessionAbortObserverEntry = {
    getSessionManager: entry.getSessionManager,
    onAbort: entry.onAbort,
  };
  record.observers.add(trackedEntry);
  let active = true;
  return () => {
    if (!active) {
      return;
    }
    active = false;
    record.observers.delete(trackedEntry);
    _detachPrototypeObserverIfEmpty({ prototypeTarget, record });
  };
}
