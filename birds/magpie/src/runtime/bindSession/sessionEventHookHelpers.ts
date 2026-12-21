import type {
  ExtensionContext,
  ModelSelectEvent,
  SessionBeforeSwitchEvent,
  SessionShutdownEvent,
} from "@earendil-works/pi-coding-agent";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import { isLockedModel } from "../../model/restoreMagpieModel/restoreMagpieModel.ts";
import type { SessionFailure } from "../session/session.ts";
import { UNCONFINED_SWITCH_MESSAGE } from "./bindSession.constants.ts";
import type { BoundRuntime } from "./bindSession.types.ts";
import {
  abortContextSafely,
  clearPreparedTurnState,
  closeDispatcherSafely,
  markOneShotExitIfNeeded,
  notifySafely,
  publishStatusText,
  reportFailureOnce,
  retireUnpreparedPendingHeader,
  runCleanupSafely,
} from "./bindSessionContextHelpers.ts";
import {
  ensureLockedModel,
  latchModelLockFailure,
  startSessionVerification,
} from "./modelLockHelpers.ts";
import {
  attachSessionManagerGate,
  setCurrentContext,
  updateInMemoryForkGrace,
} from "./sessionManagerGateHelpers.ts";

/** Validates an in-session switch target inside Magpie's session directory. */
export async function onSessionBeforeSwitch(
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
  attachSessionManagerGate({ runtime, ctx });
  if (event.reason === "new") {
    return undefined;
  }
  const sessionDir = ctx.sessionManager.getSessionDir();
  if (event.targetSessionFile === undefined || sessionDir === "") {
    notifySafely({ ctx, message: UNCONFINED_SWITCH_MESSAGE });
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
    notifySafely({ ctx, message: `Magpie blocked session switch${detail}` });
    return { cancel: true };
  }
}

/** Gates startup, restores the model, then verifies local residency. */
export async function onSessionStart(
  options: Readonly<{ runtime: BoundRuntime; ctx: ExtensionContext }>,
): Promise<void> {
  const { runtime, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  setCurrentContext({ runtime, ctx });
  publishStatusText({ runtime, status: runtime.session.getStatus() });
  if (runtime.session.getFailure() !== undefined) {
    markOneShotExitIfNeeded({ runtime, ctx });
    return;
  }
  const isLocked = await ensureLockedModel({
    runtime,
    ctx,
    currentModel: ctx.model,
  });
  if (!isLocked || !runtime.session.isCurrent()) {
    return;
  }
  const outcome = await startSessionVerification(runtime);
  if (outcome === undefined || !outcome.ok || !runtime.session.isCurrent()) {
    return;
  }
  if (!isLockedModel(ctx.model)) {
    latchModelLockFailure({ runtime, ctx, code: "model-lock-drift" });
  }
}

/** Reasserts the model lock on `model_select` without clearing a latch. */
export async function onModelSelect(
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
  setCurrentContext({ runtime, ctx });
  if (runtime.isRestoring) {
    return;
  }
  const isEventLocked = isLockedModel(event.model) && isLockedModel(ctx.model);
  if (runtime.session.getFailure() !== undefined) {
    if (!isEventLocked) {
      abortContextSafely(ctx);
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
    latchModelLockFailure({
      runtime,
      ctx,
      code: "model-drift-during-generation",
      message: `Magpie aborted generation because the model drifted from ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id}.`,
    });
    return;
  }
  await ensureLockedModel({ runtime, ctx, currentModel: event.model });
}

/** Clears pending accounting counts after compaction completes or fails. */
export function onSessionCompact(runtime: BoundRuntime): void {
  if (!runtime.session.isCurrent()) {
    return;
  }
  retireUnpreparedPendingHeader(runtime);
  runtime.accounting.clear();
}

/** Retires unused standalone header nonces after tree navigation completes. */
export function onSessionTree(runtime: BoundRuntime): void {
  if (!runtime.session.isCurrent()) {
    return;
  }
  retireUnpreparedPendingHeader(runtime);
}

/** Disposes only this extension instance's session, transport, and timers. */
export async function onSessionShutdown(
  options: Readonly<{
    runtime: BoundRuntime;
    event: SessionShutdownEvent;
    ctx: ExtensionContext;
  }>,
): Promise<void> {
  const { runtime, event, ctx } = options;
  if (runtime.session.isCurrent()) {
    setCurrentContext({ runtime, ctx });
    updateInMemoryForkGrace({ runtime, reason: event.reason, ctx });
  }
  runtime.disposeMode = event.reason === "quit" ? "quit" : "replacement";
  await runtime.session.dispose();
}

/** Emits sanitized stderr error, aborts, and marks one-shot exit code once. */
export function onFirstFailure(
  options: Readonly<{
    runtime: BoundRuntime;
    failure: Readonly<SessionFailure>;
  }>,
): void {
  const { runtime, failure } = options;
  runtime.isAgentRunActive = false;
  clearPreparedTurnState(runtime);
  runtime.lastOrdinaryOutcome = undefined;
  runtime.hasTerminalLengthStop = false;
  runtime.accounting.clear();
  reportFailureOnce({
    owner: runtime.owner,
    reportError: runtime.reportError,
    failure,
  });
  const ctx = runtime.currentCtx;
  if (ctx !== undefined) {
    abortContextSafely(ctx);
    markOneShotExitIfNeeded({ runtime, ctx });
  }
}

/** Cleans up handlers, transport, accounting, context, and dispatcher. */
export function disposeBoundResources(runtime: BoundRuntime): Promise<void> {
  const keepGate = runtime.disposeMode !== "quit";
  runtime.currentCtx = undefined;
  runtime.isAgentRunActive = false;
  clearPreparedTurnState(runtime);
  runtime.lastOrdinaryOutcome = undefined;
  runtime.hasTerminalLengthStop = false;
  runtime.accounting.clear();
  runCleanupSafely(() => {
    runtime.restoreTransport({ keepGate });
  });
  runCleanupSafely(() => {
    runtime.restoreSessionGate({ keepGate });
  });
  runtime.unsubscribes.splice(0).forEach(runCleanupSafely);
  runtime.closeDispatcherPromise ??= closeDispatcherSafely(runtime.dispatcher);
  return runtime.closeDispatcherPromise;
}
