import { Output } from "@avandar/aiviary-core";
import type {
  ExtensionContext,
  MessageEndEvent,
  MessageEndEventResult,
  MessageStartEvent,
  MessageUpdateEvent,
  ToolExecutionUpdateEvent,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import { capture } from "../checkpoint/checkpoint.ts";
import { createWorkspace } from "../safety/paths.ts";
import { authorize } from "../safety/safety.ts";
import { createShell } from "../shell/shell.ts";
import {
  MAX_RUN_TURNS,
  MAX_UNCHANGED_TURNS,
  type BindGuardsOptions,
  type GuardClock,
  type GuardToolContext,
  type Run,
  type StopReason,
} from "./bindGuards.types.ts";
import { buildHandBack } from "./handBack.ts";
import { createRun } from "./run.ts";
import { evaluateToolCall, forwardToolResult } from "./toolCallHelpers.ts";

export type { BindGuardsOptions, GuardClock } from "./bindGuards.types.ts";

type AssistantMessage = Extract<
  MessageEndEvent["message"],
  { role: "assistant" }
>;

type GuardController = {
  readonly options: Readonly<BindGuardsOptions>;
  readonly clock: Readonly<GuardClock>;
  readonly reportError: NonNullable<BindGuardsOptions["reportError"]>;
  readonly toolContext: GuardToolContext;
  readonly unsubscribes: Array<() => void>;
  activeRun: Run | undefined;
  isDisposed: boolean;
  onSessionAbort: (() => void) | undefined;
};

/** Creates the default unreferenced clock supporting fake timers. */
function _createDefaultGuardClock(): GuardClock {
  return {
    setTimeout: (callback, delayMs) => {
      const handle = globalThis.setTimeout(callback, delayMs);
      handle.unref?.();
      return handle;
    },
    clearTimeout: (handle) => {
      globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
  };
}

/** Safely checks whether `ctx.signal` is aborted. */
function _isContextAborted(ctx: ExtensionContext | undefined): boolean {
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
function _hasPendingContextMessages(ctx: ExtensionContext): boolean {
  const candidate = ctx as { hasPendingMessages?: unknown };
  if (typeof candidate.hasPendingMessages !== "function") {
    return false;
  }
  try {
    return (candidate.hasPendingMessages as () => unknown)() === true;
  } catch {
    return false;
  }
}

/** Returns true when `ctx` has an interactive UI for notifications. */
function _canNotifyInteractiveUi(
  ctx: ExtensionContext | undefined,
  mode: ExtensionContext["mode"] | undefined,
): boolean {
  if (ctx === undefined) {
    return false;
  }
  try {
    if (typeof ctx.ui?.notify !== "function" || ctx.hasUI === false) {
      return false;
    }
    return ctx.hasUI === true || mode === "tui" || mode === "rpc";
  } catch {
    return false;
  }
}

/** Notifies interactive UI safely without throwing on stale contexts. */
function _notifyHandBackSafely(
  ctx: ExtensionContext | undefined,
  mode: ExtensionContext["mode"] | undefined,
  text: string,
): void {
  if (!_canNotifyInteractiveUi(ctx, mode)) {
    return;
  }
  try {
    ctx?.ui.notify(text, "warning");
  } catch {
    // Ignore UI notification errors on invalidated contexts.
  }
}

/** Checks whether the session is live, current, and unblocked by M3. */
function _isSessionActiveAndUnblocked(
  controller: Readonly<GuardController>,
): boolean {
  return (
    !controller.isDisposed &&
    controller.options.session.isCurrent() &&
    !controller.options.session.isBlocked() &&
    controller.options.session.getFailure() === undefined
  );
}

/** Selects the first exhausted budget in table priority order, or undefined. */
function _findExhaustedBudget(
  options: Readonly<{ run: Readonly<Run>; checkTurnLimit: boolean }>,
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

/** Builds an empty same-role aborted replacement before tools run. */
function _buildAbortedAssistantReplacement(
  message: Readonly<AssistantMessage>,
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

/** Clears timers, drops run references, and unsubscribes all handlers once. */
function _disposeController(controller: GuardController): void {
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
  if (controller.activeRun !== undefined) {
    controller.activeRun.dispose();
    controller.activeRun = undefined;
  }
  controller.unsubscribes.splice(0).forEach((unsubscribe) => {
    try {
      unsubscribe();
    } catch {
      // Ignore secondary unsubscribe errors during teardown.
    }
  });
}

/** Arms the wall-time deadline callback for one newly created run. */
function _armWallDeadlineForRun(controller: GuardController, run: Run): void {
  run.armTimer({
    clock: controller.clock,
    onExpired: () => {
      if (
        !_isSessionActiveAndUnblocked(controller) ||
        controller.activeRun !== run ||
        run.isSettled() ||
        run.getStopReason() !== undefined
      ) {
        return;
      }
      if (_isContextAborted(run.getContext())) {
        return;
      }
      run.stop("wall-time");
    },
  });
}

/** Starts a new run if none exists, or keeps the active run across retries. */
function _onRunStartHook(
  controller: GuardController,
  ctx: ExtensionContext,
): void {
  if (!_isSessionActiveAndUnblocked(controller)) {
    return;
  }
  if (controller.activeRun !== undefined && !controller.activeRun.isSettled()) {
    controller.activeRun.setContext(ctx);
    if (
      controller.activeRun.getStopReason() === undefined &&
      !_isContextAborted(ctx)
    ) {
      const exhausted = _findExhaustedBudget({
        run: controller.activeRun,
        checkTurnLimit: true,
      });
      if (exhausted !== undefined) {
        controller.activeRun.stop(exhausted);
      }
    }
    return;
  }
  const run = createRun({
    ctx,
    now: controller.options.now,
    pi: controller.options.pi,
    createShellFn: controller.options.createShellFn ?? createShell,
  });
  controller.activeRun = run;
  _armWallDeadlineForRun(controller, run);
}

/** Checks pre-turn budgets in priority order and counts permitted turns. */
function _onTurnStartHook(
  controller: GuardController,
  ctx: ExtensionContext,
): void {
  const run = controller.activeRun;
  if (
    !_isSessionActiveAndUnblocked(controller) ||
    run === undefined ||
    run.isSettled()
  ) {
    return;
  }
  run.setContext(ctx);
  run.repetition.startMessage();
  run.resetAssistantMessageMatch();
  if (run.getStopReason() !== undefined || _isContextAborted(ctx)) {
    return;
  }
  const exhausted = _findExhaustedBudget({ run, checkTurnLimit: true });
  if (exhausted !== undefined) {
    run.stop(exhausted);
    return;
  }
  run.recordTurnStart();
}

/** Resets assistant stream cursor at the start of an assistant reply. */
function _onMessageStartHook(
  controller: GuardController,
  event: Readonly<MessageStartEvent>,
  ctx: ExtensionContext,
): void {
  const run = controller.activeRun;
  if (
    !_isSessionActiveAndUnblocked(controller) ||
    run === undefined ||
    run.isSettled()
  ) {
    return;
  }
  if ((event.message as { role?: unknown })?.role !== "assistant") {
    return;
  }
  run.setContext(ctx);
  run.repetition.startMessage();
  run.resetAssistantMessageMatch();
}

/** Scans streamed assistant text and thinking updates for loops. */
function _onMessageUpdateHook(
  controller: GuardController,
  event: Readonly<MessageUpdateEvent>,
  ctx: ExtensionContext,
): void {
  const run = controller.activeRun;
  if (
    !_isSessionActiveAndUnblocked(controller) ||
    run === undefined ||
    run.isSettled()
  ) {
    return;
  }
  if ((event.message as { role?: unknown })?.role !== "assistant") {
    return;
  }
  run.setContext(ctx);
  if (run.getStopReason() !== undefined || _isContextAborted(ctx)) {
    return;
  }
  if (run.remainingMs() <= 0) {
    run.stop("wall-time");
    return;
  }
  if (run.repetition.matches({ message: event.message, final: false })) {
    run.markAssistantMessageMatched();
    run.stop("assistant-repetition");
  }
}

/** Checks final assistant output and replaces final-only matches in place. */
function _onMessageEndHook(
  controller: GuardController,
  event: Readonly<MessageEndEvent>,
  ctx: ExtensionContext,
): MessageEndEventResult | undefined {
  const run = controller.activeRun;
  if (
    !_isSessionActiveAndUnblocked(controller) ||
    run === undefined ||
    run.isSettled() ||
    event.message.role !== "assistant"
  ) {
    return undefined;
  }
  run.setContext(ctx);
  if (
    event.message.stopReason === "error" ||
    event.message.stopReason === "aborted"
  ) {
    return undefined;
  }
  if (run.wasCurrentAssistantMessageMatched()) {
    return _buildAbortedAssistantReplacement(event.message);
  }
  if (run.getStopReason() !== undefined || _isContextAborted(ctx)) {
    return undefined;
  }
  if (run.repetition.matches({ message: event.message, final: true })) {
    run.markAssistantMessageMatched();
    run.stop("assistant-repetition");
    return _buildAbortedAssistantReplacement(event.message);
  }
  return undefined;
}

/** Observes workspace progress after a tool-bearing turn if still active. */
async function _observeToolBearingTurn(
  controller: Readonly<GuardController>,
  run: Run,
): Promise<boolean> {
  const checkpoint = run.getCheckpoint();
  if (checkpoint === undefined) {
    run.recordToolTurnProgress("pre-capture");
    return true;
  }
  const observation = await run.trackInFlight(checkpoint.observe());
  if (
    controller.isDisposed ||
    !controller.options.session.isCurrent() ||
    controller.activeRun !== run ||
    run.isSettled()
  ) {
    return false;
  }
  run.recordToolTurnProgress(observation);
  return true;
}

type CheckPostTurnBudgetsOptions = {
  controller: Readonly<GuardController>;
  run: Run;
  event: Readonly<TurnEndEvent>;
  ctx: ExtensionContext;
  isToolBearingTurn: boolean;
};

type ReportSettledGuardStopOptions = {
  controller: Readonly<GuardController>;
  run: Readonly<Run>;
  ctx: ExtensionContext;
  mode: ExtensionContext["mode"] | undefined;
};

/** Evaluates post-turn budgets when another turn or continuation is due. */
function _checkPostTurnBudgets(
  options: Readonly<CheckPostTurnBudgetsOptions>,
): void {
  const { controller, run, event, ctx, isToolBearingTurn } = options;
  const messageStopReason = (event.message as { stopReason?: unknown })
    ?.stopReason;
  const isCancelled = _isContextAborted(ctx) || messageStopReason === "aborted";
  if (
    !_isSessionActiveAndUnblocked(controller) ||
    run.getStopReason() !== undefined ||
    isCancelled
  ) {
    return;
  }
  const willContinue =
    isToolBearingTurn ||
    event.continue === true ||
    _hasPendingContextMessages(ctx);
  if (!willContinue) {
    return;
  }
  const exhausted = _findExhaustedBudget({ run, checkTurnLimit: true });
  if (exhausted !== undefined) {
    run.stop(exhausted);
  }
}

/** Observes post-batch workspace changes and checks post-batch budgets. */
async function _onTurnEndHook(
  controller: GuardController,
  event: Readonly<TurnEndEvent>,
  ctx: ExtensionContext,
): Promise<void> {
  const run = controller.activeRun;
  if (
    controller.isDisposed ||
    !controller.options.session.isCurrent() ||
    run === undefined ||
    run.isSettled()
  ) {
    return;
  }
  run.setContext(ctx);
  const isToolBearingTurn =
    Array.isArray(event.toolResults) && event.toolResults.length > 0;
  if (isToolBearingTurn) {
    const remainedCurrent = await _observeToolBearingTurn(controller, run);
    if (!remainedCurrent) {
      return;
    }
  }
  _checkPostTurnBudgets({
    controller,
    run,
    event,
    ctx,
    isToolBearingTurn,
  });
}

/** Forwards live bash execution updates, including after guard aborts. */
function _onToolExecutionUpdateHook(
  controller: GuardController,
  event: Readonly<ToolExecutionUpdateEvent>,
): void {
  const run = controller.activeRun;
  if (
    controller.isDisposed ||
    !controller.options.session.isCurrent() ||
    run === undefined ||
    run.isSettled()
  ) {
    return;
  }
  run.shell.update(event);
}

/** Reports one sanitized hand-back for a stopped run if still current. */
async function _reportSettledGuardStop(
  options: Readonly<ReportSettledGuardStopOptions>,
): Promise<void> {
  const { controller, run, ctx, mode } = options;
  const report = await buildHandBack(run);
  if (
    controller.isDisposed ||
    !controller.options.session.isCurrent() ||
    controller.options.session.getFailure() !== undefined
  ) {
    return;
  }
  controller.reportError({
    command: "magpie",
    message: report.message,
    fix: report.fix,
  });
  _notifyHandBackSafely(ctx, mode, `${report.message} ${report.fix}`);
  if (mode === "print" || mode === "json") {
    controller.options.onOneShotFailure?.();
  }
}

/** Freezes a settled run, awaits delta, and reports once if stopped. */
async function _onAgentSettledHook(
  controller: GuardController,
  ctx: ExtensionContext,
): Promise<void> {
  if (controller.isDisposed || !controller.options.session.isCurrent()) {
    return;
  }
  const run = controller.activeRun;
  if (run === undefined || run.isSettled()) {
    return;
  }
  controller.activeRun = undefined;
  run.setContext(ctx);
  run.clearTimer();
  await run.waitForInFlight();
  const mode = run.getMode();
  const snapshot = run.freeze();
  try {
    if (
      controller.isDisposed ||
      !controller.options.session.isCurrent() ||
      controller.options.session.getFailure() !== undefined ||
      snapshot.stopReason === undefined
    ) {
      return;
    }
    await _reportSettledGuardStop({ controller, run, ctx, mode });
  } finally {
    run.dispose();
  }
}

/** Registers one pi extension hook and tracks its unsubscribe handle. */
function _trackHook(
  controller: GuardController,
  unsubscribe: (() => void) | undefined,
): void {
  if (typeof unsubscribe === "function") {
    controller.unsubscribes.push(unsubscribe);
  }
}

/** Registers run, turn, and settlement lifecycle hooks on `pi`. */
function _registerRunLifecycleHooks(controller: GuardController): void {
  const { pi } = controller.options;
  _trackHook(
    controller,
    pi.on("before_agent_start", (_event, ctx) => {
      _onRunStartHook(controller, ctx);
    }),
  );
  _trackHook(
    controller,
    pi.on("agent_start", (_event, ctx) => {
      _onRunStartHook(controller, ctx);
    }),
  );
  _trackHook(
    controller,
    pi.on("turn_start", (_event, ctx) => {
      _onTurnStartHook(controller, ctx);
    }),
  );
  _trackHook(
    controller,
    pi.on("turn_end", (event, ctx) => {
      return _onTurnEndHook(controller, event, ctx);
    }),
  );
  _trackHook(
    controller,
    pi.on("agent_settled", (_event, ctx) => {
      return _onAgentSettledHook(controller, ctx);
    }),
  );
  _trackHook(
    controller,
    pi.on("session_shutdown", () => {
      _disposeController(controller);
    }),
  );
}

/** Registers assistant message stream scanning hooks on `pi`. */
function _registerMessageHooks(controller: GuardController): void {
  const { pi } = controller.options;
  _trackHook(
    controller,
    pi.on("message_start", (event, ctx) => {
      _onMessageStartHook(controller, event, ctx);
    }),
  );
  _trackHook(
    controller,
    pi.on("message_update", (event, ctx) => {
      _onMessageUpdateHook(controller, event, ctx);
    }),
  );
  _trackHook(
    controller,
    pi.on("message_end", (event, ctx) => {
      return _onMessageEndHook(controller, event, ctx);
    }),
  );
}

/** Registers tool call, execution update, and tool result hooks on `pi`. */
function _registerToolHooks(controller: GuardController): void {
  const { pi } = controller.options;
  _trackHook(
    controller,
    pi.on("tool_call", (event, ctx) => {
      return evaluateToolCall({
        toolContext: controller.toolContext,
        event,
        ctx,
      });
    }),
  );
  _trackHook(
    controller,
    pi.on("tool_execution_update", (event) => {
      _onToolExecutionUpdateHook(controller, event);
    }),
  );
  _trackHook(
    controller,
    pi.on("tool_result", (event) => {
      return forwardToolResult({
        toolContext: controller.toolContext,
        event,
      });
    }),
  );
}

/** Builds the mutable `GuardController` wired to one bound `ChildSession`. */
function _createGuardController(
  options: Readonly<BindGuardsOptions>,
): GuardController {
  const controller: GuardController = {
    options,
    clock: options.clock ?? _createDefaultGuardClock(),
    reportError: options.reportError ?? Output.error,
    unsubscribes: [],
    activeRun: undefined,
    isDisposed: false,
    onSessionAbort: undefined,
    toolContext: {
      session: options.session,
      packageDir: options.packageDir,
      createWorkspaceFn: options.createWorkspaceFn ?? createWorkspace,
      authorizeFn: options.authorizeFn ?? authorize,
      captureFn: options.captureFn ?? capture,
      getActiveRun: () => {
        return controller.activeRun;
      },
      isDisposed: () => {
        return controller.isDisposed;
      },
    },
  };
  return controller;
}

/**
 * Binds Magpie's M4 run guards (safety, checkpoints, repetition detection,
 * edit observations, shell bounds, fixed budgets, and settlement hand-back)
 * once immediately after `bindSession()` for one `ChildSession`.
 */
export function bindGuards(options: Readonly<BindGuardsOptions>): void {
  if (options.session.signal.aborted) {
    return;
  }
  const controller = _createGuardController(options);
  const onSessionAbort = (): void => {
    _disposeController(controller);
  };
  controller.onSessionAbort = onSessionAbort;
  options.session.signal.addEventListener("abort", onSessionAbort, {
    once: true,
  });
  try {
    _registerRunLifecycleHooks(controller);
    _registerMessageHooks(controller);
    _registerToolHooks(controller);
  } catch (error: unknown) {
    _disposeController(controller);
    throw error;
  }
}
