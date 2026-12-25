import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { openLedger } from "../evidence/ledger/ledgerHelpers.ts";
import type { runChecks } from "../evidence/runChecks/runChecks.ts";
import { escapeForDisplay } from "../safety/safetyConfirmHelpers.ts";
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
import { readContextSessionManager } from "./sessionAbortObserverHelpers.ts";

/** Options for safely emitting one interactive UI notification. */
export type NotifyUiOptions = {
  ctx: ExtensionContext | undefined;
  mode: ExtensionContext["mode"] | undefined;
  text: string;
  level: "info" | "warning" | "error";
};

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
  readonly resolveRealCwdFn: (cwd: string) => Promise<string>;
  readonly toolContext: GuardToolContext;
  readonly unsubscribes: Array<() => void>;
  readonly settlingRuns: Set<Run>;
  checksLoadPromise: Promise<LoadedChecksBinding> | undefined;
  checksBinding: LoadedChecksBinding | undefined;
  activeRun: Run | undefined;
  sessionManager: unknown;
  disposalPromise: Promise<void> | undefined;
  isDisposed: boolean;
  onSessionAbort: (() => void) | undefined;
};

/** Returns true for control, line-sep, zero-width, or bidi code points. */
function _isUnsafeControlCodePoint(codePoint: number): boolean {
  const isControl =
    codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f);
  const isLineSep = codePoint === 0x2028 || codePoint === 0x2029;
  const isZeroWidth =
    codePoint === 0x200b ||
    codePoint === 0x200c ||
    codePoint === 0x200d ||
    codePoint === 0xfeff;
  const isBidi =
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069) ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    codePoint === 0x061c;
  return isControl || isLineSep || isZeroWidth || isBidi;
}

/** Strips raw control, line-separator, zero-width, and bidi characters. */
export function stripUnsafeControlCharacters(text: string): string {
  return [...text]
    .filter((character) => {
      return !_isUnsafeControlCodePoint(character.codePointAt(0) ?? 0);
    })
    .join("");
}

/** Escapes paths and untrusted text and strips unsafe control characters. */
export function sanitizeDisplayText(rawText: string): string {
  return stripUnsafeControlCharacters(escapeForDisplay(rawText));
}

/** Returns the canonical filesystem path for a lexical working directory. */
export function getCanonicalPathFromCwd(rawCwd: string): Promise<string> {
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

/** Safely remembers the live `ctx.sessionManager` bound to `controller`. */
export function rememberControllerSessionManager(
  options: Readonly<{
    controller: GuardController;
    ctx: ExtensionContext | undefined;
  }>,
): void {
  const sessionManager = readContextSessionManager(options.ctx);
  if (sessionManager !== undefined) {
    options.controller.sessionManager = sessionManager;
  }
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
export function notifyUiSafely(options: Readonly<NotifyUiOptions>): void {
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

/** Checks whether runs of this binding must pass checks before they finish. */
export function isEvidenceBound(
  controller: Readonly<GuardController>,
): boolean {
  const { readChecks, build } = controller.options;
  return readChecks !== undefined || build !== undefined;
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
  const runsToDispose = new Set<Run>(controller.settlingRuns);
  if (controller.activeRun !== undefined) {
    runsToDispose.add(controller.activeRun);
    controller.activeRun = undefined;
  }
  controller.sessionManager = undefined;
  controller.settlingRuns.clear();
  controller.unsubscribes.splice(0).forEach((unsubscribe) => {
    try {
      unsubscribe();
    } catch {
      // Ignore secondary unsubscribe errors during teardown.
    }
  });
  runsToDispose.forEach((run) => {
    if (!run.isSettled()) {
      run.evidence.ledger?.invalidatePublication();
    }
    run.dispose();
  });
  controller.disposalPromise = Promise.all(
    Array.from(runsToDispose, (run) => {
      return _drainAndCloseRun(run);
    }),
  )
    .then(() => {
      return undefined;
    })
    .catch(() => {
      return undefined;
    });
}

/** Disposes `controller` and awaits full drain and ledger closure. */
export async function disposeControllerAsync(
  controller: GuardController,
): Promise<void> {
  disposeController(controller);
  await (controller.disposalPromise ?? Promise.resolve());
}
