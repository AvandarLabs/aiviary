import { randomUUID } from "node:crypto";
import type {
  BeforeProviderHeadersEvent,
  BeforeProviderRequestEvent,
  ExtensionContext,
  ProviderStreamEvent,
} from "@earendil-works/pi-coding-agent";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import { isLockedModel } from "../../model/restoreMagpieModel/restoreMagpieModel.ts";
import { MAGPIE_TURN_CORRELATION_HEADER } from "../chatTransport/chatTransport.ts";
import { parseInputPayload } from "../inputIntegrity/inputIntegrity.ts";
import type { ValidatedInputPayload } from "../inputIntegrity/inputIntegrity.ts";
import { CORRELATION_AMBIGUOUS_FIX } from "./bindSession.constants.ts";
import type { BoundRuntime } from "./bindSession.types.ts";
import {
  abortContextSafely,
  clearPreparedTurnState,
  isContextIdle,
  markOneShotExitIfNeeded,
  readRunSignal,
} from "./bindSessionContextHelpers.ts";
import {
  hasPrescribedIdentity,
  hasValidStreamChunkModel,
  latchModelLockFailure,
  latchWireModelMismatch,
} from "./modelLockHelpers.ts";
import { setCurrentContext } from "./sessionManagerGateHelpers.ts";

/** Begins prepared-turn correlation and latches known pre-prep ambiguity. */
function _beginPreparedTurnCorrelation(
  options: Readonly<{
    runtime: BoundRuntime;
    payload: Readonly<ValidatedInputPayload>;
    ctx: ExtensionContext;
  }>,
): void {
  const { runtime, payload, ctx } = options;
  runtime.correlator.beginPreparedTurn({
    messages: payload.messages,
    tools: payload.tools,
  });
  const ambiguityMessage = runtime.correlator.getPreparedAmbiguity();
  if (
    ambiguityMessage === undefined ||
    runtime.activeRunSignal?.aborted === true
  ) {
    return;
  }
  clearPreparedTurnState(runtime);
  runtime.accounting.clear();
  runtime.session.fail({
    available: false,
    code: "chat-correlation-ambiguous",
    message: ambiguityMessage,
    fix: CORRELATION_AMBIGUOUS_FIX,
  });
  abortContextSafely(ctx);
}

/** Initializes per-request accounting, returning the validated payload. */
function _tryBeginTurnAccounting(
  options: Readonly<{
    runtime: BoundRuntime;
    payload: unknown;
    ctx: ExtensionContext;
  }>,
): ValidatedInputPayload | undefined {
  const { runtime, payload, ctx } = options;
  try {
    runtime.accounting.begin(payload);
    return parseInputPayload(payload);
  } catch (error: unknown) {
    clearPreparedTurnState(runtime);
    runtime.accounting.clear();
    runtime.session.fail({
      available: false,
      code: "invalid-provider-payload",
      message: `Magpie blocked an invalid provider request payload for ${MAGPIE_MODEL.id}.`,
      fix: "Check local provider settings and retry with a fresh Magpie session.",
      cause: error,
    });
    abortContextSafely(ctx);
    return undefined;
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
    clearPreparedTurnState(runtime);
    runtime.accounting.clear();
    if (runtime.session.getFailure() !== undefined) {
      markOneShotExitIfNeeded({ runtime, ctx });
    }
    abortContextSafely(ctx);
    return;
  }
  if (!isLockedModel(ctx.model)) {
    clearPreparedTurnState(runtime);
    runtime.accounting.clear();
    latchModelLockFailure({ runtime, ctx, code: "model-lock-drift" });
    return;
  }
  const validatedPayload = _tryBeginTurnAccounting({
    runtime,
    payload: event.payload,
    ctx,
  });
  if (validatedPayload === undefined) {
    return;
  }
  if (!runtime.session.reserveAttempt()) {
    clearPreparedTurnState(runtime);
    runtime.accounting.clear();
    abortContextSafely(ctx);
    return;
  }
  runtime.activeRunSignal = readRunSignal(ctx);
  _beginPreparedTurnCorrelation({ runtime, payload: validatedPayload, ctx });
}

/** Injects a private per-request token later stripped by `chatTransport`. */
export function onBeforeProviderHeaders(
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
  setCurrentContext({ runtime, ctx });
  if (!runtime.session.isReady()) {
    return;
  }
  const token = randomUUID();
  event.headers[MAGPIE_TURN_CORRELATION_HEADER] = token;
  if (isContextIdle(ctx)) {
    runtime.correlator.recordAuxiliaryHeaderToken(token);
    return;
  }
  runtime.correlator.recordHeaderToken(token);
}

/** Begins accounting and reserves the session attempt before provider send. */
export function onBeforeProviderRequest(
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
  setCurrentContext({ runtime, ctx });
  try {
    _prepareProviderRequest({ runtime, event, ctx });
  } catch (error: unknown) {
    clearPreparedTurnState(runtime);
    runtime.accounting.clear();
    runtime.session.fail({
      available: false,
      code: "before-provider-request-error",
      message: `Magpie failed to validate the outgoing provider request for ${MAGPIE_MODEL.id}.`,
      fix: "Verify local Ollama status with `ollama ps`, then relaunch Magpie.",
      cause: error,
    });
    abortContextSafely(ctx);
  }
  return undefined;
}

/** Resets per-attempt raw stream state before parsing response chunks. */
export function onAfterProviderResponse(
  options: Readonly<{
    runtime: BoundRuntime;
    ctx: ExtensionContext;
  }>,
): void {
  const { runtime, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  setCurrentContext({ runtime, ctx });
  runtime.accounting.resetAttempt();
}

/** Observes raw stream chunks matching the prescribed provider, API, model. */
export function onProviderStreamEvent(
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
  setCurrentContext({ runtime, ctx });
  if (runtime.session.getFailure() !== undefined) {
    return;
  }
  if (!hasPrescribedIdentity(event)) {
    return;
  }
  if (!hasValidStreamChunkModel(event.data)) {
    latchWireModelMismatch({ runtime, ctx });
    return;
  }
  try {
    runtime.accounting.observe(event.data);
  } catch (error: unknown) {
    clearPreparedTurnState(runtime);
    runtime.accounting.clear();
    runtime.session.fail({
      available: false,
      code: "provider-stream-observe-error",
      message: `Magpie failed to inspect a provider stream frame for ${MAGPIE_MODEL.id}.`,
      fix: `Check local Ollama usage reporting with \`ollama show ${MAGPIE_MODEL.id}\`, then relaunch Magpie.`,
      cause: error,
    });
    abortContextSafely(ctx);
  }
}
