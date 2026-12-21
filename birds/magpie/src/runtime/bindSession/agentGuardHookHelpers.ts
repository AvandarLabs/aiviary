import type {
  AgentSettledEvent,
  ExtensionContext,
  InputEventResult,
  ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import { isLockedModel } from "../../model/restoreMagpieModel/restoreMagpieModel.ts";
import { UNAVAILABLE_MODEL_MESSAGE } from "./bindSession.constants.ts";
import type { BoundRuntime } from "./bindSession.types.ts";
import {
  abortContextSafely,
  clearPreparedTurnState,
  markOneShotExitIfNeeded,
  notifySafely,
  reportOneShotOutputTruncation,
  retireUnpreparedPendingHeader,
} from "./bindSessionContextHelpers.ts";
import {
  ensureLockedModel,
  latchModelLockFailure,
} from "./modelLockHelpers.ts";
import { setCurrentContext } from "./sessionManagerGateHelpers.ts";

/** Blocks user input until startup verification succeeds and lock holds. */
export async function onInput(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): Promise<InputEventResult> {
  const { runtime, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return { action: "handled" };
  }
  setCurrentContext({ runtime, ctx });
  if (!runtime.isAgentRunActive) {
    retireUnpreparedPendingHeader(runtime);
  }
  if (runtime.session.getFailure() !== undefined) {
    markOneShotExitIfNeeded({ runtime, ctx });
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
      latchModelLockFailure({
        runtime,
        ctx,
        code: "model-drift-during-generation",
        message: `Magpie aborted generation because the model drifted from ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}.`,
      });
      return { action: "handled" };
    }
    await ensureLockedModel({ runtime, ctx, currentModel: ctx.model });
  }
  return runtime.session.isBlocked() || !isLockedModel(ctx.model)
    ? { action: "handled" }
    : { action: "continue" };
}

/** Aborts agent starts whenever the runtime is blocked or model drifted. */
export function onAgentRun(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): void {
  const { runtime, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  setCurrentContext({ runtime, ctx });
  retireUnpreparedPendingHeader(runtime);
  const failure = runtime.session.getFailure();
  if (failure !== undefined) {
    markOneShotExitIfNeeded({ runtime, ctx });
    abortContextSafely(ctx);
    notifySafely({ ctx, message: failure.message });
    return;
  }
  if (!isLockedModel(ctx.model)) {
    latchModelLockFailure({ runtime, ctx, code: "model-lock-unavailable" });
    return;
  }
  if (runtime.session.isBlocked()) {
    abortContextSafely(ctx);
    notifySafely({ ctx, message: UNAVAILABLE_MODEL_MESSAGE });
    return;
  }
  runtime.isAgentRunActive = true;
}

/** Retires stale standalone header nonces when a new agent turn begins. */
export function onTurnStart(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): void {
  const { runtime, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  setCurrentContext({ runtime, ctx });
  runtime.isAgentRunActive = true;
  retireUnpreparedPendingHeader(runtime);
}

/** Blocks tool execution as a last-resort gate whenever session is blocked. */
export function onToolCall(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): ToolCallEventResult | undefined {
  const { runtime, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return {
      block: true,
      reason: "Magpie blocked tool execution on an inactive session.",
    };
  }
  setCurrentContext({ runtime, ctx });
  if (!isLockedModel(ctx.model) && runtime.session.getFailure() === undefined) {
    latchModelLockFailure({
      runtime,
      ctx,
      code: "model-drift-during-generation",
    });
  }
  if (runtime.session.isBlocked() || !isLockedModel(ctx.model)) {
    abortContextSafely(ctx);
    return {
      block: true,
      reason:
        runtime.session.getFailure()?.message ?? UNAVAILABLE_MODEL_MESSAGE,
    };
  }
  return undefined;
}

/** Releases dangling reservations and marks failed one-shot runs nonzero. */
export function onAgentSettled(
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
  setCurrentContext({ runtime, ctx });
  runtime.isAgentRunActive = false;
  runtime.accounting.clear();
  if (runtime.correlator.isPrepared()) {
    clearPreparedTurnState(runtime);
    runtime.session.cancelAttempt();
  } else {
    clearPreparedTurnState(runtime);
  }
  const wasTruncatedOutput = runtime.hasTerminalLengthStop;
  runtime.hasTerminalLengthStop = false;
  const terminalOutcome = runtime.lastOrdinaryOutcome;
  runtime.lastOrdinaryOutcome = undefined;
  if (runtime.session.getFailure() !== undefined) {
    markOneShotExitIfNeeded({ runtime, ctx });
    return;
  }
  if (wasTruncatedOutput && !event.aborted) {
    reportOneShotOutputTruncation({ runtime, ctx });
    return;
  }
  if (
    terminalOutcome === "transport-error" ||
    terminalOutcome === "aborted" ||
    event.aborted
  ) {
    markOneShotExitIfNeeded({ runtime, ctx });
  }
}
