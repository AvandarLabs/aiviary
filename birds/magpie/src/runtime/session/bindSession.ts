import { randomUUID } from "node:crypto";
import { Output, assertBirdSession } from "@avandar/aiviary-core";
import type { AssertBirdSessionOptions } from "@avandar/aiviary-core";
import type {
  AgentSettledEvent,
  BeforeProviderHeadersEvent,
  BeforeProviderRequestEvent,
  ExtensionAPI,
  ExtensionContext,
  InputEventResult,
  MessageEndEvent,
  MessageEndEventResult,
  ModelSelectEvent,
  ProviderStreamEvent,
  SessionBeforeSwitchEvent,
  SessionShutdownEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import type { Dispatcher } from "undici";
import {
  MAGPIE_MODEL,
  isTargetName,
} from "../../model/prescription/prescription.ts";
import {
  isLockedModel,
  restoreMagpieModel,
} from "../../model/restoreMagpieModel/restoreMagpieModel.ts";
import type { LockedModelCandidate } from "../../model/restoreMagpieModel/restoreMagpieModel.ts";
import {
  MAGPIE_TURN_CORRELATION_HEADER,
  createTurnCorrelator,
  installChatTransport,
  installDetachedAdmissionGate,
} from "../chatTransport/chatTransport.ts";
import type {
  ChatModelCheckResult,
  ChatTransportCleanup,
  TurnCorrelator,
} from "../chatTransport/chatTransport.ts";
import { createAccounting } from "../inputIntegrity/inputIntegrity.ts";
import type {
  InputAccounting,
  InputIntegrityResult,
} from "../inputIntegrity/inputIntegrity.ts";
import { createDirectDispatcher, createOllama } from "../ollama/ollama.ts";
import type {
  CreateDeadlineSignal,
  OllamaDeadlines,
  OllamaFetcher,
} from "../ollama/ollama.ts";
import {
  createReadinessCheck,
  createSession,
  createSessionOwner,
} from "./session.ts";
import type {
  ChildSession,
  SessionCheck,
  SessionCheckOutcome,
  SessionClock,
  SessionFailure,
  SessionOwner,
} from "./session.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "./status.ts";

/** Global symbol storing the child process's single Magpie session owner. */
export const MAGPIE_RUNTIME_OWNER_SYMBOL = Symbol.for(
  "avandar.magpie.runtime.v1",
);

const SESSION_MANAGER_GATE_SYMBOL = Symbol.for(
  "avandar.magpie.sessionManagerGate.v1",
);
const SESSION_MANAGER_STATIC_METHODS = [
  "open",
  "create",
  "continueRecent",
  "forkFrom",
  "inMemory",
  "list",
  "listAll",
] as const;
const SESSION_MANAGER_PROTO_METHODS = [
  "setSessionFile",
  "getSessionDir",
  "getCustomSessionDir",
  "newSession",
  "createBranchedSession",
] as const;
const REPORTED_FAILURE_OWNERS = new WeakSet<SessionOwner>();

/** Non-retryable replacement error message for blocked assistant responses. */
export const BLOCKED_ASSISTANT_ERROR_MESSAGE =
  "Magpie blocked this unreliable response. Relaunch after correction." as const;

const UNAVAILABLE_MODEL_MESSAGE = `Magpie could not restore ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}.`;
const MODEL_LOCK_FIX = `Verify ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} at ${MAGPIE_MODEL.baseUrl} with \`ollama ps\`, then relaunch Magpie.`;
const UNCONFINED_SWITCH_MESSAGE =
  "Magpie blocked switching to an unconfined session.";
const REPLACEMENT_FAILED_MESSAGE = `Magpie blocked provider chat for ${MAGPIE_MODEL.id} because runtime enforcement failed to rebind after session replacement.`;
const REPLACEMENT_FAILED_FIX =
  "Relaunch Magpie to restore verified local model enforcement.";
const WIRE_MODEL_MISMATCH_MESSAGE = `Magpie blocked a provider response whose reported wire model did not match ${MAGPIE_MODEL.id}. Any already streamed text is unreliable.`;
const WIRE_MODEL_MISMATCH_FIX = `Verify local Ollama tags and active resident with \`ollama list\` and \`ollama ps\`, discard any streamed output, and relaunch Magpie.`;
const CORRELATION_AMBIGUOUS_FIX = `Check local Ollama status with \`ollama ps\` and \`ollama show ${MAGPIE_MODEL.id}\`, discard any streamed output, and relaunch Magpie.`;
const OUTPUT_TRUNCATION_MESSAGE =
  "Magpie stopped with an incomplete response because the model reached its output token limit.";
const OUTPUT_TRUNCATION_FIX =
  "Ask Magpie to continue or narrow the request so the response fits within the output token limit.";

/** Options for retaining a closed process admission gate on bind failure. */
export type RetainAdmissionGateOptions = {
  owner: SessionOwner;
  reportError?: ReportRuntimeError;
  onOneShotFailure?: () => void;
  lastMode?: ExtensionContext["mode"];
  cause?: unknown;
};

/** Error reporter invoked once on the first latched runtime failure. */
export type ReportRuntimeError = (
  options: Readonly<{ command: string; message: string; fix: string }>,
) => void;

/** Session-confinement validator matching `@avandar/aiviary-core`. */
export type AssertSessionFn = (
  options: Readonly<AssertBirdSessionOptions>,
) => Promise<void>;

/** Dependencies for binding Magpie's child lock, lease, and transport. */
export type BindSessionOptions = {
  pi: ExtensionAPI;
  owner: SessionOwner;
  check?: SessionCheck;
  accounting?: InputAccounting;
  clock?: Readonly<SessionClock>;
  now?: () => number;
  fetcher?: typeof fetch | OllamaFetcher;
  createDispatcher?: () => Dispatcher;
  deadlines?: Readonly<Partial<OllamaDeadlines>>;
  createDeadlineSignal?: CreateDeadlineSignal;
  assertSession?: AssertSessionFn;
  getPackageDir?: () => string | undefined;
  reportError?: ReportRuntimeError;
  reportWarning?: (message: string) => void;
  onOneShotFailure?: () => void;
};

/** Handle returned by `bindSession` for inspection and clean teardown. */
export type BoundExtensionHandle = {
  session: ChildSession;
  accounting: InputAccounting;
  dispose: () => Promise<void>;
};

type OrdinaryTerminalOutcome = "transport-error" | "aborted";

type FailedIntegrityVerdict = Exclude<
  InputIntegrityResult,
  { kind: "verified" }
>;

type BuildIntegrityFailureOptions = {
  verdict: Readonly<FailedIntegrityVerdict>;
  activeWindow: number | undefined;
};

type SessionManagerStaticKey = (typeof SESSION_MANAGER_STATIC_METHODS)[number];
type SessionManagerProtoKey = (typeof SESSION_MANAGER_PROTO_METHODS)[number];
type AnyMethod = (...args: unknown[]) => unknown;

type SessionManagerGateRecord = {
  owner: SessionOwner;
  activeToken: object;
  onBlocked: () => Error;
  pendingInMemoryForkTarget: unknown;
  isInMemoryForkActive: boolean;
  originals: Partial<Record<SessionManagerStaticKey, AnyMethod>>;
  protoOriginals: Partial<Record<SessionManagerProtoKey, AnyMethod>>;
};

type SessionManagerConstructor = Partial<
  Record<SessionManagerStaticKey, AnyMethod>
> & {
  prototype?: Partial<Record<SessionManagerProtoKey, AnyMethod>>;
  [SESSION_MANAGER_GATE_SYMBOL]?: SessionManagerGateRecord;
};

type CompleteVerificationResult =
  | { kind: "outcome"; outcome: SessionCheckOutcome }
  | { kind: "aborted-by-run" }
  | { kind: "aborted-other" };

type BoundRuntime = {
  pi: ExtensionAPI;
  owner: SessionOwner;
  accounting: InputAccounting;
  dispatcher: Dispatcher;
  assertSession: AssertSessionFn;
  getPackageDir: () => string | undefined;
  reportError: ReportRuntimeError;
  onOneShotFailure: (() => void) | undefined;
  session: ChildSession;
  correlator: TurnCorrelator;
  currentCtx: ExtensionContext | undefined;
  lastMode: ExtensionContext["mode"] | undefined;
  disposeMode: "quit" | "replacement" | undefined;
  isRestoring: boolean;
  isAgentRunActive: boolean;
  activeRunSignal: AbortSignal | undefined;
  lastOrdinaryOutcome: OrdinaryTerminalOutcome | undefined;
  hasTerminalLengthStop: boolean;
  restoreTransport: ChatTransportCleanup;
  restoreSessionGate: ChatTransportCleanup;
  guardedSessionCtor: SessionManagerConstructor | undefined;
  unsubscribes: Array<() => void>;
  closeDispatcherPromise: Promise<void> | undefined;
};

type AssistantRoleMessage = Extract<
  MessageEndEvent["message"],
  { role: "assistant" }
>;

type CreateBoundRuntimeOptions = {
  options: Readonly<BindSessionOptions>;
  session: ChildSession;
  accounting: InputAccounting;
  dispatcher: Dispatcher;
};

type LatchModelLockFailureOptions = {
  runtime: BoundRuntime;
  ctx: ExtensionContext;
  code: string;
  message?: string;
};

type CreateClaimedSessionOptions = {
  owner: SessionOwner;
  clock: Readonly<SessionClock> | undefined;
  getCheck: () => SessionCheck | undefined;
  getRuntime: () => BoundRuntime | undefined;
};

/** No-op callback for default teardown placeholders. */
function _noop(): void {}

/** Safely calls `ctx.abort()`, ignoring errors on idle or stale contexts. */
function _abortContextSafely(ctx: ExtensionContext | undefined): void {
  if (ctx === undefined) {
    return;
  }
  try {
    ctx.abort();
  } catch {
    // Ignore abort errors on already-invalidated or idle contexts.
  }
}

/** Safely notifies UI, ignoring throws on invalidated or non-UI contexts. */
function _notifySafely(
  options: Readonly<{
    ctx: ExtensionContext;
    message: string;
    level?: "info" | "warning" | "error";
  }>,
): void {
  try {
    options.ctx.ui.notify(options.message, options.level ?? "error");
  } catch {
    // Ignore UI notification errors on invalidated contexts.
  }
}

/** Safely reads `ctx.mode`, returning `undefined` on invalidated contexts. */
function _readContextMode(
  ctx: ExtensionContext | undefined,
): ExtensionContext["mode"] | undefined {
  if (ctx === undefined) {
    return undefined;
  }
  try {
    return ctx.mode;
  } catch {
    return undefined;
  }
}

/** Emits `reportError` at most once per process `SessionOwner`. */
function _reportFailureOnce(
  options: Readonly<{
    owner: SessionOwner;
    reportError: ReportRuntimeError;
    failure: Readonly<SessionFailure>;
  }>,
): void {
  if (REPORTED_FAILURE_OWNERS.has(options.owner)) {
    return;
  }
  REPORTED_FAILURE_OWNERS.add(options.owner);
  options.reportError({
    command: "magpie",
    message: options.failure.message,
    fix: options.failure.fix,
  });
}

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
  options: Readonly<{
    record: SessionManagerGateRecord;
    methodKey: SessionManagerProtoKey;
    original: AnyMethod;
    receiver: unknown;
    args: readonly unknown[];
  }>,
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

/** Records single-use in-memory fork grace or clears it on other shutdowns. */
function _updateInMemoryForkGrace(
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

/** Updates an existing gate record or installs wrappers on `ctor`. */
function _upsertSessionManagerGateRecord(
  options: Readonly<{
    ctor: SessionManagerConstructor;
    owner: SessionOwner;
    activeToken: object;
    onBlocked: () => Error;
  }>,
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

/** Binds a detached confinement gate onto `ctx.sessionManager.constructor`. */
function _attachSessionManagerGate(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): void {
  const ctor = _readSessionManagerConstructor(options.ctx);
  if (ctor === undefined || options.runtime.guardedSessionCtor === ctor) {
    return;
  }
  const activeToken = {};
  const onBlocked = _createDetachedGateBlocker({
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
function _setCurrentContext(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): void {
  options.runtime.currentCtx = options.ctx;
  const mode = _readContextMode(options.ctx);
  if (mode !== undefined) {
    options.runtime.lastMode = mode;
  }
  _attachSessionManagerGate(options);
}

/** Safely reads `ctx.signal`, returning `undefined` when absent or stale. */
function _readRunSignal(
  ctx: ExtensionContext | undefined,
): AbortSignal | undefined {
  if (ctx === undefined) {
    return undefined;
  }
  try {
    return ctx.signal;
  } catch {
    return undefined;
  }
}

/** Returns true when `ctx` is running in a one-shot (`json`/`print`) mode. */
function _isOneShotMode(ctx: ExtensionContext | undefined): boolean {
  const mode = _readContextMode(ctx);
  return mode === "json" || mode === "print";
}

/** Triggers the one-shot exit callback for `json` and `print` modes only. */
function _markOneShotExitIfNeeded(
  options: Readonly<{ runtime: Readonly<BoundRuntime>; ctx: ExtensionContext }>,
): void {
  if (_isOneShotMode(options.ctx)) {
    options.runtime.onOneShotFailure?.();
  }
}

/** Reports incomplete output on stderr and marks nonzero exit in one-shot. */
function _reportOneShotOutputTruncation(
  options: Readonly<{ runtime: Readonly<BoundRuntime>; ctx: ExtensionContext }>,
): void {
  if (!_isOneShotMode(options.ctx)) {
    return;
  }
  options.runtime.reportError({
    command: "magpie",
    message: OUTPUT_TRUNCATION_MESSAGE,
    fix: OUTPUT_TRUNCATION_FIX,
  });
  options.runtime.onOneShotFailure?.();
}

/** Clears per-turn correlation state without touching latched failures. */
function _clearPreparedTurnState(runtime: BoundRuntime): void {
  runtime.correlator.clear();
  runtime.activeRunSignal = undefined;
}

/** Publishes status text to the active context while `runtime` is current. */
function _publishStatusText(
  options: Readonly<{
    runtime: Readonly<BoundRuntime>;
    status: string | undefined;
  }>,
): void {
  const ctx = options.runtime.currentCtx;
  if (ctx === undefined) {
    return;
  }
  try {
    ctx.ui.setStatus(MAGPIE_RUNTIME_STATUS_KEY, options.status);
  } catch {
    // Ignore UI updates on invalidated contexts during teardown.
  }
}

/** Checks `ctx.model` for `installChatTransport`, exposing drifted baseUrl. */
function _checkTransportModel(
  runtime: Readonly<BoundRuntime>,
): ChatModelCheckResult {
  const activeModel = runtime.currentCtx?.model;
  if (activeModel === undefined) {
    return { ok: false, reason: "No active model on session context." };
  }
  if (isLockedModel(activeModel)) {
    return { ok: true, baseUrl: activeModel.baseUrl };
  }
  return {
    ok: false,
    baseUrl:
      typeof activeModel.baseUrl === "string" ? activeModel.baseUrl : undefined,
    reason: `Model lock drifted from ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}.`,
  };
}

/** Latches a model-lock failure, aborts the active context, then notifies. */
function _latchModelLockFailure(
  options: Readonly<LatchModelLockFailureOptions>,
): void {
  const { runtime, ctx, code } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  const message = options.message ?? UNAVAILABLE_MODEL_MESSAGE;
  runtime.session.fail({
    available: false,
    code,
    message,
    fix: MODEL_LOCK_FIX,
  });
  _abortContextSafely(ctx);
  _notifySafely({ ctx, message });
}

/** Restores Magpie's locked model under a reentrancy guard, latching faults. */
async function _ensureLockedModel(
  options: Readonly<{
    runtime: BoundRuntime;
    ctx: ExtensionContext;
    currentModel: Readonly<LockedModelCandidate> | undefined;
  }>,
): Promise<boolean> {
  const { runtime, ctx, currentModel } = options;
  if (!runtime.session.isCurrent()) {
    return false;
  }
  if (isLockedModel(currentModel) && isLockedModel(ctx.model)) {
    return true;
  }
  if (runtime.isRestoring) {
    return false;
  }
  runtime.isRestoring = true;
  let result: "locked" | "restored" | "unavailable";
  try {
    result = await restoreMagpieModel({
      currentModel,
      availableModels: ctx.scopedModels,
      setModel: (model) => {
        return runtime.pi.setModel(model);
      },
      getCurrentModel: () => {
        return ctx.model;
      },
    });
  } finally {
    runtime.isRestoring = false;
  }
  if (!runtime.session.isCurrent()) {
    return false;
  }
  if (result === "unavailable" || !isLockedModel(ctx.model)) {
    _latchModelLockFailure({ runtime, ctx, code: "model-lock-unavailable" });
    return false;
  }
  return runtime.session.getFailure() === undefined;
}

/** Runs `session.start()`, swallowing abort rejections on disposal. */
async function _startSessionVerification(
  runtime: Readonly<BoundRuntime>,
): Promise<SessionCheckOutcome | undefined> {
  try {
    return await runtime.session.start();
  } catch {
    return undefined;
  }
}

/** Runs `session.complete()` with run signal and classifies run aborts. */
async function _completeSessionVerification(
  options: Readonly<{
    runtime: Readonly<BoundRuntime>;
    verifiedInput: number;
    runSignal: AbortSignal | undefined;
  }>,
): Promise<CompleteVerificationResult> {
  try {
    const outcome = await options.runtime.session.complete({
      verifiedInput: options.verifiedInput,
      signal: options.runSignal,
    });
    return { kind: "outcome", outcome };
  } catch {
    const isRunAbort =
      options.runSignal?.aborted === true &&
      options.runtime.session.isCurrent() &&
      options.runtime.session.getFailure() === undefined;
    return isRunAbort ? { kind: "aborted-by-run" } : { kind: "aborted-other" };
  }
}

/** Checks that a stream event or assistant message matches `MAGPIE_MODEL`. */
function _hasPrescribedIdentity(
  identity: Readonly<{ provider: unknown; api: unknown; model: unknown }>,
): boolean {
  return (
    identity.provider === MAGPIE_MODEL.provider &&
    identity.api === MAGPIE_MODEL.api &&
    identity.model === MAGPIE_MODEL.id
  );
}

/** Validates a server-reported wire model name against bare/`:latest` rules. */
function _isValidWireModel(value: unknown): boolean {
  return typeof value === "string" && isTargetName(value);
}

/** Checks optional `chunk.model` on a parsed provider stream event frame. */
function _hasValidStreamChunkModel(data: unknown): boolean {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return true;
  }
  const record = data as Record<string, unknown>;
  if (!Object.hasOwn(record, "model") || record["model"] === undefined) {
    return true;
  }
  return _isValidWireModel(record["model"]);
}

/** Checks optional `message.responseModel` override on an assistant reply. */
function _hasValidAssistantResponseModel(
  message: Readonly<AssistantRoleMessage>,
): boolean {
  const responseModel = (message as { responseModel?: unknown }).responseModel;
  return responseModel === undefined || _isValidWireModel(responseModel);
}

/** Latches a sanitized wire-model contradiction and aborts the active run. */
function _latchWireModelMismatch(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): void {
  const { runtime, ctx } = options;
  _clearPreparedTurnState(runtime);
  runtime.accounting.clear();
  runtime.session.fail({
    available: false,
    code: "wire-model-mismatch",
    message: WIRE_MODEL_MISMATCH_MESSAGE,
    fix: WIRE_MODEL_MISMATCH_FIX,
  });
  _abortContextSafely(ctx);
}

/** Formats known input integrity counts without echoing untrusted text. */
function _formatIntegrityMetrics(
  options: Readonly<BuildIntegrityFailureOptions>,
): string {
  const { verdict, activeWindow } = options;
  const entries: Array<readonly [string, number | undefined]> = [
    ["estimate", verdict.estimate],
    ["raw", verdict.raw],
    ["reconstructed", verdict.reported],
    ["active window", activeWindow],
    ["shortfall", verdict.shortfall],
    ["threshold", verdict.threshold],
  ];
  return entries
    .filter((entry): entry is readonly [string, number] => {
      return entry[1] !== undefined;
    })
    .map(([label, value]) => {
      return `${label}=${value}`;
    })
    .join(", ");
}

/** Builds a sanitized runtime failure for an unverified or suspect reply. */
function _buildIntegrityFailure(
  options: Readonly<BuildIntegrityFailureOptions>,
): SessionFailure {
  const { verdict } = options;
  const metrics = _formatIntegrityMetrics(options);
  const metricSuffix = metrics === "" ? "" : ` (${metrics})`;
  const code =
    verdict.kind === "possible input truncation"
      ? "possible-input-truncation"
      : "input-unverified";
  return {
    available: false,
    code,
    message: `Magpie blocked an unreliable response (${verdict.kind})${metricSuffix}: ${verdict.reason} Any already streamed text is unreliable.`,
    fix: `Check local Ollama usage reporting and active context with \`ollama ps\` and \`ollama show ${MAGPIE_MODEL.id}\`, discard any streamed output, and relaunch Magpie with a shorter fresh session.`,
  };
}

/** Finishes per-request accounting, failing closed on unexpected throws. */
function _finishTurnAccounting(
  options: Readonly<{
    runtime: Readonly<BoundRuntime>;
    message: Readonly<AssistantRoleMessage>;
  }>,
): InputIntegrityResult {
  try {
    return options.runtime.accounting.finish(options.message.usage);
  } catch {
    options.runtime.accounting.clear();
    return {
      kind: "input unverified",
      estimate: undefined,
      raw: undefined,
      reported: undefined,
      shortfall: undefined,
      threshold: undefined,
      reason: "Unable to read provider usage counts from assistant message.",
    };
  }
}

/** Builds the empty same-role error replacement for a blocked response. */
function _buildBlockedMessageReplacement(
  message: Readonly<AssistantRoleMessage>,
): MessageEndEventResult {
  return {
    message: {
      ...message,
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
    },
  };
}

/** Builds an empty same-role aborted replacement for run cancellation. */
function _buildAbortedMessageReplacement(
  message: Readonly<AssistantRoleMessage>,
): MessageEndEventResult {
  return {
    message: {
      ...message,
      role: "assistant",
      content: [],
      stopReason: "aborted",
      errorMessage: "Request was aborted",
    },
  };
}

/** Validates an in-session switch target inside Magpie's session directory. */
async function _onSessionBeforeSwitch(
  options: Readonly<{
    runtime: BoundRuntime;
    event: SessionBeforeSwitchEvent;
    ctx: ExtensionContext;
  }>,
): Promise<{ cancel: true } | undefined> {
  const { runtime, event, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return undefined;
  }
  _attachSessionManagerGate({ runtime, ctx });
  if (event.reason === "new") {
    return undefined;
  }
  const sessionDir = ctx.sessionManager.getSessionDir();
  if (event.targetSessionFile === undefined || sessionDir === "") {
    _notifySafely({ ctx, message: UNCONFINED_SWITCH_MESSAGE });
    return { cancel: true };
  }
  const rawPackageDir = runtime.getPackageDir();
  try {
    await runtime.assertSession({
      sessionDir,
      target: event.targetSessionFile,
      packageDir:
        rawPackageDir !== undefined && rawPackageDir !== ""
          ? rawPackageDir
          : undefined,
    });
    return undefined;
  } catch (error: unknown) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    _notifySafely({ ctx, message: `Magpie blocked session switch${detail}` });
    return { cancel: true };
  }
}

/** Gates startup, restores the model, then verifies local residency. */
async function _onSessionStart(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): Promise<void> {
  const { runtime, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  _setCurrentContext({ runtime, ctx });
  _publishStatusText({ runtime, status: runtime.session.getStatus() });
  if (runtime.session.getFailure() !== undefined) {
    _markOneShotExitIfNeeded({ runtime, ctx });
    return;
  }
  const isLocked = await _ensureLockedModel({
    runtime,
    ctx,
    currentModel: ctx.model,
  });
  if (!isLocked || !runtime.session.isCurrent()) {
    return;
  }
  const outcome = await _startSessionVerification(runtime);
  if (outcome === undefined || !outcome.ok || !runtime.session.isCurrent()) {
    return;
  }
  if (!isLockedModel(ctx.model)) {
    _latchModelLockFailure({ runtime, ctx, code: "model-lock-drift" });
  }
}

/** Reasserts the model lock on `model_select` without clearing a latch. */
async function _onModelSelect(
  options: Readonly<{
    runtime: BoundRuntime;
    event: ModelSelectEvent;
    ctx: ExtensionContext;
  }>,
): Promise<void> {
  const { runtime, event, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  _setCurrentContext({ runtime, ctx });
  if (runtime.isRestoring) {
    return;
  }
  const isEventLocked = isLockedModel(event.model) && isLockedModel(ctx.model);
  if (runtime.session.getFailure() !== undefined) {
    if (!isEventLocked) {
      _abortContextSafely(ctx);
    }
    return;
  }
  if (isEventLocked) {
    return;
  }
  if (
    runtime.correlator.isPrepared() ||
    runtime.session.getSnapshot().isGenerating
  ) {
    _latchModelLockFailure({
      runtime,
      ctx,
      code: "model-drift-during-generation",
      message: `Magpie aborted generation because the model drifted from ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}.`,
    });
    return;
  }
  await _ensureLockedModel({ runtime, ctx, currentModel: event.model });
}

/** Retires unused pending header nonces when no primary turn is prepared. */
function _retireUnpreparedPendingHeader(runtime: BoundRuntime): void {
  if (!runtime.correlator.isPrepared()) {
    runtime.correlator.clearPendingHeader();
  }
}

/** Safely reads `ctx.isIdle()`, returning `false` when absent or throwing. */
function _isContextIdle(ctx: ExtensionContext): boolean {
  const candidate = ctx as { isIdle?: unknown };
  if (typeof candidate.isIdle !== "function") {
    return false;
  }
  try {
    return (candidate.isIdle as () => unknown)() === true;
  } catch {
    return false;
  }
}

/** Blocks user input until startup verification succeeds and lock holds. */
async function _onInput(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): Promise<InputEventResult> {
  const { runtime, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return { action: "handled" };
  }
  _setCurrentContext({ runtime, ctx });
  if (!runtime.isAgentRunActive) {
    _retireUnpreparedPendingHeader(runtime);
  }
  if (runtime.session.getFailure() !== undefined) {
    _markOneShotExitIfNeeded({ runtime, ctx });
    return { action: "handled" };
  }
  if (!runtime.session.isReady()) {
    return { action: "handled" };
  }
  if (!isLockedModel(ctx.model)) {
    if (
      runtime.correlator.isPrepared() ||
      runtime.session.getSnapshot().isGenerating
    ) {
      _latchModelLockFailure({
        runtime,
        ctx,
        code: "model-drift-during-generation",
        message: `Magpie aborted generation because the model drifted from ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}.`,
      });
      return { action: "handled" };
    }
    await _ensureLockedModel({ runtime, ctx, currentModel: ctx.model });
  }
  return runtime.session.isBlocked() || !isLockedModel(ctx.model)
    ? { action: "handled" }
    : { action: "continue" };
}

/** Aborts agent starts whenever the runtime is blocked or model drifted. */
function _onAgentRun(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): void {
  const { runtime, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  _setCurrentContext({ runtime, ctx });
  _retireUnpreparedPendingHeader(runtime);
  const failure = runtime.session.getFailure();
  if (failure !== undefined) {
    _markOneShotExitIfNeeded({ runtime, ctx });
    _abortContextSafely(ctx);
    _notifySafely({ ctx, message: failure.message });
    return;
  }
  if (!isLockedModel(ctx.model)) {
    _latchModelLockFailure({ runtime, ctx, code: "model-lock-unavailable" });
    return;
  }
  if (runtime.session.isBlocked()) {
    _abortContextSafely(ctx);
    _notifySafely({ ctx, message: UNAVAILABLE_MODEL_MESSAGE });
    return;
  }
  runtime.isAgentRunActive = true;
}

/** Retires stale standalone header nonces when a new agent turn begins. */
function _onTurnStart(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): void {
  const { runtime, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  _setCurrentContext({ runtime, ctx });
  runtime.isAgentRunActive = true;
  _retireUnpreparedPendingHeader(runtime);
}

/** Injects a private per-request token later stripped by `chatTransport`. */
function _onBeforeProviderHeaders(
  options: Readonly<{
    runtime: BoundRuntime;
    event: BeforeProviderHeadersEvent;
    ctx: ExtensionContext;
  }>,
): void {
  const { runtime, event, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  _setCurrentContext({ runtime, ctx });
  if (!runtime.session.isReady()) {
    return;
  }
  const token = randomUUID();
  event.headers[MAGPIE_TURN_CORRELATION_HEADER] = token;
  if (_isContextIdle(ctx)) {
    runtime.correlator.recordAuxiliaryHeaderToken(token);
    return;
  }
  runtime.correlator.recordHeaderToken(token);
}

/** Begins prepared-turn correlation and latches known pre-prep ambiguity. */
function _beginPreparedTurnCorrelation(
  options: Readonly<{
    runtime: BoundRuntime;
    payload: unknown;
    ctx: ExtensionContext;
  }>,
): void {
  const { runtime, payload, ctx } = options;
  const record = payload as {
    messages: readonly unknown[];
    tools?: readonly unknown[];
  };
  runtime.correlator.beginPreparedTurn({
    messages: record.messages,
    tools: record.tools,
  });
  const ambiguityMessage = runtime.correlator.getPreparedAmbiguity();
  if (
    ambiguityMessage === undefined ||
    runtime.activeRunSignal?.aborted === true
  ) {
    return;
  }
  _clearPreparedTurnState(runtime);
  runtime.accounting.clear();
  runtime.session.fail({
    available: false,
    code: "chat-correlation-ambiguous",
    message: ambiguityMessage,
    fix: CORRELATION_AMBIGUOUS_FIX,
  });
  _abortContextSafely(ctx);
}

/** Initializes per-request accounting, latching and aborting on bad data. */
function _tryBeginTurnAccounting(
  options: Readonly<{
    runtime: BoundRuntime;
    payload: unknown;
    ctx: ExtensionContext;
  }>,
): boolean {
  const { runtime, payload, ctx } = options;
  try {
    runtime.accounting.begin(payload);
    return true;
  } catch (error: unknown) {
    _clearPreparedTurnState(runtime);
    runtime.accounting.clear();
    runtime.session.fail({
      available: false,
      code: "invalid-provider-payload",
      message: `Magpie blocked an invalid provider request payload for ${MAGPIE_MODEL.id}.`,
      fix: "Check local provider settings and retry with a fresh Magpie session.",
      cause: error,
    });
    _abortContextSafely(ctx);
    return false;
  }
}

/** Validates lock and session, begins accounting, and reserves attempt. */
function _prepareProviderRequest(
  options: Readonly<{
    runtime: BoundRuntime;
    event: BeforeProviderRequestEvent;
    ctx: ExtensionContext;
  }>,
): void {
  const { runtime, event, ctx } = options;
  if (runtime.session.isBlocked()) {
    _clearPreparedTurnState(runtime);
    runtime.accounting.clear();
    if (runtime.session.getFailure() !== undefined) {
      _markOneShotExitIfNeeded({ runtime, ctx });
    }
    _abortContextSafely(ctx);
    return;
  }
  if (!isLockedModel(ctx.model)) {
    _clearPreparedTurnState(runtime);
    runtime.accounting.clear();
    _latchModelLockFailure({ runtime, ctx, code: "model-lock-drift" });
    return;
  }
  if (!_tryBeginTurnAccounting({ runtime, payload: event.payload, ctx })) {
    return;
  }
  if (!runtime.session.reserveAttempt()) {
    _clearPreparedTurnState(runtime);
    runtime.accounting.clear();
    _abortContextSafely(ctx);
    return;
  }
  runtime.activeRunSignal = _readRunSignal(ctx);
  _beginPreparedTurnCorrelation({ runtime, payload: event.payload, ctx });
}

/** Begins accounting and reserves the session attempt before provider send. */
function _onBeforeProviderRequest(
  options: Readonly<{
    runtime: BoundRuntime;
    event: BeforeProviderRequestEvent;
    ctx: ExtensionContext;
  }>,
): undefined {
  const { runtime, event, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return undefined;
  }
  _setCurrentContext({ runtime, ctx });
  try {
    _prepareProviderRequest({ runtime, event, ctx });
  } catch (error: unknown) {
    _clearPreparedTurnState(runtime);
    runtime.accounting.clear();
    runtime.session.fail({
      available: false,
      code: "before-provider-request-error",
      message: `Magpie failed to validate the outgoing provider request for ${MAGPIE_MODEL.id}.`,
      fix: "Verify local Ollama status with `ollama ps`, then relaunch Magpie.",
      cause: error,
    });
    _abortContextSafely(ctx);
  }
  return undefined;
}

/** Resets per-attempt raw stream state before parsing response chunks. */
function _onAfterProviderResponse(
  options: Readonly<{
    runtime: BoundRuntime;
    ctx: ExtensionContext;
  }>,
): void {
  const { runtime, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  _setCurrentContext({ runtime, ctx });
  runtime.accounting.resetAttempt();
}

/** Observes raw stream chunks matching the prescribed provider, API, model. */
function _onProviderStreamEvent(
  options: Readonly<{
    runtime: BoundRuntime;
    event: ProviderStreamEvent;
    ctx: ExtensionContext;
  }>,
): void {
  const { runtime, event, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  _setCurrentContext({ runtime, ctx });
  if (runtime.session.getFailure() !== undefined) {
    return;
  }
  if (!_hasPrescribedIdentity(event)) {
    return;
  }
  if (!_hasValidStreamChunkModel(event.data)) {
    _latchWireModelMismatch({ runtime, ctx });
    return;
  }
  try {
    runtime.accounting.observe(event.data);
  } catch (error: unknown) {
    _clearPreparedTurnState(runtime);
    runtime.accounting.clear();
    runtime.session.fail({
      available: false,
      code: "provider-stream-observe-error",
      message: `Magpie failed to inspect a provider stream frame for ${MAGPIE_MODEL.id}.`,
      fix: `Check local Ollama usage reporting with \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
      cause: error,
    });
    _abortContextSafely(ctx);
  }
}

/** Releases the exact turn reservation on run abort without latching. */
function _abortUnverifiedAssistantTurn(
  options: Readonly<{
    runtime: BoundRuntime;
    message: Readonly<AssistantRoleMessage>;
  }>,
): MessageEndEventResult {
  options.runtime.lastOrdinaryOutcome = "aborted";
  options.runtime.hasTerminalLengthStop = false;
  options.runtime.session.cancelAttempt();
  return _buildAbortedMessageReplacement(options.message);
}

/** Evaluates `complete()` verification outcome and final lock state. */
function _finalizeVerifiedAssistantOutcome(
  options: Readonly<{
    runtime: BoundRuntime;
    message: Readonly<AssistantRoleMessage>;
    ctx: ExtensionContext;
    completion: Readonly<CompleteVerificationResult>;
    runSignal: AbortSignal | undefined;
  }>,
): MessageEndEventResult | undefined {
  const { runtime, message, ctx, completion, runSignal } = options;
  if (
    completion.kind === "aborted-by-run" ||
    (runSignal?.aborted === true &&
      runtime.session.isCurrent() &&
      runtime.session.getFailure() === undefined)
  ) {
    return _abortUnverifiedAssistantTurn({ runtime, message });
  }
  const isAccepted =
    completion.kind === "outcome" &&
    completion.outcome.ok &&
    runtime.session.isCurrent() &&
    runtime.session.getFailure() === undefined;
  if (!isAccepted) {
    if (runtime.session.isCurrent()) {
      _abortContextSafely(ctx);
    }
    return _buildBlockedMessageReplacement(message);
  }
  if (!isLockedModel(ctx.model)) {
    _latchModelLockFailure({ runtime, ctx, code: "model-lock-drift" });
    return _buildBlockedMessageReplacement(message);
  }
  runtime.lastOrdinaryOutcome = undefined;
  runtime.hasTerminalLengthStop = message.stopReason === "length";
  return undefined;
}

/** Builds an input-unverified failure when no physical primary confirmed. */
function _buildUnconfirmedPrimaryVerdict(
  verdict: Readonly<InputIntegrityResult>,
): FailedIntegrityVerdict {
  return {
    kind: "input unverified",
    estimate: verdict.estimate,
    raw: verdict.raw,
    reported: verdict.reported,
    shortfall: undefined,
    threshold: undefined,
    reason:
      "No correlated physical primary provider response was confirmed for this turn.",
  };
}

/** Reconciles primary correlation and accounting before post-chat proof. */
function _reconcileAssistantIntegrity(
  options: Readonly<{
    runtime: BoundRuntime;
    message: Readonly<AssistantRoleMessage>;
    ctx: ExtensionContext;
  }>,
):
  | { ok: true; reported: number }
  | { ok: false; result: MessageEndEventResult } {
  const { runtime, message, ctx } = options;
  const activeWindow = runtime.session.getSnapshot().resident?.contextLength;
  const verdict = _finishTurnAccounting({ runtime, message });
  if (!runtime.correlator.hasConfirmedPrimaryResponse()) {
    runtime.session.fail(
      _buildIntegrityFailure({
        verdict: _buildUnconfirmedPrimaryVerdict(verdict),
        activeWindow,
      }),
    );
    _abortContextSafely(ctx);
    return { ok: false, result: _buildBlockedMessageReplacement(message) };
  }
  if (verdict.kind !== "verified") {
    runtime.session.fail(_buildIntegrityFailure({ verdict, activeWindow }));
    _abortContextSafely(ctx);
    return { ok: false, result: _buildBlockedMessageReplacement(message) };
  }
  return { ok: true, reported: verdict.reported };
}

/** Reconciles accounting, verifies residency, and accepts or blocks reply. */
async function _verifyAndCompleteAssistantMessage(
  options: Readonly<{
    runtime: BoundRuntime;
    message: Readonly<AssistantRoleMessage>;
    ctx: ExtensionContext;
  }>,
): Promise<MessageEndEventResult | undefined> {
  const { runtime, message, ctx } = options;
  if (!isLockedModel(ctx.model) || !_hasPrescribedIdentity(message)) {
    _latchModelLockFailure({ runtime, ctx, code: "model-lock-drift" });
    return _buildBlockedMessageReplacement(message);
  }
  if (!_hasValidAssistantResponseModel(message)) {
    _latchWireModelMismatch({ runtime, ctx });
    return _buildBlockedMessageReplacement(message);
  }
  if (
    _isActiveRunAborted({ runtime, ctx }) &&
    runtime.session.isCurrent() &&
    runtime.session.getFailure() === undefined
  ) {
    return _abortUnverifiedAssistantTurn({ runtime, message });
  }
  const integrity = _reconcileAssistantIntegrity({ runtime, message, ctx });
  if (!integrity.ok) {
    return integrity.result;
  }
  const runSignal = _readRunSignal(ctx) ?? runtime.activeRunSignal;
  const completion = await _completeSessionVerification({
    runtime,
    verifiedInput: integrity.reported,
    runSignal,
  });
  return _finalizeVerifiedAssistantOutcome({
    runtime,
    message,
    ctx,
    completion,
    runSignal,
  });
}

/** Returns true when the current or prepared run signal is aborted. */
function _isActiveRunAborted(
  options: Readonly<{
    runtime: Readonly<BoundRuntime>;
    ctx: ExtensionContext;
  }>,
): boolean {
  return (
    options.runtime.activeRunSignal?.aborted === true ||
    _readRunSignal(options.ctx)?.aborted === true
  );
}

/** Returns the prepared run signal only for requests scoped to that turn. */
function _getPreparedRunSignal(
  options: Readonly<{
    runtime: Readonly<BoundRuntime>;
    correlationToken: string | undefined;
  }>,
): AbortSignal | undefined {
  if (
    !options.runtime.correlator.matchesPreparedTurn(options.correlationToken)
  ) {
    return undefined;
  }
  return (
    options.runtime.activeRunSignal ??
    _readRunSignal(options.runtime.currentCtx)
  );
}

/** Verifies or cancels a completed assistant turn before tools run. */
async function _handleAssistantMessageEnd(
  options: Readonly<{
    runtime: BoundRuntime;
    message: Readonly<AssistantRoleMessage>;
    ctx: ExtensionContext;
  }>,
): Promise<MessageEndEventResult | undefined> {
  const { runtime, message, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return _buildBlockedMessageReplacement(message);
  }
  if (runtime.session.getFailure() !== undefined) {
    _abortContextSafely(ctx);
    return _buildBlockedMessageReplacement(message);
  }
  if (message.stopReason === "error") {
    if (_isActiveRunAborted({ runtime, ctx })) {
      return _abortUnverifiedAssistantTurn({ runtime, message });
    }
    runtime.lastOrdinaryOutcome = "transport-error";
    runtime.hasTerminalLengthStop = false;
    runtime.session.cancelAttempt();
    return undefined;
  }
  if (message.stopReason === "aborted") {
    runtime.lastOrdinaryOutcome = "aborted";
    runtime.hasTerminalLengthStop = false;
    runtime.session.cancelAttempt();
    return undefined;
  }
  return await _verifyAndCompleteAssistantMessage({ runtime, message, ctx });
}

/** Latches an unexpected `message_end` error when this session is current. */
function _latchMessageEndError(
  options: Readonly<{
    runtime: BoundRuntime;
    ctx: ExtensionContext;
    error: unknown;
  }>,
): void {
  const { runtime, ctx, error } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  runtime.session.fail({
    available: false,
    code: "message-end-verification-error",
    message: `Magpie blocked an unreliable response after an unexpected verification error for ${MAGPIE_MODEL.id}. Any already streamed text is unreliable.`,
    fix: `Check local Ollama status with \`ollama ps\` and \`ollama show ${MAGPIE_MODEL.id}\`, discard any streamed output, and relaunch Magpie.`,
    cause: error,
  });
  _abortContextSafely(ctx);
}

/** Runs post-chat checks for assistant messages and clears counts on exit. */
async function _onMessageEnd(
  options: Readonly<{
    runtime: BoundRuntime;
    event: MessageEndEvent;
    ctx: ExtensionContext;
  }>,
): Promise<MessageEndEventResult | undefined> {
  const { runtime, event, ctx } = options;
  if (event.message.role !== "assistant") {
    return undefined;
  }
  if (runtime.session.isCurrent()) {
    _setCurrentContext({ runtime, ctx });
  }
  try {
    return await _handleAssistantMessageEnd({
      runtime,
      message: event.message,
      ctx,
    });
  } catch (error: unknown) {
    _latchMessageEndError({ runtime, ctx, error });
    return _buildBlockedMessageReplacement(event.message);
  } finally {
    _clearPreparedTurnState(runtime);
    runtime.accounting.clear();
  }
}

/** Blocks tool execution as a last-resort gate whenever session is blocked. */
function _onToolCall(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): ToolCallEventResult | undefined {
  const { runtime, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return {
      block: true,
      reason: "Magpie blocked tool execution on an inactive session.",
    };
  }
  _setCurrentContext({ runtime, ctx });
  if (!isLockedModel(ctx.model) && runtime.session.getFailure() === undefined) {
    _latchModelLockFailure({
      runtime,
      ctx,
      code: "model-drift-during-generation",
    });
  }
  if (runtime.session.isBlocked() || !isLockedModel(ctx.model)) {
    _abortContextSafely(ctx);
    return {
      block: true,
      reason:
        runtime.session.getFailure()?.message ?? UNAVAILABLE_MODEL_MESSAGE,
    };
  }
  return undefined;
}

/** Clears pending accounting counts after compaction completes or fails. */
function _onSessionCompact(runtime: BoundRuntime): void {
  if (!runtime.session.isCurrent()) {
    return;
  }
  _retireUnpreparedPendingHeader(runtime);
  runtime.accounting.clear();
}

/** Retires unused standalone header nonces after tree navigation completes. */
function _onSessionTree(runtime: BoundRuntime): void {
  if (!runtime.session.isCurrent()) {
    return;
  }
  _retireUnpreparedPendingHeader(runtime);
}

/** Releases dangling reservations and marks failed one-shot runs nonzero. */
function _onAgentSettled(
  options: Readonly<{
    runtime: BoundRuntime;
    event: AgentSettledEvent;
    ctx: ExtensionContext;
  }>,
): void {
  const { runtime, event, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  _setCurrentContext({ runtime, ctx });
  runtime.isAgentRunActive = false;
  runtime.accounting.clear();
  if (runtime.correlator.isPrepared()) {
    _clearPreparedTurnState(runtime);
    runtime.session.cancelAttempt();
  } else {
    _clearPreparedTurnState(runtime);
  }
  const wasTruncatedOutput = runtime.hasTerminalLengthStop;
  runtime.hasTerminalLengthStop = false;
  const terminalOutcome = runtime.lastOrdinaryOutcome;
  runtime.lastOrdinaryOutcome = undefined;
  if (runtime.session.getFailure() !== undefined) {
    _markOneShotExitIfNeeded({ runtime, ctx });
    return;
  }
  if (wasTruncatedOutput && !event.aborted) {
    _reportOneShotOutputTruncation({ runtime, ctx });
    return;
  }
  if (
    terminalOutcome === "transport-error" ||
    terminalOutcome === "aborted" ||
    event.aborted
  ) {
    _markOneShotExitIfNeeded({ runtime, ctx });
  }
}

/** Disposes only this extension instance's session, transport, and timers. */
async function _onSessionShutdown(
  options: Readonly<{
    runtime: BoundRuntime;
    event: SessionShutdownEvent;
    ctx: ExtensionContext;
  }>,
): Promise<void> {
  const { runtime, event, ctx } = options;
  if (runtime.session.isCurrent()) {
    _setCurrentContext({ runtime, ctx });
    _updateInMemoryForkGrace({ runtime, reason: event.reason, ctx });
  }
  runtime.disposeMode = event.reason === "quit" ? "quit" : "replacement";
  await runtime.session.dispose();
}

/** Emits sanitized stderr error, aborts, and marks one-shot exit code once. */
function _onFirstFailure(
  options: Readonly<{
    runtime: BoundRuntime;
    failure: Readonly<SessionFailure>;
  }>,
): void {
  const { runtime, failure } = options;
  runtime.isAgentRunActive = false;
  _clearPreparedTurnState(runtime);
  runtime.lastOrdinaryOutcome = undefined;
  runtime.hasTerminalLengthStop = false;
  runtime.accounting.clear();
  _reportFailureOnce({
    owner: runtime.owner,
    reportError: runtime.reportError,
    failure,
  });
  const ctx = runtime.currentCtx;
  if (ctx !== undefined) {
    _abortContextSafely(ctx);
    _markOneShotExitIfNeeded({ runtime, ctx });
  }
}

/** Invokes a cleanup callback, ignoring throws so teardown finishes. */
function _runCleanupSafely(cleanup: () => void): void {
  try {
    cleanup();
  } catch {
    // Ignore secondary cleanup errors during teardown.
  }
}

/** Closes `dispatcher`, catching both synchronous throws and rejections. */
function _closeDispatcherSafely(dispatcher: Dispatcher): Promise<void> {
  try {
    return Promise.resolve(dispatcher.close()).catch(_noop);
  } catch {
    return Promise.resolve();
  }
}

/** Cleans up handlers, transport, accounting, context, and dispatcher. */
function _disposeBoundResources(runtime: BoundRuntime): Promise<void> {
  const keepGate = runtime.disposeMode !== "quit";
  runtime.currentCtx = undefined;
  runtime.isAgentRunActive = false;
  _clearPreparedTurnState(runtime);
  runtime.lastOrdinaryOutcome = undefined;
  runtime.hasTerminalLengthStop = false;
  runtime.accounting.clear();
  _runCleanupSafely(() => {
    runtime.restoreTransport({ keepGate });
  });
  _runCleanupSafely(() => {
    runtime.restoreSessionGate({ keepGate });
  });
  runtime.unsubscribes.splice(0).forEach(_runCleanupSafely);
  runtime.closeDispatcherPromise ??= _closeDispatcherSafely(runtime.dispatcher);
  return runtime.closeDispatcherPromise;
}

/** Registers one handler on `pi` and tracks its unsubscribe immediately. */
function _registerOn(
  options: Readonly<{
    runtime: BoundRuntime;
    unsubscribe: (() => void) | undefined;
  }>,
): void {
  if (typeof options.unsubscribe === "function") {
    options.runtime.unsubscribes.push(options.unsubscribe);
  }
}

/** Registers session lifecycle and model-selection handlers on `pi`. */
function _registerLifecycleHandlers(runtime: BoundRuntime): void {
  const { pi } = runtime;
  const track = (unsubscribe: (() => void) | undefined) => {
    _registerOn({ runtime, unsubscribe });
  };
  track(
    pi.on("session_before_switch", (event, ctx) => {
      return _onSessionBeforeSwitch({ runtime, event, ctx });
    }),
  );
  track(
    pi.on("session_start", (_event, ctx) => {
      return _onSessionStart({ runtime, ctx });
    }),
  );
  track(
    pi.on("model_select", (event, ctx) => {
      return _onModelSelect({ runtime, event, ctx });
    }),
  );
  track(
    pi.on("session_compact", () => {
      _onSessionCompact(runtime);
    }),
  );
  track(
    pi.on("session_compact_failed", () => {
      _onSessionCompact(runtime);
    }),
  );
  track(
    pi.on("session_tree", () => {
      _onSessionTree(runtime);
    }),
  );
  track(
    pi.on("session_shutdown", (event, ctx) => {
      return _onSessionShutdown({ runtime, event, ctx });
    }),
  );
}

/** Registers provider request, response, and stream observation handlers. */
function _registerProviderHandlers(runtime: BoundRuntime): void {
  const { pi } = runtime;
  const track = (unsubscribe: (() => void) | undefined) => {
    _registerOn({ runtime, unsubscribe });
  };
  track(
    pi.on("before_provider_headers", (event, ctx) => {
      _onBeforeProviderHeaders({ runtime, event, ctx });
    }),
  );
  track(
    pi.on("before_provider_request", (event, ctx) => {
      return _onBeforeProviderRequest({ runtime, event, ctx });
    }),
  );
  track(
    pi.on("after_provider_response", (_event, ctx) => {
      _onAfterProviderResponse({ runtime, ctx });
    }),
  );
  track(
    pi.on("provider_stream_event", (event, ctx) => {
      _onProviderStreamEvent({ runtime, event, ctx });
    }),
  );
}

/** Registers input, agent, message, settlement, and tool guard handlers. */
function _registerGuardHandlers(runtime: BoundRuntime): void {
  const { pi } = runtime;
  const track = (unsubscribe: (() => void) | undefined) => {
    _registerOn({ runtime, unsubscribe });
  };
  const onAgentRun = (_event: unknown, ctx: ExtensionContext): void => {
    _onAgentRun({ runtime, ctx });
  };
  track(
    pi.on("input", (_event, ctx) => {
      return _onInput({ runtime, ctx });
    }),
  );
  track(pi.on("before_agent_start", onAgentRun));
  track(pi.on("agent_start", onAgentRun));
  track(
    pi.on("turn_start", (_event, ctx) => {
      _onTurnStart({ runtime, ctx });
    }),
  );
  track(
    pi.on("message_end", (event, ctx) => {
      return _onMessageEnd({ runtime, event, ctx });
    }),
  );
  track(
    pi.on("tool_call", (_event, ctx) => {
      return _onToolCall({ runtime, ctx });
    }),
  );
  track(
    pi.on("agent_settled", (event, ctx) => {
      _onAgentSettled({ runtime, event, ctx });
    }),
  );
}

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
    restoreTransport: _noop,
    restoreSessionGate: _noop,
    guardedSessionCtor: undefined,
    unsubscribes: [],
    closeDispatcherPromise: undefined,
  };
}

/** Builds the default child readiness checker backed by direct Ollama HTTP. */
function _resolveSessionCheck(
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

type CreateDetachedBlockerOptions = {
  owner: SessionOwner;
  reportError: ReportRuntimeError;
  onOneShotFailure: (() => void) | undefined;
  getLastMode: () => ExtensionContext["mode"] | undefined;
  cause?: unknown;
};

/** Builds the detached admission-gate blocker after replacement loss. */
function _createDetachedGateBlocker(
  options: Readonly<CreateDetachedBlockerOptions>,
): () => Error {
  return () => {
    const existing = options.owner.getFailure();
    const failure =
      existing ??
      options.owner.latchFailure({
        available: false,
        code: "session-replacement-failed",
        message: REPLACEMENT_FAILED_MESSAGE,
        fix: REPLACEMENT_FAILED_FIX,
        cause: options.cause,
      }).failure;
    _reportFailureOnce({
      owner: options.owner,
      reportError: options.reportError,
      failure,
    });
    const mode = options.getLastMode();
    if (mode === "json" || mode === "print") {
      options.onOneShotFailure?.();
    }
    return new Error(failure.message);
  };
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
  _reportFailureOnce({
    owner: options.owner,
    reportError,
    failure: latched.failure,
  });
  if (options.lastMode === "json" || options.lastMode === "print") {
    options.onOneShotFailure?.();
  }
  return installDetachedAdmissionGate({
    onBlocked: _createDetachedGateBlocker({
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
      return _checkTransportModel(runtime);
    },
    correlateAttempt: (input) => {
      return runtime.correlator.correlate(input);
    },
    getPreparedRunSignal: (correlationToken) => {
      return _getPreparedRunSignal({ runtime, correlationToken });
    },
    onGateBlocked: _createDetachedGateBlocker({
      owner,
      reportError: runtime.reportError,
      onOneShotFailure: runtime.onOneShotFailure,
      getLastMode: () => {
        return runtime.lastMode;
      },
    }),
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

/** Claims owner identity first so un-shutdown predecessors restore fetch. */
function _createClaimedSession(
  options: Readonly<CreateClaimedSessionOptions>,
): ChildSession {
  return createSession({
    owner: options.owner,
    clock: options.clock,
    check: (request) => {
      const resolvedCheck = options.getCheck();
      if (resolvedCheck === undefined) {
        throw new Error("Magpie readiness checker is not initialized.");
      }
      return resolvedCheck(request);
    },
    publish: (status) => {
      const runtime = options.getRuntime();
      if (runtime !== undefined) {
        _publishStatusText({ runtime, status });
      }
    },
    onFailure: (failure) => {
      const runtime = options.getRuntime();
      if (runtime !== undefined) {
        _onFirstFailure({ runtime, failure });
      }
    },
    onDispose: () => {
      const runtime = options.getRuntime();
      return runtime === undefined
        ? Promise.resolve()
        : _disposeBoundResources(runtime);
    },
  });
}

/** Rolls back partial setup while retaining a fail-closed admission gate. */
function _rollbackPartialBind(
  options: Readonly<{
    bindOptions: Readonly<BindSessionOptions>;
    session: ChildSession | undefined;
    dispatcher: Dispatcher | undefined;
    runtime: BoundRuntime | undefined;
    cause: unknown;
  }>,
): void {
  if (options.runtime !== undefined) {
    options.runtime.disposeMode = "replacement";
  }
  if (options.session !== undefined) {
    void options.session.dispose().catch(_noop);
  }
  if (options.runtime === undefined && options.dispatcher !== undefined) {
    void _closeDispatcherSafely(options.dispatcher);
  }
  retainProcessAdmissionGate({
    owner: options.bindOptions.owner,
    reportError: options.bindOptions.reportError,
    onOneShotFailure: options.bindOptions.onOneShotFailure,
    lastMode: options.runtime?.lastMode,
    cause: options.cause,
  });
}

type BindLateRefs = {
  check: SessionCheck | undefined;
  runtime: BoundRuntime | undefined;
};

type WireBoundRuntimeOptions = {
  options: Readonly<BindSessionOptions>;
  session: ChildSession;
  accounting: InputAccounting;
  dispatcher: Dispatcher;
  lateRefs: BindLateRefs;
};

/** Resolves check, creates runtime, installs transport, and registers hooks. */
function _wireBoundRuntime(params: Readonly<WireBoundRuntimeOptions>): void {
  const { options, session, accounting, dispatcher, lateRefs } = params;
  lateRefs.check = _resolveSessionCheck({ bindOptions: options, dispatcher });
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
  _registerLifecycleHandlers(runtime);
  _registerProviderHandlers(runtime);
  _registerGuardHandlers(runtime);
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
