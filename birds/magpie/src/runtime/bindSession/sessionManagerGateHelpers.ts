import type {
  ExtensionContext,
  SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";
import {
  SESSION_MANAGER_GATE_SYMBOL,
  SESSION_MANAGER_PROTO_METHODS,
  SESSION_MANAGER_STATIC_METHODS,
} from "./bindSession.constants.ts";
import type {
  BoundRuntime,
  InvokeGuardedProtoMethodOptions,
  SessionManagerConstructor,
  SessionManagerGateRecord,
  UpsertSessionManagerGateOptions,
} from "./bindSession.types.ts";
import {
  createDetachedGateBlocker,
  readContextMode,
} from "./bindSessionContextHelpers.ts";

/** Extracts a live `SessionManager`-like class constructor from `ctx`. */
function _readSessionManagerConstructor(
  ctx: ExtensionContext,
): SessionManagerConstructor | undefined {
  let manager: unknown;
  try {
    manager = ctx.sessionManager;
  } catch {
    return undefined;
  }
  if (typeof manager !== "object" || manager === null) {
    return undefined;
  }
  const ctor = (manager as { constructor?: unknown }).constructor;
  if (typeof ctor !== "function" || ctor === Object) {
    return undefined;
  }
  const candidate = ctor as SessionManagerConstructor;
  return typeof candidate.open === "function" ? candidate : undefined;
}

/** Restores wrapped `SessionManager` methods when quitting cleanly. */
function _restoreSessionManagerGate(
  options: Readonly<{
    ctor: SessionManagerConstructor;
    activeToken: object;
    keepGate: boolean;
  }>,
): void {
  if (options.keepGate) {
    return;
  }
  const record = options.ctor[SESSION_MANAGER_GATE_SYMBOL];
  if (record === undefined || record.activeToken !== options.activeToken) {
    return;
  }
  SESSION_MANAGER_STATIC_METHODS.forEach((methodKey) => {
    const original = record.originals[methodKey];
    if (original !== undefined) {
      options.ctor[methodKey] = original;
    }
  });
  const proto = options.ctor.prototype;
  if (proto !== undefined) {
    SESSION_MANAGER_PROTO_METHODS.forEach((methodKey) => {
      const original = record.protoOriginals[methodKey];
      if (original !== undefined) {
        proto[methodKey] = original;
      }
    });
  }
  Reflect.deleteProperty(options.ctor, SESSION_MANAGER_GATE_SYMBOL);
}

/** Runs one guarded `SessionManager.prototype` call with fork carve-out. */
function _invokeGuardedProtoMethod(
  options: Readonly<InvokeGuardedProtoMethodOptions>,
): unknown {
  const { record, methodKey, original, receiver, args } = options;
  if (record.owner.getCurrent() !== undefined) {
    return Reflect.apply(original, receiver, args);
  }
  if (methodKey === "getSessionDir" && record.isInMemoryForkActive) {
    return Reflect.apply(original, receiver, args);
  }
  const isForkOp =
    methodKey === "newSession" || methodKey === "createBranchedSession";
  if (isForkOp && receiver === record.pendingInMemoryForkTarget) {
    record.pendingInMemoryForkTarget = undefined;
    record.isInMemoryForkActive = true;
    try {
      return Reflect.apply(original, receiver, args);
    } finally {
      record.isInMemoryForkActive = false;
    }
  }
  throw record.onBlocked();
}

/** Installs non-stacking wrappers on `SessionManager` for confinement. */
function _installSessionManagerWrappers(
  options: Readonly<{
    ctor: SessionManagerConstructor;
    record: SessionManagerGateRecord;
  }>,
): void {
  const { ctor, record } = options;
  SESSION_MANAGER_STATIC_METHODS.forEach((methodKey) => {
    const original = ctor[methodKey];
    if (typeof original !== "function") {
      return;
    }
    record.originals[methodKey] = original;
    ctor[methodKey] = function guardedSessionMethod(...args: unknown[]) {
      if (record.owner.getCurrent() === undefined) {
        throw record.onBlocked();
      }
      return original.apply(this, args);
    };
  });
  const proto = ctor.prototype;
  if (proto !== undefined) {
    SESSION_MANAGER_PROTO_METHODS.forEach((methodKey) => {
      const original = proto[methodKey];
      if (typeof original !== "function") {
        return;
      }
      record.protoOriginals[methodKey] = original;
      proto[methodKey] = function guardedProtoMethod(...args: unknown[]) {
        return _invokeGuardedProtoMethod({
          record,
          methodKey,
          original,
          receiver: this,
          args,
        });
      };
    });
  }
  Object.defineProperty(ctor, SESSION_MANAGER_GATE_SYMBOL, {
    value: record,
    enumerable: false,
    configurable: true,
  });
}

/** Updates an existing gate record or installs wrappers on `ctor`. */
function _upsertSessionManagerGateRecord(
  options: Readonly<UpsertSessionManagerGateOptions>,
): void {
  const existing = options.ctor[SESSION_MANAGER_GATE_SYMBOL];
  if (existing !== undefined) {
    existing.owner = options.owner;
    existing.activeToken = options.activeToken;
    existing.onBlocked = options.onBlocked;
    existing.pendingInMemoryForkTarget = undefined;
    existing.isInMemoryForkActive = false;
    return;
  }
  _installSessionManagerWrappers({
    ctor: options.ctor,
    record: {
      owner: options.owner,
      activeToken: options.activeToken,
      onBlocked: options.onBlocked,
      pendingInMemoryForkTarget: undefined,
      isInMemoryForkActive: false,
      originals: {},
      protoOriginals: {},
    },
  });
}

/** Records single-use in-memory fork grace or clears it on other shutdowns. */
export function updateInMemoryForkGrace(
  options: Readonly<{
    runtime: Readonly<BoundRuntime>;
    reason: SessionShutdownEvent["reason"];
    ctx: ExtensionContext;
  }>,
): void {
  const record =
    options.runtime.guardedSessionCtor?.[SESSION_MANAGER_GATE_SYMBOL];
  if (record === undefined) {
    return;
  }
  record.isInMemoryForkActive = false;
  if (options.reason !== "fork") {
    record.pendingInMemoryForkTarget = undefined;
    return;
  }
  let manager: unknown;
  try {
    manager = options.ctx.sessionManager;
  } catch {
    record.pendingInMemoryForkTarget = undefined;
    return;
  }
  const candidate = manager as { isPersisted?: () => boolean } | undefined;
  const isInMemory =
    typeof candidate?.isPersisted === "function" && !candidate.isPersisted();
  record.pendingInMemoryForkTarget = isInMemory ? manager : undefined;
}

/** Binds a detached confinement gate onto `ctx.sessionManager.constructor`. */
export function attachSessionManagerGate(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): void {
  const ctor = _readSessionManagerConstructor(options.ctx);
  if (ctor === undefined || options.runtime.guardedSessionCtor === ctor) {
    return;
  }
  const activeToken = {};
  const onBlocked = createDetachedGateBlocker({
    owner: options.runtime.owner,
    reportError: options.runtime.reportError,
    onOneShotFailure: options.runtime.onOneShotFailure,
    getLastMode: () => {
      return options.runtime.lastMode;
    },
  });
  _upsertSessionManagerGateRecord({
    ctor,
    owner: options.runtime.owner,
    activeToken,
    onBlocked,
  });
  options.runtime.guardedSessionCtor = ctor;
  options.runtime.restoreSessionGate = (disposeOptions) => {
    _restoreSessionManagerGate({
      ctor,
      activeToken,
      keepGate: disposeOptions?.keepGate === true,
    });
  };
}

/** Updates `runtime.currentCtx`, remembers mode, and binds session gate. */
export function setCurrentContext(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): void {
  options.runtime.currentCtx = options.ctx;
  const mode = readContextMode(options.ctx);
  if (mode !== undefined) {
    options.runtime.lastMode = mode;
  }
  attachSessionManagerGate(options);
}
