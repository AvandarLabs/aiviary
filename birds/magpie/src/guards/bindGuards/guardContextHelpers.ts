import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { openLedger, readEvidence } from "../evidence/ledger.ts";
import type { runChecks } from "../evidence/runChecks.ts";
import {
  MAX_RUN_TURNS,
  MAX_UNCHANGED_TURNS,
  type BindGuardsOptions,
  type GuardClock,
  type GuardToolContext,
  type LoadedChecksBinding,
  type Run,
  type StopReason,
} from "./bindGuards.types.ts";

/** Mutable controller holding hooks and active run state for one session. */
export type GuardController = {
  readonly options: BindGuardsOptions;
  readonly clock: GuardClock;
  readonly reportError: NonNullable<BindGuardsOptions["reportError"]>;
  readonly reportSuccess: NonNullable<BindGuardsOptions["reportSuccess"]>;
  readonly reportWarning: NonNullable<BindGuardsOptions["reportWarning"]>;
  readonly wallClock: () => Date;
  readonly openLedgerFn: typeof openLedger;
  readonly runChecksFn: typeof runChecks;
  readonly readEvidenceFn: typeof readEvidence;
  readonly resolveRealCwdFn: (cwd: string) => Promise<string>;
  readonly toolContext: GuardToolContext;
  readonly unsubscribes: Array<() => void>;
  checksLoadPromise: Promise<LoadedChecksBinding> | undefined;
  checksBinding: LoadedChecksBinding | undefined;
  activeRun: Run | undefined;
  disposalPromise: Promise<void> | undefined;
  isDisposed: boolean;
  onSessionAbort: (() => void) | undefined;
};

/** Resolves a lexical cwd to its canonical filesystem path. */
export function resolveDefaultRealCwd(rawCwd: string): Promise<string> {
  return realpath(resolve(rawCwd));
}

/** Creates the default unreferenced clock supporting fake timers. */
export function createDefaultGuardClock(): GuardClock {
  const handles = new Map<unknown, ReturnType<typeof setTimeout>>();
  return {
    setTimeout: (callback, delayMs) => {
      const token = {};
      const handle = globalThis.setTimeout(() => {
        handles.delete(token);
        callback();
      }, delayMs);
      handle.unref?.();
      handles.set(token, handle);
      return token;
    },
    clearTimeout: (token) => {
      const handle = handles.get(token);
      if (handle !== undefined) {
        handles.delete(token);
        globalThis.clearTimeout(handle);
      }
    },
  };
}

/** Safely checks whether `ctx.signal` is aborted. */
export function isContextAborted(ctx: ExtensionContext | undefined): boolean {
  if (ctx === undefined) {
    return false;
  }
  try {
    return ctx.signal?.aborted === true;
  } catch {
    return false;
  }
}

/** Safely checks whether `ctx` reports queued pending messages. */
export function hasPendingContextMessages(ctx: ExtensionContext): boolean {
  if (!("hasPendingMessages" in ctx)) {
    return false;
  }
  const checker = ctx.hasPendingMessages;
  if (typeof checker !== "function") {
    return false;
  }
  try {
    return checker.call(ctx) === true;
  } catch {
    return false;
  }
}

/** Returns true when `ctx` has an interactive UI for notifications. */
function _canNotifyInteractiveUi(
  options: Readonly<{
    ctx: ExtensionContext | undefined;
    mode: ExtensionContext["mode"] | undefined;
  }>,
): boolean {
  const { ctx, mode } = options;
  if (ctx === undefined) {
    return false;
  }
  try {
    return (
      typeof ctx.ui?.notify === "function" &&
      ctx.hasUI !== false &&
      (ctx.hasUI === true || mode === "tui" || mode === "rpc")
    );
  } catch {
    return false;
  }
}

/** Notifies interactive UI safely without throwing on stale contexts. */
export function notifyUiSafely(
  options: Readonly<{
    ctx: ExtensionContext | undefined;
    mode: ExtensionContext["mode"] | undefined;
    text: string;
    level: "info" | "warning" | "error";
  }>,
): void {
  if (!_canNotifyInteractiveUi({ ctx: options.ctx, mode: options.mode })) {
    return;
  }
  try {
    options.ctx?.ui.notify(options.text, options.level);
  } catch {
    // Ignore UI notification errors on invalidated contexts.
  }
}

/** Notifies interactive UI safely with a warning hand-back message. */
export function notifyHandBackSafely(
  options: Readonly<{
    ctx: ExtensionContext | undefined;
    mode: ExtensionContext["mode"] | undefined;
    text: string;
  }>,
): void {
  notifyUiSafely({ ...options, level: "warning" });
}

/** Checks whether the session is live, current, and unblocked by runtime. */
export function isSessionActiveAndUnblocked(
  controller: Readonly<GuardController>,
): boolean {
  return (
    !controller.isDisposed &&
    controller.options.session.isCurrent() &&
    !controller.options.session.isBlocked() &&
    controller.options.session.getFailure() === undefined
  );
}

/** Selects the first exhausted budget in priority order, or undefined. */
export function findExhaustedBudget(
  options: Readonly<{ run: Run; checkTurnLimit: boolean }>,
): StopReason | undefined {
  if (options.run.remainingMs() <= 0) {
    return "wall-time";
  }
  if (options.checkTurnLimit && options.run.getTurns() >= MAX_RUN_TURNS) {
    return "turn-limit";
  }
  if (options.run.getUnchangedTurns() >= MAX_UNCHANGED_TURNS) {
    return "unchanged-turns";
  }
  return undefined;
}

/** Closes any open ledger, drains in-flight work, and re-closes safely. */
async function _drainAndCloseRun(run: Run): Promise<void> {
  await run.closeLedgerOnce();
  await run.waitForInFlight();
  await run.closeLedgerOnce();
}

/** Clears timers, drops run references, and unsubscribes all handlers once. */
export function disposeController(controller: GuardController): void {
  if (controller.isDisposed) {
    return;
  }
  controller.isDisposed = true;
  if (controller.onSessionAbort !== undefined) {
    controller.options.session.signal.removeEventListener(
      "abort",
      controller.onSessionAbort,
    );
    controller.onSessionAbort = undefined;
  }
  const activeRun = controller.activeRun;
  controller.activeRun = undefined;
  controller.unsubscribes.splice(0).forEach((unsubscribe) => {
    try {
      unsubscribe();
    } catch {
      // Ignore secondary unsubscribe errors during teardown.
    }
  });
  if (activeRun !== undefined) {
    activeRun.dispose();
    controller.disposalPromise = _drainAndCloseRun(activeRun).catch(() => {
      return undefined;
    });
    return;
  }
  controller.disposalPromise = Promise.resolve();
}

/** Disposes `controller` and awaits full drain and ledger closure. */
export async function disposeControllerAsync(
  controller: GuardController,
): Promise<void> {
  disposeController(controller);
  await (controller.disposalPromise ?? Promise.resolve());
}
