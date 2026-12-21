import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  isTargetName,
  MAGPIE_MODEL,
} from "../../model/prescription/prescription.ts";
import {
  isLockedModel,
  restoreMagpieModel,
} from "../../model/restoreMagpieModel/restoreMagpieModel.ts";
import type { LockedModelCandidate } from "../../model/restoreMagpieModel/restoreMagpieModel.ts";
import type { ChatModelCheckResult } from "../chatTransport/chatTransport.ts";
import type { SessionCheckOutcome } from "../session/session.ts";
import {
  MODEL_LOCK_FIX,
  UNAVAILABLE_MODEL_MESSAGE,
  WIRE_MODEL_MISMATCH_FIX,
  WIRE_MODEL_MISMATCH_MESSAGE,
} from "./bindSession.constants.ts";
import type {
  AssistantRoleMessage,
  BoundRuntime,
  CompleteVerificationResult,
  LatchModelLockFailureOptions,
} from "./bindSession.types.ts";
import {
  abortContextSafely,
  clearPreparedTurnState,
  notifySafely,
} from "./bindSessionContextHelpers.ts";

/** Validates a server-reported wire model name against bare/`:latest` rules. */
function _isValidWireModel(value: unknown): boolean {
  return typeof value === "string" && isTargetName(value);
}

/** Checks `ctx.model` for `installChatTransport`, exposing drifted baseUrl. */
export function checkTransportModel(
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
export function latchModelLockFailure(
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
  abortContextSafely(ctx);
  notifySafely({ ctx, message });
}

/** Restores Magpie's locked model under a reentrancy guard, latching faults. */
export async function ensureLockedModel(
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
    latchModelLockFailure({ runtime, ctx, code: "model-lock-unavailable" });
    return false;
  }
  return runtime.session.getFailure() === undefined;
}

/** Runs `session.start()`, swallowing abort rejections on disposal. */
export async function startSessionVerification(
  runtime: Readonly<BoundRuntime>,
): Promise<SessionCheckOutcome | undefined> {
  try {
    return await runtime.session.start();
  } catch {
    return undefined;
  }
}

/** Runs `session.complete()` with run signal and classifies run aborts. */
export async function completeSessionVerification(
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
export function hasPrescribedIdentity(
  identity: Readonly<{ provider: unknown; api: unknown; model: unknown }>,
): boolean {
  return (
    identity.provider === MAGPIE_MODEL.provider &&
    identity.api === MAGPIE_MODEL.api &&
    identity.model === MAGPIE_MODEL.id
  );
}

/** Checks optional `chunk.model` on a parsed provider stream event frame. */
export function hasValidStreamChunkModel(data: unknown): boolean {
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
export function hasValidAssistantResponseModel(
  message: Readonly<AssistantRoleMessage>,
): boolean {
  const responseModel = (message as { responseModel?: unknown }).responseModel;
  return responseModel === undefined || _isValidWireModel(responseModel);
}

/** Latches a sanitized wire-model contradiction and aborts the active run. */
export function latchWireModelMismatch(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): void {
  const { runtime, ctx } = options;
  clearPreparedTurnState(runtime);
  runtime.accounting.clear();
  runtime.session.fail({
    available: false,
    code: "wire-model-mismatch",
    message: WIRE_MODEL_MISMATCH_MESSAGE,
    fix: WIRE_MODEL_MISMATCH_FIX,
  });
  abortContextSafely(ctx);
}
