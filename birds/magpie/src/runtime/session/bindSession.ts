import { Output, assertBirdSession } from "@avandar/aiviary-core";
import type { AssertBirdSessionOptions } from "@avandar/aiviary-core";
import type {
  AgentSettledEvent,
  BeforeProviderRequestEvent,
  ExtensionAPI,
  ExtensionContext,
  InputEventResult,
  MessageEndEvent,
  MessageEndEventResult,
  ModelSelectEvent,
  ProviderStreamEvent,
  SessionBeforeSwitchEvent,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import type { Dispatcher } from "undici";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import {
  isLockedModel,
  restoreMagpieModel,
} from "../../model/restoreMagpieModel/restoreMagpieModel.ts";
import type { LockedModelCandidate } from "../../model/restoreMagpieModel/restoreMagpieModel.ts";
import { installChatTransport } from "../chatTransport/chatTransport.ts";
import type { ChatModelCheckResult } from "../chatTransport/chatTransport.ts";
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

/** Non-retryable replacement error message for blocked assistant responses. */
export const BLOCKED_ASSISTANT_ERROR_MESSAGE =
  "Magpie blocked this unreliable response. Relaunch after correction." as const;

const UNAVAILABLE_MODEL_MESSAGE = `Magpie could not restore ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}.`;
const MODEL_LOCK_FIX = `Verify ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} at ${MAGPIE_MODEL.baseUrl} with \`ollama ps\`, then relaunch Magpie.`;
const UNCONFINED_SWITCH_MESSAGE =
  "Magpie blocked switching to an unconfined session.";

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
  currentCtx: ExtensionContext | undefined;
  isRestoring: boolean;
  isPreparedTurn: boolean;
  lastOrdinaryOutcome: OrdinaryTerminalOutcome | undefined;
  restoreTransport: () => void;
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

/** Triggers the one-shot exit callback for `json` and `print` modes only. */
function _markOneShotExitIfNeeded(
  options: Readonly<{ runtime: Readonly<BoundRuntime>; ctx: ExtensionContext }>,
): void {
  let mode: ExtensionContext["mode"] | undefined;
  try {
    mode = options.ctx.mode;
  } catch {
    return;
  }
  if (mode === "json" || mode === "print") {
    options.runtime.onOneShotFailure?.();
  }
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

/** Runs `session.complete()`, swallowing abort rejections on disposal. */
async function _completeSessionVerification(
  options: Readonly<{
    runtime: Readonly<BoundRuntime>;
    verifiedInput: number;
  }>,
): Promise<SessionCheckOutcome | undefined> {
  try {
    return await options.runtime.session.complete({
      verifiedInput: options.verifiedInput,
    });
  } catch {
    return undefined;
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

/** Validates an in-session switch target inside Magpie's session directory. */
async function _onSessionBeforeSwitch(
  options: Readonly<{
    runtime: Readonly<BoundRuntime>;
    event: SessionBeforeSwitchEvent;
    ctx: ExtensionContext;
  }>,
): Promise<{ cancel: true } | undefined> {
  const { runtime, event, ctx } = options;
  if (!runtime.session.isCurrent() || event.reason === "new") {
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
  runtime.currentCtx = ctx;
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
  runtime.currentCtx = ctx;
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
  if (runtime.isPreparedTurn || runtime.session.getSnapshot().isGenerating) {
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

/** Blocks user input until startup verification succeeds and lock holds. */
async function _onInput(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): Promise<InputEventResult> {
  const { runtime, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return { action: "handled" };
  }
  runtime.currentCtx = ctx;
  if (runtime.session.getFailure() !== undefined) {
    _markOneShotExitIfNeeded({ runtime, ctx });
    return { action: "handled" };
  }
  if (!runtime.session.isReady()) {
    return { action: "handled" };
  }
  if (!isLockedModel(ctx.model)) {
    if (runtime.isPreparedTurn || runtime.session.getSnapshot().isGenerating) {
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
  runtime.currentCtx = ctx;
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
  }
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
    runtime.isPreparedTurn = false;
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
    runtime.isPreparedTurn = false;
    runtime.accounting.clear();
    if (runtime.session.getFailure() !== undefined) {
      _markOneShotExitIfNeeded({ runtime, ctx });
    }
    _abortContextSafely(ctx);
    return;
  }
  if (!isLockedModel(ctx.model)) {
    runtime.isPreparedTurn = false;
    runtime.accounting.clear();
    _latchModelLockFailure({ runtime, ctx, code: "model-lock-drift" });
    return;
  }
  if (!_tryBeginTurnAccounting({ runtime, payload: event.payload, ctx })) {
    return;
  }
  if (!runtime.session.reserveAttempt()) {
    runtime.isPreparedTurn = false;
    runtime.accounting.clear();
    _abortContextSafely(ctx);
    return;
  }
  runtime.isPreparedTurn = true;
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
  runtime.currentCtx = ctx;
  try {
    _prepareProviderRequest({ runtime, event, ctx });
  } catch (error: unknown) {
    runtime.isPreparedTurn = false;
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
  runtime.currentCtx = ctx;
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
  runtime.currentCtx = ctx;
  if (runtime.session.getFailure() !== undefined) {
    return;
  }
  if (!_hasPrescribedIdentity(event)) {
    return;
  }
  try {
    runtime.accounting.observe(event.data);
  } catch (error: unknown) {
    runtime.isPreparedTurn = false;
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
  const activeWindow = runtime.session.getSnapshot().resident?.contextLength;
  const verdict = _finishTurnAccounting({ runtime, message });
  if (verdict.kind !== "verified") {
    runtime.session.fail(_buildIntegrityFailure({ verdict, activeWindow }));
    _abortContextSafely(ctx);
    return _buildBlockedMessageReplacement(message);
  }
  const outcome = await _completeSessionVerification({
    runtime,
    verifiedInput: verdict.reported,
  });
  const isAccepted =
    outcome !== undefined &&
    outcome.ok &&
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
  return undefined;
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
    runtime.lastOrdinaryOutcome = "transport-error";
    runtime.session.cancelAttempt();
    return undefined;
  }
  if (message.stopReason === "aborted") {
    runtime.lastOrdinaryOutcome = "aborted";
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
    runtime.currentCtx = ctx;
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
    runtime.isPreparedTurn = false;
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
  runtime.currentCtx = ctx;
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
function _onSessionCompact(runtime: Readonly<BoundRuntime>): void {
  if (!runtime.session.isCurrent()) {
    return;
  }
  runtime.accounting.clear();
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
  runtime.currentCtx = ctx;
  runtime.accounting.clear();
  if (runtime.isPreparedTurn) {
    runtime.isPreparedTurn = false;
    runtime.session.cancelAttempt();
  }
  const terminalOutcome = runtime.lastOrdinaryOutcome;
  runtime.lastOrdinaryOutcome = undefined;
  if (
    runtime.session.getFailure() !== undefined ||
    terminalOutcome === "transport-error" ||
    terminalOutcome === "aborted" ||
    event.aborted
  ) {
    _markOneShotExitIfNeeded({ runtime, ctx });
  }
}

/** Disposes only this extension instance's session, transport, and timers. */
async function _onSessionShutdown(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): Promise<void> {
  const { runtime, ctx } = options;
  if (runtime.session.isCurrent()) {
    runtime.currentCtx = ctx;
  }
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
  runtime.isPreparedTurn = false;
  runtime.lastOrdinaryOutcome = undefined;
  runtime.accounting.clear();
  runtime.reportError({
    command: "magpie",
    message: failure.message,
    fix: failure.fix,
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
  runtime.currentCtx = undefined;
  runtime.isPreparedTurn = false;
  runtime.lastOrdinaryOutcome = undefined;
  runtime.accounting.clear();
  _runCleanupSafely(runtime.restoreTransport);
  runtime.unsubscribes.splice(0).forEach(_runCleanupSafely);
  runtime.closeDispatcherPromise ??= _closeDispatcherSafely(runtime.dispatcher);
  return runtime.closeDispatcherPromise;
}

/** Records a pi event unsubscribe callback when returned as a function. */
function _trackUnsubscribe(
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
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("session_before_switch", (event, ctx) => {
      return _onSessionBeforeSwitch({ runtime, event, ctx });
    }),
  });
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("session_start", (_event, ctx) => {
      return _onSessionStart({ runtime, ctx });
    }),
  });
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("model_select", (event, ctx) => {
      return _onModelSelect({ runtime, event, ctx });
    }),
  });
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("session_compact", () => {
      _onSessionCompact(runtime);
    }),
  });
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("session_compact_failed", () => {
      _onSessionCompact(runtime);
    }),
  });
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("session_shutdown", (_event, ctx) => {
      return _onSessionShutdown({ runtime, ctx });
    }),
  });
}

