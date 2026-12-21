import { Output } from "@avandar/aiviary-core";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { capture } from "../checkpoint/capture.ts";
import { authorize } from "../safety/authorize.ts";
import { createWorkspace } from "../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import { createShell } from "../shell/createShell.ts";
import type { BindGuardsOptions, Run } from "./bindGuards.types.ts";
import { createRun } from "./createRun/createRun.ts";
import {
  createDefaultGuardClock,
  disposeController,
  findExhaustedBudget,
  isContextAborted,
  isSessionActiveAndUnblocked,
  type GuardController,
} from "./guardContextHelpers.ts";
import {
  onMessageEndHook,
  onMessageStartHook,
  onMessageUpdateHook,
} from "./messageHookHelpers.ts";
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
      if (isContextAborted(run.getContext())) {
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
  if (controller.activeRun !== undefined && !controller.activeRun.isSettled()) {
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
  const run = createRun({
    ctx,
    now: controller.options.now,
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
    run.isSettled()
  ) {
    return;
  }
  run.setContext(ctx);
  run.repetition.startMessage();
  run.resetAssistantMessageMatch();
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

/** Registers run, turn, and settlement lifecycle hooks on `pi`. */
function _registerRunLifecycleHooks(controller: GuardController): void {
  const { pi } = controller.options;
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
    unsubscribe: pi.on("agent_settled", (_event, ctx) => {
      return onAgentSettledHook({ controller, ctx });
    }),
  });
  _trackHook({
    controller,
    unsubscribe: pi.on("session_shutdown", () => {
      disposeController(controller);
    }),
  });
}

/** Registers assistant message stream scanning hooks on `pi`. */
function _registerMessageHooks(controller: GuardController): void {
  const { pi } = controller.options;
  _trackHook({
    controller,
    unsubscribe: pi.on("message_start", (event, ctx) => {
      onMessageStartHook({ controller, event, ctx });
    }),
  });
  _trackHook({
    controller,
    unsubscribe: pi.on("message_update", (event, ctx) => {
      onMessageUpdateHook({ controller, event, ctx });
    }),
  });
  _trackHook({
    controller,
    unsubscribe: pi.on("message_end", (event, ctx) => {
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

/** Builds the mutable `GuardController` wired to one bound `ChildSession`. */
function _createGuardController(
  options: Readonly<BindGuardsOptions>,
): GuardController {
  const {
    clock = createDefaultGuardClock(),
    reportError = Output.error,
    createWorkspaceFn = createWorkspace,
    authorizeFn = authorize,
    captureFn = capture,
  } = options;
  const controller: GuardController = {
    options,
    clock,
    reportError,
    unsubscribes: [],
    activeRun: undefined,
    isDisposed: false,
    onSessionAbort: undefined,
    toolContext: {
      session: options.session,
      packageDir: options.packageDir,
      createWorkspaceFn,
      authorizeFn,
      captureFn,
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
