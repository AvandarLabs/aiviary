import { Output } from "@avandar/aiviary-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPinnedPlanningReadTool } from "../../planning/pinnedReadTool.ts";
import {
  MAGPIE_PLAN_STATUS_KEY,
  createPlanningGuardRuntime,
  formatPlanningStatusText,
  validatePlanningWorkspaceBoundary,
} from "../../planning/readPolicy.ts";
import { capture } from "../checkpoint/capture.ts";
import { invalidateCompletionForTurnStart } from "../evidence/completion/completionHelpers.ts";
import { openLedger } from "../evidence/ledger/ledgerHelpers.ts";
import { runChecks } from "../evidence/runChecks/runChecks.ts";
import { authorize } from "../safety/authorize.ts";
import { createWorkspace } from "../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { createShell } from "../shell/createShell.ts";
import type {
  BindGuardsOptions,
  PlanningGuardRuntime,
  Run,
} from "./bindGuards.types.ts";
import { createRun } from "./createRun/createRun.ts";
import {
  abortContextSafely,
  readContextCwd,
  readContextMode,
} from "./createRun/runTimerHelpers.ts";
import {
  onBeforeSettleChecks,
  onSessionStartChecks,
  startChecks,
} from "./evidenceHooksHelpers/evidenceHooksHelpers.ts";
import {
  createDefaultGuardClock,
  disposeController,
  disposeControllerAsync,
  findExhaustedBudget,
  getCanonicalPathFromCwd,
  isContextAborted,
  isSessionActiveAndUnblocked,
  rememberControllerSessionManager,
  type GuardController,
} from "./guardContextHelpers.ts";
import {
  onMessageEndHook,
  onMessageStartHook,
  onMessageUpdateHook,
} from "./messageHookHelpers.ts";
import { observeAgentSessionAbort } from "./sessionAbortObserverHelpers.ts";
import {
  onAgentSettledHook,
  onToolExecutionUpdateHook,
  onTurnEndHook,
} from "./settlementHelpers.ts";
import {
  evaluateToolCall,
  forwardToolResult,
} from "./toolCallHelpers/toolCallHelpers.ts";

/** Arms the wall-time deadline callback for one newly created run. */
function _armWallDeadlineForRun(
  options: Readonly<{ controller: GuardController; run: Run }>,
): void {
  const { controller, run } = options;
  run.armTimer({
    clock: controller.clock,
    onExpired: () => {
      if (
        !isSessionActiveAndUnblocked(controller) ||
        controller.activeRun !== run ||
        run.isSettled() ||
        run.getStopReason() !== undefined
      ) {
        return;
      }
      if (
        isContextAborted(run.getContext()) ||
        run.getEvidenceSignal().aborted
      ) {
        return;
      }
      run.stop("wall-time");
    },
  });
}

/** Aborts and invalidates one unfinished run, skipping frozen runs. */
function _abortUnfinishedRun(run: Run | undefined): void {
  if (run === undefined || run.isSettled()) {
    return;
  }
  run.abortEvidence();
  run.evidence.ledger?.invalidatePublication();
}

/** Updates an already-active non-settling run across retries/continuations. */
function _continueActiveRun(
  options: Readonly<{
    controller: GuardController;
    activeRun: Run;
    ctx: ExtensionContext;
  }>,
): void {
  const { controller, activeRun, ctx } = options;
  activeRun.setContext(ctx);
  if (
    controller.toolContext.planning !== undefined &&
    !controller.toolContext.planning.isReady()
  ) {
    abortContextSafely(ctx);
    return;
  }
  if (activeRun.getStopReason() === undefined && !isContextAborted(ctx)) {
    const exhausted = findExhaustedBudget({
      run: activeRun,
      checkTurnLimit: true,
    });
    if (exhausted !== undefined) {
      activeRun.stop(exhausted);
    }
  }
}