/** Registers provider request, response, and stream observation handlers. */
function _registerProviderHandlers(runtime: BoundRuntime): void {
  const { pi } = runtime;
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("before_provider_request", (event, ctx) => {
      return _onBeforeProviderRequest({ runtime, event, ctx });
    }),
  });
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("after_provider_response", (_event, ctx) => {
      _onAfterProviderResponse({ runtime, ctx });
    }),
  });
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("provider_stream_event", (event, ctx) => {
      _onProviderStreamEvent({ runtime, event, ctx });
    }),
  });
}

/** Registers input, agent, message, settlement, and tool guard handlers. */
function _registerGuardHandlers(runtime: BoundRuntime): void {
  const { pi } = runtime;
  const onAgentRun = (_event: unknown, ctx: ExtensionContext): void => {
    _onAgentRun({ runtime, ctx });
  };
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("input", (_event, ctx) => {
      return _onInput({ runtime, ctx });
    }),
  });
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("before_agent_start", onAgentRun),
  });
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("agent_start", onAgentRun),
  });
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("message_end", (event, ctx) => {
      return _onMessageEnd({ runtime, event, ctx });
    }),
  });
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("tool_call", (_event, ctx) => {
      return _onToolCall({ runtime, ctx });
    }),
  });
  _trackUnsubscribe({
    runtime,
    unsubscribe: pi.on("agent_settled", (event, ctx) => {
      _onAgentSettled({ runtime, event, ctx });
    }),
  });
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
    currentCtx: undefined,
    isRestoring: false,
    isPreparedTurn: false,
    lastOrdinaryOutcome: undefined,
    restoreTransport: _noop,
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

