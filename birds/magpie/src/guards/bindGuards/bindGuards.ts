import { Output } from "@avandar/aiviary-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { capture } from "../checkpoint/capture.ts";
import { invalidateCompletionForTurnStart } from "../evidence/completion.ts";
import { openLedger } from "../evidence/ledger.ts";
import { runChecks } from "../evidence/runChecks.ts";
import { authorize } from "../safety/authorize.ts";
import { createWorkspace } from "../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { createShell } from "../shell/createShell.ts";
import type { BindGuardsOptions, Run } from "./bindGuards.types.ts";
import { createRun } from "./createRun/createRun.ts";
import {
  onBeforeSettleChecks,
  onSessionStartChecks,
  startChecks,
} from "./evidenceHooks.ts";
import {
  createDefaultGuardClock,
  disposeController,
  disposeControllerAsync,
  findExhaustedBudget,
  isContextAborted,
  isSessionActiveAndUnblocked,
  rememberControllerSessionManager,
  resolveDefaultRealCwd,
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

/** Starts a new run if none exists, or keeps the active run across retries. */
function _onRunStartHook(
  options: Readonly<{ controller: GuardController; ctx: ExtensionContext }>,
): void {
  const { controller, ctx } = options;
  if (!isSessionActiveAndUnblocked(controller)) {
    return;
  }
  rememberControllerSessionManager({ controller, ctx });
  if (
    controller.activeRun !== undefined &&
    !controller.activeRun.isSettled() &&
    !controller.activeRun.isSettling()
  ) {
    controller.activeRun.setContext(ctx);
    if (
      controller.activeRun.getStopReason() === undefined &&
      !isContextAborted(ctx)
    ) {
      const exhausted = findExhaustedBudget({
        run: controller.activeRun,
        checkTurnLimit: true,
      });
      if (exhausted !== undefined) {
        controller.activeRun.stop(exhausted);
      }
    }
    return;
  }
  if (controller.activeRun?.isSettling()) {
    controller.activeRun.evidence.ledger?.invalidatePublication();
    controller.activeRun.abortEvidence();
  }
  controller.settlingRuns.forEach((settlingRun) => {
    settlingRun.evidence.ledger?.invalidatePublication();
    settlingRun.abortEvidence();
  });
  const run = createRun({
    ctx,
    now: controller.options.now,
    wallClock: controller.wallClock,
    pi: controller.options.pi,
    createShellFn: controller.options.createShellFn ?? createShell,
  });
  controller.activeRun = run;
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

/** Marks active and settling runs aborted when pi's session aborts. */
function _onObservedSessionAbort(controller: GuardController): void {
  if (controller.isDisposed || !controller.options.session.isCurrent()) {
    return;
  }
  if (controller.activeRun !== undefined) {
    controller.activeRun.abortEvidence();
    controller.activeRun.evidence.ledger?.invalidatePublication();
  }
  controller.settlingRuns.forEach((settlingRun) => {
    settlingRun.abortEvidence();
    settlingRun.evidence.ledger?.invalidatePublication();
  });
}

/** Registers optional M5 evidence lifecycle hooks when `readChecks` exists. */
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

/** Registers run, turn, and settlement lifecycle hooks on `pi`. */
function _registerRunLifecycleHooks(controller: GuardController): void {
  const { pi, readChecks } = controller.options;
  _registerEvidenceLifecycleHooks(controller);
  _trackHook({
    controller,
    unsubscribe: pi.on("before_agent_start", (_event, ctx) => {
      _onRunStartHook({ controller, ctx });
    }),
  });
  _trackHook({
    controller,
    unsubscribe: pi.on("agent_start", (_event, ctx) => {
      _onRunStartHook({ controller, ctx });
      return readChecks !== undefined ? startChecks(controller) : undefined;
    }),
  });
  _trackHook({
    controller,
    unsubscribe: pi.on("turn_start", (_event, ctx) => {
      _onTurnStartHook({ controller, ctx });
    }),
  });
  _trackHook({
    controller,
    unsubscribe: pi.on("turn_end", (event, ctx) => {
      return onTurnEndHook({ controller, event, ctx });
    }),
  });
  _trackHook({
    controller,
    unsubscribe: pi.on("agent_settled", (event, ctx) => {
      return onAgentSettledHook({ controller, event, ctx });
    }),
  });
  _trackHook({
    controller,
    unsubscribe: pi.on("session_shutdown", () => {
      return disposeControllerAsync(controller);
    }),
  });
}

/** Registers assistant message stream scanning hooks on `pi`. */
function _registerMessageHooks(controller: GuardController): void {
  const { pi } = controller.options;
  _trackHook({
    controller,
    unsubscribe: pi.on("message_start", (event, ctx) => {
      if (controller.activeRun?.isSettling()) {
        return;
      }
      onMessageStartHook({ controller, event, ctx });
    }),
  });
  _trackHook({
    controller,
    unsubscribe: pi.on("message_update", (event, ctx) => {
      if (controller.activeRun?.isSettling()) {
        return;
      }
      onMessageUpdateHook({ controller, event, ctx });
    }),
  });
  _trackHook({
    controller,
    unsubscribe: pi.on("message_end", (event, ctx) => {
      if (controller.activeRun?.isSettling()) {
        return undefined;
      }
      return onMessageEndHook({ controller, event, ctx });
    }),
  });
}

/** Registers tool call, execution update, and tool result hooks on `pi`. */
function _registerToolHooks(controller: GuardController): void {
  const { pi } = controller.options;
  _trackHook({
    controller,
    unsubscribe: pi.on("tool_call", (event, ctx) => {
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
  });
  _trackHook({
    controller,
    unsubscribe: pi.on("tool_execution_update", (event) => {
      onToolExecutionUpdateHook({ controller, event });
    }),
  });
  _trackHook({
    controller,
    unsubscribe: pi.on("tool_result", (event) => {
      return forwardToolResult({
        toolContext: controller.toolContext,
        event,
      });
    }),
  });
}

/** Builds the `GuardToolContext` bound to `controller`'s active run. */
function _createGuardToolContext(
  options: Readonly<{
    bindOptions: Readonly<BindGuardsOptions>;
    getController: () => GuardController;
  }>,
): GuardController["toolContext"] {
  const { bindOptions, getController } = options;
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
  };
}

/** Builds the mutable `GuardController` wired to one bound `ChildSession`. */
function _createGuardController(
  options: Readonly<BindGuardsOptions>,
): GuardController {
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
    resolveRealCwdFn: options.resolveRealCwdFn ?? resolveDefaultRealCwd,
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
      getController: () => {
        return controller;
      },
    }),
  };
  return controller;
}

/**
 * Binds Magpie's run guards (safety, checkpoints, repetition detection, edit
 * observations, shell bounds, fixed budgets, and settlement hand-back) once
 * immediately after `bindSession()` for one `ChildSession`.
 *
 * Called by `magpieModelLock` during extension startup.
 */
export function bindGuards(options: Readonly<BindGuardsOptions>): void {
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
  } catch (error: unknown) {
    disposeController(controller);
    throw error;
  }
}