/** Starts a new run if none exists, or keeps the active run across retries. */
function _onRunStartHook(
  options: Readonly<{ controller: GuardController; ctx: ExtensionContext }>,
): void {
  const { controller, ctx } = options;
  if (!isSessionActiveAndUnblocked(controller)) {
    return;
  }
  rememberControllerSessionManager({ controller, ctx });
  const existing = controller.activeRun;
  if (
    existing !== undefined &&
    !existing.isSettled() &&
    !existing.isSettling()
  ) {
    _continueActiveRun({ controller, activeRun: existing, ctx });
    return;
  }
  if (existing?.isSettling()) {
    _abortUnfinishedRun(existing);
  }
  controller.settlingRuns.forEach((settlingRun) => {
    _abortUnfinishedRun(settlingRun);
  });
  const run = createRun({
    ctx,
    now: controller.options.now,
    wallClock: controller.wallClock,
    pi: controller.options.pi,
    createShellFn: controller.options.createShellFn ?? createShell,
  });
  controller.activeRun = run;
  const planning = controller.toolContext.planning;
  if (planning !== undefined) {
    if (planning.isReady()) {
      planning.registerRunPrompt(run);
    } else {
      abortContextSafely(ctx);
    }
  }
  _armWallDeadlineForRun({ controller, run });
}

/** Checks pre-turn budgets in priority order and counts permitted turns. */
function _onTurnStartHook(
  options: Readonly<{ controller: GuardController; ctx: ExtensionContext }>,
): void {
  const { controller, ctx } = options;
  const run = controller.activeRun;
  if (
    !isSessionActiveAndUnblocked(controller) ||
    run === undefined ||
    run.isSettled() ||
    run.isSettling()
  ) {
    return;
  }
  rememberControllerSessionManager({ controller, ctx });
  run.setContext(ctx);
  run.repetition.startMessage();
  run.resetAssistantMessageMatch();
  invalidateCompletionForTurnStart(run.evidence.completion);
  if (run.getStopReason() !== undefined || isContextAborted(ctx)) {
    return;
  }
  const exhausted = findExhaustedBudget({ run, checkTurnLimit: true });
  if (exhausted !== undefined) {
    run.stop(exhausted);
    return;
  }
  run.recordTurnStart();
}

/** Registers one pi extension hook and tracks its unsubscribe handle. */
function _trackHook(
  options: Readonly<{
    controller: GuardController;
    unsubscribe: (() => void) | undefined;
  }>,
): void {
  if (typeof options.unsubscribe === "function") {
    options.controller.unsubscribes.push(options.unsubscribe);
  }
}

/** Marks active and settling unfinished runs aborted on session abort. */
function _onObservedSessionAbort(controller: GuardController): void {
  if (controller.isDisposed || !controller.options.session.isCurrent()) {
    return;
  }
  _abortUnfinishedRun(controller.activeRun);
  controller.settlingRuns.forEach((settlingRun) => {
    _abortUnfinishedRun(settlingRun);
  });
}

/** Registers optional evidence lifecycle hooks when `readChecks` exists. */
function _registerEvidenceLifecycleHooks(controller: GuardController): void {
  const { pi, readChecks } = controller.options;
  if (readChecks === undefined) {
    return;
  }
  const observeAbort =
    controller.options.observeSessionAbort ?? observeAgentSessionAbort;
  _trackHook({
    controller,
    unsubscribe: observeAbort({
      getSessionManager: () => {
        return controller.sessionManager;
      },
      onAbort: () => {
        _onObservedSessionAbort(controller);
      },
    }),
  });
  _trackHook({
    controller,
    unsubscribe: pi.on("session_start", (_event, ctx) => {
      return onSessionStartChecks({ controller, ctx });
    }),
  });
  _trackHook({
    controller,
    unsubscribe: pi.on("agent_before_settle", (event, ctx) => {
      return onBeforeSettleChecks({ controller, event, ctx });
    }),
  });
}

/** Fails planning policy closed and latches failure on the active session. */
function _failPlanningPolicy(
  options: Readonly<{
    controller: GuardController;
    planning: PlanningGuardRuntime;
    reason: string;
  }>,
): void {
  options.planning.markFailed(options.reason);
  if (
    options.controller.options.session.isCurrent() &&
    options.controller.options.session.getFailure() === undefined
  ) {
    options.controller.options.session.fail({
      available: false,
      code: "planning-policy-failed",
      message: options.reason,
      fix: "Start a new planning invocation with `magpie --magpie-plan`.",
    });
  }
}

