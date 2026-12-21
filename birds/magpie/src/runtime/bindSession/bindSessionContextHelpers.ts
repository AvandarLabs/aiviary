import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Dispatcher } from "undici";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../session/buildStatus.ts";
import type { SessionFailure, SessionOwner } from "../session/session.ts";
import {
  OUTPUT_TRUNCATION_FIX,
  OUTPUT_TRUNCATION_MESSAGE,
  REPLACEMENT_FAILED_FIX,
  REPLACEMENT_FAILED_MESSAGE,
} from "./bindSession.constants.ts";
import type {
  BoundRuntime,
  CreateDetachedBlockerOptions,
  ReportRuntimeError,
} from "./bindSession.types.ts";

const REPORTED_FAILURE_OWNERS = new WeakSet<SessionOwner>();

/** No-op callback for default teardown placeholders. */
export function noop(): void {}

/** Safely calls `ctx.abort()`, ignoring errors on idle or stale contexts. */
export function abortContextSafely(ctx: ExtensionContext | undefined): void {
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
export function notifySafely(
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
export function readContextMode(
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
export function reportFailureOnce(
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

/** Builds the detached admission-gate blocker after replacement loss. */
export function createDetachedGateBlocker(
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
    reportFailureOnce({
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

/** Safely reads `ctx.signal`, returning `undefined` when absent or stale. */
export function readRunSignal(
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
export function isOneShotMode(ctx: ExtensionContext | undefined): boolean {
  const mode = readContextMode(ctx);
  return mode === "json" || mode === "print";
}

/** Triggers the one-shot exit callback for `json` and `print` modes only. */
export function markOneShotExitIfNeeded(
  options: Readonly<{ runtime: Readonly<BoundRuntime>; ctx: ExtensionContext }>,
): void {
  if (isOneShotMode(options.ctx)) {
    options.runtime.onOneShotFailure?.();
  }
}

/** Reports incomplete output on stderr and marks nonzero exit in one-shot. */
export function reportOneShotOutputTruncation(
  options: Readonly<{ runtime: Readonly<BoundRuntime>; ctx: ExtensionContext }>,
): void {
  if (!isOneShotMode(options.ctx)) {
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
export function clearPreparedTurnState(runtime: BoundRuntime): void {
  runtime.correlator.clear();
  runtime.activeRunSignal = undefined;
}

/** Publishes status text to the active context while `runtime` is current. */
export function publishStatusText(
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

/** Retires unused pending header nonces when no primary turn is prepared. */
export function retireUnpreparedPendingHeader(runtime: BoundRuntime): void {
  if (!runtime.correlator.isPrepared()) {
    runtime.correlator.clearPendingHeader();
  }
}

/** Safely reads `ctx.isIdle()`, returning `false` when absent or throwing. */
export function isContextIdle(ctx: ExtensionContext): boolean {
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

/** Returns true when the current or prepared run signal is aborted. */
export function isActiveRunAborted(
  options: Readonly<{
    runtime: Readonly<BoundRuntime>;
    ctx: ExtensionContext;
  }>,
): boolean {
  return (
    options.runtime.activeRunSignal?.aborted === true ||
    readRunSignal(options.ctx)?.aborted === true
  );
}

/** Returns the prepared run signal only for requests scoped to that turn. */
export function getPreparedRunSignal(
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
    options.runtime.activeRunSignal ?? readRunSignal(options.runtime.currentCtx)
  );
}

/** Invokes a cleanup callback, ignoring throws so teardown finishes. */
export function runCleanupSafely(cleanup: () => void): void {
  try {
    cleanup();
  } catch {
    // Ignore secondary cleanup errors during teardown.
  }
}

/** Closes `dispatcher`, catching both synchronous throws and rejections. */
export function closeDispatcherSafely(dispatcher: Dispatcher): Promise<void> {
  try {
    return Promise.resolve(dispatcher.close()).catch(noop);
  } catch {
    return Promise.resolve();
  }
}