/** Installs the guarded provider chat transport for `runtime`. */
function _installBoundTransport(runtime: Readonly<BoundRuntime>): () => void {
  return installChatTransport({
    session: runtime.session,
    accounting: runtime.accounting,
    dispatcher: runtime.dispatcher,
    isCurrent: () => {
      return runtime.session.isCurrent();
    },
    checkModel: () => {
      return _checkTransportModel(runtime);
    },
    isPreparedTurn: () => {
      return runtime.isPreparedTurn;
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

/** Rolls back partial setup if `bindSession` fails after claiming ownership. */
function _rollbackPartialBind(
  options: Readonly<{
    session: ChildSession;
    dispatcher: Dispatcher;
    hasRuntime: boolean;
  }>,
): void {
  void options.session.dispose().catch(_noop);
  if (!options.hasRuntime) {
    void _closeDispatcherSafely(options.dispatcher);
  }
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
  runtime.restoreTransport = _installBoundTransport(runtime);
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
  const dispatcher = (options.createDispatcher ?? createDirectDispatcher)();
  const accounting = options.accounting ?? createAccounting();
  const lateRefs: BindLateRefs = { check: undefined, runtime: undefined };
  const session = _createClaimedSession({
    owner: options.owner,
    clock: options.clock,
    getCheck: () => {
      return lateRefs.check;
    },
    getRuntime: () => {
      return lateRefs.runtime;
    },
  });

  try {
    _wireBoundRuntime({ options, session, accounting, dispatcher, lateRefs });
  } catch (error: unknown) {
    _rollbackPartialBind({
      session,
      dispatcher,
      hasRuntime: lateRefs.runtime !== undefined,
    });
    throw error;
  }

  return {
    session,
    accounting,
    dispose: () => {
      return session.dispose();
    },
  };
}