/** Verifies `planning.launchCwd` canonical path matches `workspaceCwd`. */
async function _verifyPinnedPlanningLaunchCwd(
  options: Readonly<{
    controller: GuardController;
    launchCwd: string | undefined;
    workspaceCwd: string;
  }>,
): Promise<string | undefined> {
  const { controller, launchCwd, workspaceCwd } = options;
  if (launchCwd === undefined) {
    return undefined;
  }
  if (launchCwd.trim() === "" || launchCwd.includes("\0")) {
    return "Pinned planning launch cwd is invalid.";
  }
  const canonicalLaunchCwd = await controller.resolveRealCwdFn(launchCwd);
  return canonicalLaunchCwd === workspaceCwd
    ? undefined
    : "Planning session cwd does not match pinned launch cwd.";
}

/** Validates planning mode, flags, and raw cwd/packageDir inputs upfront. */
function _readPlanningStartupInputs(
  options: Readonly<{
    controller: GuardController;
    planning: PlanningGuardRuntime;
    ctx: ExtensionContext;
  }>,
):
  | { ok: true; rawCwd: string; packageDir: string }
  | { ok: false; reason: string } {
  const { controller, planning, ctx } = options;
  if (readContextMode(ctx) !== "rpc") {
    return { ok: false, reason: "Planning mode requires RPC execution." };
  }
  const flagCheck = planning.verifyLaunchFlags?.();
  if (flagCheck !== undefined && !flagCheck.ok) {
    return flagCheck;
  }
  const rawCwd = readContextCwd(ctx);
  const packageDir = controller.options.packageDir;
  if (
    rawCwd.trim() === "" ||
    rawCwd.includes("\0") ||
    packageDir === undefined ||
    packageDir.trim() === "" ||
    packageDir.includes("\0")
  ) {
    return {
      ok: false,
      reason: "Planning workspace cwd or isolated launch layout is missing.",
    };
  }
  return { ok: true, rawCwd, packageDir };
}

/** Validates planning mode, flags, cwd, and workspace before emitting ready. */
async function _resolvePlanningStartupWorkspace(
  options: Readonly<{
    controller: GuardController;
    planning: PlanningGuardRuntime;
    ctx: ExtensionContext;
  }>,
): Promise<
  | { ok: true; workspace: Awaited<ReturnType<typeof createWorkspace>> }
  | { ok: false; reason: string }
> {
  const inputs = _readPlanningStartupInputs(options);
  if (!inputs.ok) {
    return inputs;
  }
  try {
    const workspace = await options.controller.toolContext.createWorkspaceFn({
      cwd: inputs.rawCwd,
      packageDir: inputs.packageDir,
    });
    const launchCwdError = await _verifyPinnedPlanningLaunchCwd({
      controller: options.controller,
      launchCwd: options.planning.launchCwd,
      workspaceCwd: workspace.cwd,
    });
    const boundaryError =
      launchCwdError ?? validatePlanningWorkspaceBoundary(workspace);
    return boundaryError !== undefined
      ? { ok: false, reason: boundaryError }
      : { ok: true, workspace };
  } catch {
    return {
      ok: false,
      reason: "Failed to verify planning workspace boundaries.",
    };
  }
}

type EmitPlanningReadyStatusOptions = {
  controller: GuardController;
  planning: PlanningGuardRuntime;
  workspace: Awaited<ReturnType<typeof createWorkspace>>;
  ctx: ExtensionContext;
};

