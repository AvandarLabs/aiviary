import { Output, assertBirdSession } from "@avandar/aiviary-core";
import type { Dispatcher } from "undici";
import {
  createTurnCorrelator,
  installChatTransport,
  installDetachedAdmissionGate,
} from "../chatTransport/chatTransport.ts";
import type { ChatTransportCleanup } from "../chatTransport/chatTransport.ts";
import { createAccounting } from "../inputIntegrity/inputIntegrity.ts";
import type { InputAccounting } from "../inputIntegrity/inputIntegrity.ts";
import { createDirectDispatcher, createOllama } from "../ollama/ollama.ts";
import {
  createReadinessCheck,
  createSession,
  createSessionOwner,
} from "../session/session.ts";
import type {
  ChildSession,
  SessionCheck,
  SessionOwner,
} from "../session/session.ts";
import {
  BLOCKED_ASSISTANT_ERROR_MESSAGE,
  MAGPIE_RUNTIME_OWNER_SYMBOL,
  REPLACEMENT_FAILED_FIX,
  REPLACEMENT_FAILED_MESSAGE,
} from "./bindSession.constants.ts";
import type {
  AssertSessionFn,
  BindLateRefs,
  BindSessionOptions,
  BoundExtensionHandle,
  BoundRuntime,
  CreateBoundRuntimeOptions,
  CreateClaimedSessionOptions,
  ReportRuntimeError,
  RetainAdmissionGateOptions,
  RollbackPartialBindOptions,
  WireBoundRuntimeOptions,
} from "./bindSession.types.ts";
import {
  closeDispatcherSafely,
  createDetachedGateBlocker,
  getPreparedRunSignal,
  noop,
  publishStatusText,
  reportFailureOnce,
} from "./bindSessionContextHelpers.ts";
import { checkTransportModel } from "./modelLockHelpers.ts";
import { registerSessionHooks } from "./registerSessionHooks.ts";
import {
  disposeBoundResources,
  onFirstFailure,
} from "./sessionEventHookHelpers.ts";

export { BLOCKED_ASSISTANT_ERROR_MESSAGE, MAGPIE_RUNTIME_OWNER_SYMBOL };

export type {
  AssertSessionFn,
  BindSessionOptions,
  BoundExtensionHandle,
  ReportRuntimeError,
  RetainAdmissionGateOptions,
};

/** Creates the mutable bound runtime record for one extension instance. */
function _createBoundRuntime(
  params: Readonly<CreateBoundRuntimeOptions>,
): BoundRuntime {
  const { options } = params;
  return {
    pi: options.pi,
    owner: options.owner,
    accounting: params.accounting,
    dispatcher: params.dispatcher,
    assertSession: options.assertSession ?? assertBirdSession,
    getPackageDir:
      options.getPackageDir ??
      (() => {
        return undefined;
      }),
    reportError: options.reportError ?? Output.error,
    onOneShotFailure: options.onOneShotFailure,
    session: params.session,
    correlator: createTurnCorrelator(),
    currentCtx: undefined,
    lastMode: undefined,
    disposeMode: undefined,
    isRestoring: false,
    isAgentRunActive: false,
    activeRunSignal: undefined,
    lastOrdinaryOutcome: undefined,
    hasTerminalLengthStop: false,
    restoreTransport: noop,
    restoreSessionGate: noop,
    guardedSessionCtor: undefined,
    unsubscribes: [],
    closeDispatcherPromise: undefined,
  };
}

/** Builds the default child readiness checker backed by direct Ollama HTTP. */
function _buildSessionCheck(
  options: Readonly<{
    bindOptions: Readonly<BindSessionOptions>;
    dispatcher: Dispatcher;
  }>,
): SessionCheck {
  if (options.bindOptions.check !== undefined) {
    return options.bindOptions.check;
  }
  const ollama = createOllama({
    fetcher: options.bindOptions.fetcher ?? globalThis.fetch,
    dispatcher: options.dispatcher,
    deadlines: options.bindOptions.deadlines,
    createDeadlineSignal: options.bindOptions.createDeadlineSignal,
  });
  return createReadinessCheck({
    ollama,
    now: options.bindOptions.now ?? Date.now,
    onWarning: options.bindOptions.reportWarning,
  });
}

/** Installs the guarded provider chat transport for `runtime`. */
function _installBoundTransport(
  options: Readonly<{ runtime: BoundRuntime; owner: SessionOwner }>,
): ChatTransportCleanup {
  const { runtime, owner } = options;
  return installChatTransport({
    session: runtime.session,
    accounting: runtime.accounting,
    dispatcher: runtime.dispatcher,
    checkModel: () => {
      return checkTransportModel(runtime);
    },
    correlateAttempt: (input) => {
      return runtime.correlator.correlate(input);
    },
    getPreparedRunSignal: (correlationToken) => {
      return getPreparedRunSignal({ runtime, correlationToken });
    },
    onGateBlocked: createDetachedGateBlocker({
      owner,
      reportError: runtime.reportError,
      onOneShotFailure: runtime.onOneShotFailure,
      getLastMode: () => {
        return runtime.lastMode;
      },
    }),
  });
}