/** Activates planning policy and emits the single `ready` RPC status. */
function _emitPlanningReadyStatus(
  options: Readonly<EmitPlanningReadyStatusOptions>,
): void {
  const { controller, planning, workspace, ctx } = options;
  const stillHealthy =
    isSessionActiveAndUnblocked(controller) &&
    controller.options.session.isReady() &&
    !isContextAborted(ctx) &&
    readContextMode(ctx) === "rpc" &&
    planning.getFailureReason() === undefined;
  if (!stillHealthy) {
    return;
  }
  if (typeof ctx.ui?.setStatus !== "function") {
    _failPlanningPolicy({
      controller,
      planning,
      reason: "Planning RPC status channel is unavailable.",
    });
    return;
  }
  planning.activateReady(workspace);
  try {
    const statusText = formatPlanningStatusText({
      version: 1,
      phase: "ready",
      runId: planning.runId,
      correlation: planning.correlation,
      cwd: workspace.cwd,
      promptOrdinal: 0,
    });
    ctx.ui.setStatus(MAGPIE_PLAN_STATUS_KEY, statusText);
  } catch {
    _failPlanningPolicy({
      controller,
      planning,
      reason: "Failed to emit planning RPC readiness status.",
    });
  }
}

/** Reads `event.reason` safely from a `session_start` payload. */
function _readSessionStartReason(event: unknown): unknown {
  return typeof event === "object" && event !== null && "reason" in event
    ? event.reason
    : undefined;
}

/** Verifies initial `session_start` eligibility before workspace lookup. */
function _checkPlanningStartPreconditions(
  options: Readonly<{
    controller: GuardController;
    planning: PlanningGuardRuntime;
    event: unknown;
  }>,
): boolean {
  const { controller, planning, event } = options;
  if (controller.isDisposed || !controller.options.session.isCurrent()) {
    return false;
  }
  const reason = _readSessionStartReason(event);
  const isReplacement =
    !planning.markSessionStartAttempted() ||
    (reason !== undefined && reason !== "startup");
  if (isReplacement) {
    _failPlanningPolicy({
      controller,
      planning,
      reason: "Magpie refused session replacement in planning mode.",
    });
    return false;
  }
  if (
    !isSessionActiveAndUnblocked(controller) ||
    !controller.options.session.isReady()
  ) {
    planning.markFailed("Runtime is not ready for planning mode.");
    return false;
  }
  return true;
}

type PlanningSessionStartOptions = {
  controller: GuardController;
  planning: PlanningGuardRuntime;
  event: unknown;
  ctx: ExtensionContext;
};

/** Emits `magpie-plan` ready status once after M3 and workspace checks pass. */
async function _onPlanningSessionStart(
  options: Readonly<PlanningSessionStartOptions>,
): Promise<void> {
  const { controller, planning, event, ctx } = options;
  rememberControllerSessionManager({ controller, ctx });
  if (!_checkPlanningStartPreconditions({ controller, planning, event })) {
    return;
  }
  const resolved = await _resolvePlanningStartupWorkspace({
    controller,
    planning,
    ctx,
  });
  if (controller.isDisposed || !controller.options.session.isCurrent()) {
    return;
  }
  if (!resolved.ok) {
    _failPlanningPolicy({ controller, planning, reason: resolved.reason });
    return;
  }
  _emitPlanningReadyStatus({
    controller,
    planning,
    workspace: resolved.workspace,
    ctx,
  });
}

/** Refuses direct `user_bash` in planning mode and latches failure. */
function _onPlanningUserBash(
  options: Readonly<{
    controller: GuardController;
    planning: PlanningGuardRuntime;
  }>,
): {
  result: {
    output: string;
    exitCode: number;
    cancelled: boolean;
    truncated: boolean;
  };
} {
  const reason = "Magpie refused direct bash execution in planning mode.";
  _failPlanningPolicy({
    controller: options.controller,
    planning: options.planning,
    reason,
  });
  return {
    result: {
      output: reason,
      exitCode: 1,
      cancelled: true,
      truncated: false,
    },
  };
}

/** Registers planning-only lifecycle, abort-observer, and readiness hooks. */
function _registerPlanningLifecycleHooks(controller: GuardController): void {
  const planning = controller.toolContext.planning;
  if (planning === undefined) {
    return;
  }
  const { pi } = controller.options;
  const observeAbort =
    controller.options.observeSessionAbort ?? observeAgentSessionAbort;
  const subscriptions: Array<(() => void) | undefined> = [
    observeAbort({
      getSessionManager: () => {
        return controller.sessionManager;
      },
      onAbort: () => {
        _onObservedSessionAbort(controller);
      },
    }),
    pi.on("session_before_switch", () => {
      _failPlanningPolicy({
        controller,
        planning,
        reason: "Magpie refused session switching in planning mode.",
      });
      return { cancel: true };
    }),
    pi.on("user_bash", () => {
      return _onPlanningUserBash({ controller, planning });
    }),
    pi.on("session_start", (event, ctx) => {
      return _onPlanningSessionStart({ controller, planning, event, ctx });
    }),
    pi.on("input", (_event, ctx) => {
      const canPrompt =
        !controller.isDisposed &&
        isSessionActiveAndUnblocked(controller) &&
        planning.isReady() &&
        readContextMode(ctx) === "rpc";
      return canPrompt ? undefined : { action: "handled" };
    }),
  ];
  subscriptions.forEach((unsubscribe) => {
    _trackHook({ controller, unsubscribe });
  });
}

/** Registers run, turn, and settlement lifecycle hooks on `pi`. */
function _registerRunLifecycleHooks(controller: GuardController): void {
  const { pi, readChecks } = controller.options;
  _registerEvidenceLifecycleHooks(controller);
  _registerPlanningLifecycleHooks(controller);
  const subscriptions: Array<(() => void) | undefined> = [
    pi.on("before_agent_start", (_event, ctx) => {
      _onRunStartHook({ controller, ctx });
    }),
    pi.on("agent_start", (_event, ctx) => {
      _onRunStartHook({ controller, ctx });
      return readChecks !== undefined ? startChecks(controller) : undefined;
    }),
    pi.on("turn_start", (_event, ctx) => {
      _onTurnStartHook({ controller, ctx });
    }),
    pi.on("turn_end", (event, ctx) => {
      return onTurnEndHook({ controller, event, ctx });
    }),
    pi.on("agent_settled", (event, ctx) => {
      return onAgentSettledHook({ controller, event, ctx });
    }),
    pi.on("session_shutdown", () => {
      return disposeControllerAsync(controller);
    }),
  ];
  subscriptions.forEach((unsubscribe) => {
    _trackHook({ controller, unsubscribe });
  });
}

/** Registers assistant message stream scanning hooks on `pi`. */
function _registerMessageHooks(controller: GuardController): void {
  const { pi } = controller.options;
  const subscriptions: Array<(() => void) | undefined> = [
    pi.on("message_start", (event, ctx) => {
      if (!controller.activeRun?.isSettling()) {
        onMessageStartHook({ controller, event, ctx });
      }
    }),
    pi.on("message_update", (event, ctx) => {
      if (!controller.activeRun?.isSettling()) {
        onMessageUpdateHook({ controller, event, ctx });
      }
    }),
    pi.on("message_end", (event, ctx) => {
      return controller.activeRun?.isSettling()
        ? undefined
        : onMessageEndHook({ controller, event, ctx });
    }),
  ];
  subscriptions.forEach((unsubscribe) => {
    _trackHook({ controller, unsubscribe });
  });
}

/** Registers tool call, execution update, and tool result hooks on `pi`. */
function _registerToolHooks(controller: GuardController): void {
  const { pi } = controller.options;
  const subscriptions: Array<(() => void) | undefined> = [
    pi.on("tool_call", (event, ctx) => {
      if (controller.activeRun?.isSettling()) {
        return {
          block: true,
          reason: "Magpie blocked tool execution while the run is settling.",
        };
      }
      return evaluateToolCall({
        toolContext: controller.toolContext,
        event,
        ctx,
      });
    }),
    pi.on("tool_execution_update", (event) => {
      onToolExecutionUpdateHook({ controller, event });
    }),
    pi.on("tool_result", (event) => {
      return forwardToolResult({
        toolContext: controller.toolContext,
        event,
      });
    }),
  ];
  subscriptions.forEach((unsubscribe) => {
    _trackHook({ controller, unsubscribe });
  });
}