/** Claims owner identity first so un-shutdown predecessors restore fetch. */
function _createClaimedSession(
  options: Readonly<CreateClaimedSessionOptions>,
): ChildSession {
  return createSession({
    owner: options.owner,
    clock: options.clock,
    check: (request) => {
      const activeCheck = options.getCheck();
      if (activeCheck === undefined) {
        throw new Error("Magpie readiness checker is not initialized.");
      }
      return activeCheck(request);
    },
    publish: (status) => {
      const runtime = options.getRuntime();
      if (runtime !== undefined) {
        publishStatusText({ runtime, status });
      }
    },
    onFailure: (failure) => {
      const runtime = options.getRuntime();
      if (runtime !== undefined) {
        onFirstFailure({ runtime, failure });
      }
    },
    onDispose: () => {
      const runtime = options.getRuntime();
      return runtime === undefined
        ? Promise.resolve()
        : disposeBoundResources(runtime);
    },
  });
}

/** Builds check, creates runtime, installs transport, and registers hooks. */
function _wireBoundRuntime(params: Readonly<WireBoundRuntimeOptions>): void {
  const { options, session, accounting, dispatcher, lateRefs } = params;
  lateRefs.check = _buildSessionCheck({ bindOptions: options, dispatcher });
  const runtime = _createBoundRuntime({
    options,
    session,
    accounting,
    dispatcher,
  });
  lateRefs.runtime = runtime;
  runtime.restoreTransport = _installBoundTransport({
    runtime,
    owner: options.owner,
  });
  registerSessionHooks(runtime);
}

/**
 * Latches a replacement failure if unlatched, emits a single diagnostic, and
 * ensures a fail-closed process admission gate stays installed on `fetch`.
 */
export function retainProcessAdmissionGate(
  options: Readonly<RetainAdmissionGateOptions>,
): () => void {
  const reportError = options.reportError ?? Output.error;
  const latched = options.owner.latchFailure({
    available: false,
    code: "session-replacement-failed",
    message: REPLACEMENT_FAILED_MESSAGE,
    fix: REPLACEMENT_FAILED_FIX,
    cause: options.cause,
  });
  reportFailureOnce({
    owner: options.owner,
    reportError,
    failure: latched.failure,
  });
  if (options.lastMode === "json" || options.lastMode === "print") {
    options.onOneShotFailure?.();
  }
  return installDetachedAdmissionGate({
    onBlocked: createDetachedGateBlocker({
      owner: options.owner,
      reportError,
      onOneShotFailure: options.onOneShotFailure,
      getLastMode: () => {
        return options.lastMode;
      },
      cause: options.cause,
    }),
    getFailure: () => {
      return options.owner.getFailure();
    },
  });
}

/**
 * Returns the child process's single `SessionOwner` stored under
 * `Symbol.for("avandar.magpie.runtime.v1")` on `globalThis`, so module reload
 * cannot erase a latched runtime failure.
 */
export function getProcessSessionOwner(): SessionOwner {
  const store = globalThis as Record<PropertyKey, unknown>;
  const existing = store[MAGPIE_RUNTIME_OWNER_SYMBOL] as
    | SessionOwner
    | undefined;
  if (existing !== undefined) {
    return existing;
  }
  const owner = createSessionOwner();
  store[MAGPIE_RUNTIME_OWNER_SYMBOL] = owner;
  return owner;
}

/** Rolls back partial setup while retaining a fail-closed admission gate. */
function _rollbackPartialBind(
  options: Readonly<RollbackPartialBindOptions>,
): void {
  if (options.runtime !== undefined) {
    options.runtime.disposeMode = "replacement";
  }
  if (options.session !== undefined) {
    void options.session.dispose().catch(noop);
  }
  if (options.runtime === undefined && options.dispatcher !== undefined) {
    void closeDispatcherSafely(options.dispatcher);
  }
  retainProcessAdmissionGate({
    owner: options.bindOptions.owner,
    reportError: options.bindOptions.reportError,
    onOneShotFailure: options.bindOptions.onOneShotFailure,
    lastMode: options.runtime?.lastMode,
    cause: options.cause,
  });
}

/**
 * Binds Magpie's model lock, child lease coordinator, per-request accounting,
 * guarded chat transport, footer status, and teardown hooks to a pi extension.
 */
export function bindSession(
  options: Readonly<BindSessionOptions>,
): BoundExtensionHandle {
  const lateRefs: BindLateRefs = { check: undefined, runtime: undefined };
  let dispatcher: Dispatcher | undefined;
  let session: ChildSession | undefined;
  let accounting: InputAccounting;
  try {
    dispatcher = (options.createDispatcher ?? createDirectDispatcher)();
    accounting = options.accounting ?? createAccounting();
    session = _createClaimedSession({
      owner: options.owner,
      clock: options.clock,
      getCheck: () => {
        return lateRefs.check;
      },
      getRuntime: () => {
        return lateRefs.runtime;
      },
    });
    _wireBoundRuntime({ options, session, accounting, dispatcher, lateRefs });
  } catch (error: unknown) {
    _rollbackPartialBind({
      bindOptions: options,
      session,
      dispatcher,
      runtime: lateRefs.runtime,
      cause: error,
    });
    throw error;
  }

  return {
    session,
    accounting,
    dispose: () => {
      if (lateRefs.runtime !== undefined) {
        lateRefs.runtime.disposeMode = "quit";
      }
      return session.dispose();
    },
  };
}