/** Builds the `GuardToolContext` passed to tool-call and tool-result hooks. */
function _createGuardToolContext(
  options: Readonly<{
    bindOptions: BindGuardsOptions;
    resolveRealCwdFn: (cwd: string) => Promise<string>;
    getController: () => GuardController;
  }>,
): GuardController["toolContext"] {
  const { bindOptions, resolveRealCwdFn, getController } = options;
  return {
    session: bindOptions.session,
    packageDir: bindOptions.packageDir,
    createWorkspaceFn: bindOptions.createWorkspaceFn ?? createWorkspace,
    authorizeFn: bindOptions.authorizeFn ?? authorize,
    captureFn: bindOptions.captureFn ?? capture,
    getActiveRun: () => {
      return getController().activeRun;
    },
    isDisposed: () => {
      return getController().isDisposed;
    },
    planning:
      bindOptions.planning !== undefined
        ? createPlanningGuardRuntime({
            binding: bindOptions.planning,
            resolveRealCwdFn,
          })
        : undefined,
  };
}

/** Builds the mutable `GuardController` wired to one bound `ChildSession`. */
function _createGuardController(
  options: Readonly<BindGuardsOptions>,
): GuardController {
  const resolveRealCwdFn = options.resolveRealCwdFn ?? getCanonicalPathFromCwd;
  const controller: GuardController = {
    options,
    clock: options.clock ?? createDefaultGuardClock(),
    reportError: options.reportError ?? Output.error,
    reportSuccess: options.reportSuccess ?? Output.success,
    reportWarning: options.reportWarning ?? Output.warning,
    wallClock:
      options.wallClock ??
      (() => {
        return new Date();
      }),
    openLedgerFn: options.openLedgerFn ?? openLedger,
    runChecksFn: options.runChecksFn ?? runChecks,
    resolveRealCwdFn,
    unsubscribes: [],
    settlingRuns: new Set(),
    checksLoadPromise: undefined,
    checksBinding: undefined,
    activeRun: undefined,
    sessionManager: undefined,
    disposalPromise: undefined,
    isDisposed: false,
    onSessionAbort: undefined,
    toolContext: _createGuardToolContext({
      bindOptions: options,
      resolveRealCwdFn,
      getController: () => {
        return controller;
      },
    }),
  };
  return controller;
}

/** Registers the handle-pinned stock `read` override in planning mode. */
function _registerPlanningReadTool(controller: GuardController): void {
  const planning = controller.toolContext.planning;
  if (planning === undefined) {
    return;
  }
  const { pi } = controller.options;
  if (typeof pi.registerTool !== "function") {
    throw new Error(
      "Planning mode requires pi.registerTool to bind pinned read operations.",
    );
  }
  pi.registerTool(
    createPinnedPlanningReadTool({
      toolContext: controller.toolContext,
      fallbackCwd: planning.launchCwd,
    }),
  );
}

/**
 * Binds Magpie's run guards (safety, checkpoints, repetition detection, edit
 * observations, shell bounds, fixed budgets, and settlement hand-back) once
 * immediately after `bindSession()` for one `ChildSession`.
 *
 * Called by `magpieModelLock` during extension startup.
 */
export function bindGuards(options: Readonly<BindGuardsOptions>): void {
  if (options.planning !== undefined && options.readChecks !== undefined) {
    throw new Error(
      "Magpie cannot bind planning mode together with evidence readChecks.",
    );
  }
  if (options.session.signal.aborted) {
    return;
  }
  const controller = _createGuardController(options);
  const onSessionAbort = (): void => {
    disposeController(controller);
  };
  controller.onSessionAbort = onSessionAbort;
  options.session.signal.addEventListener("abort", onSessionAbort, {
    once: true,
  });
  try {
    _registerRunLifecycleHooks(controller);
    _registerMessageHooks(controller);
    _registerToolHooks(controller);
    _registerPlanningReadTool(controller);
  } catch (error: unknown) {
    disposeController(controller);
    throw error;
  }
}
