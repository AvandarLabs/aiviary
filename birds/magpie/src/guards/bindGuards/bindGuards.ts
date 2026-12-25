import { Output } from "@avandar/aiviary-core";
import { createBuildGuardRuntime } from "../../delivery/buildChild/createBuildGuardRuntime.ts";
import { createPlanningGuardRuntime } from "../../planning/readPolicy/readPolicyRuntimeHelpers.ts";
import { capture } from "../checkpoint/capture.ts";
import { openLedger } from "../evidence/ledger/ledgerHelpers.ts";
import { runChecks } from "../evidence/runChecks/runChecks.ts";
import { authorize } from "../safety/authorize.ts";
import { authorizeBuildCommand } from "../safety/buildCommandPolicy/buildCommandPolicy.ts";
import { createWorkspace } from "../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import type { BindGuardsOptions } from "./bindGuards.types.ts";
import {
  createBuildCapture,
  createBuildPinnedMode,
} from "./buildHooksHelpers.ts";
import {
  onBeforeSettleChecks,
  onSessionStartChecks,
  startChecks,
} from "./evidenceHooksHelpers/evidenceHooksHelpers.ts";
import {
  createDefaultGuardClock,
  disposeController,
  disposeControllerAsync,
  getCanonicalPathFromCwd,
  isEvidenceBound,
  type GuardController,
} from "./guardContextHelpers.ts";
import { registerMeasurementCommand } from "./measurementHelpers.ts";
import {
  onMessageEndHook,
  onMessageStartHook,
  onMessageUpdateHook,
} from "./messageHookHelpers.ts";
import type { PinnedMode } from "./pinnedMode/pinnedMode.types.ts";
import { registerPinnedModeHooks } from "./pinnedMode/registerPinnedModeHooks.ts";
import {
  createPlanningPinnedMode,
  registerPlanningReadTool,
} from "./planningHooksHelpers.ts";
import {
  abortUnfinishedRun,
  onRunStartHook,
  onTurnStartHook,
} from "./runStartHelpers.ts";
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
  abortUnfinishedRun(controller.activeRun);
  controller.settlingRuns.forEach((settlingRun) => {
    abortUnfinishedRun(settlingRun);
  });
}

/** Registers the hooks that load `readChecks` once and observe aborts. */
function _registerLaunchChecksHooks(controller: GuardController): void {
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
}

/** Registers the hooks of a planning or build child, if this is one. */
function _registerPinnedModeHooks(controller: GuardController): void {
  const { planning, build } = controller.toolContext;
  const mode: PinnedMode | undefined =
    planning !== undefined
      ? createPlanningPinnedMode(planning)
      : build !== undefined
        ? createBuildPinnedMode(build)
        : undefined;
  if (mode === undefined) {
    return;
  }
  registerPinnedModeHooks({
    controller,
    mode,
    onObservedAbort: () => {
      _onObservedSessionAbort(controller);
    },
    trackHook: (unsubscribe) => {
      _trackHook({ controller, unsubscribe });
    },
  });
}

/** Registers the completion check hook when runs must pass checks. */
function _registerCompletionCheckHook(controller: GuardController): void {
  if (!isEvidenceBound(controller)) {
    return;
  }
  _trackHook({
    controller,
    unsubscribe: controller.options.pi.on(
      "agent_before_settle",
      (event, ctx) => {
        return onBeforeSettleChecks({ controller, event, ctx });
      },
    ),
  });
}

/** Registers run, turn, and settlement lifecycle hooks on `pi`. */
function _registerRunLifecycleHooks(controller: GuardController): void {
  const { pi } = controller.options;
  _registerLaunchChecksHooks(controller);
  _registerPinnedModeHooks(controller);
  _registerCompletionCheckHook(controller);
  const subscriptions: Array<(() => void) | undefined> = [
    pi.on("before_agent_start", (_event, ctx) => {
      onRunStartHook({ controller, ctx });
    }),
    pi.on("agent_start", (_event, ctx) => {
      onRunStartHook({ controller, ctx });
      return isEvidenceBound(controller) ? startChecks(controller) : undefined;
    }),
    pi.on("turn_start", (_event, ctx) => {
      onTurnStartHook({ controller, ctx });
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

/**
 * Builds the `GuardToolContext` passed to tool-call and tool-result hooks.
 *
 * Build mode always authorizes with the build policy, for model commands and
 * declared checks alike.
 */
function _createGuardToolContext(
  options: Readonly<{
    bindOptions: BindGuardsOptions;
    resolveRealCwdFn: (cwd: string) => Promise<string>;
    getController: () => GuardController;
  }>,
): GuardController["toolContext"] {
  const { bindOptions, resolveRealCwdFn, getController } = options;
  const captureFn = bindOptions.captureFn ?? capture;
  return {
    session: bindOptions.session,
    packageDir: bindOptions.packageDir,
    createWorkspaceFn: bindOptions.createWorkspaceFn ?? createWorkspace,
    authorizeFn:
      bindOptions.authorizeFn ??
      (bindOptions.build !== undefined ? authorizeBuildCommand : authorize),
    captureFn:
      bindOptions.build === undefined
        ? captureFn
        : createBuildCapture({ captureFn, getController }),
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
    build:
      bindOptions.build !== undefined
        ? createBuildGuardRuntime(bindOptions.build)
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

/** Refuses a binding that mixes ordinary, planning, and build modes. */
function _assertSingleMode(options: Readonly<BindGuardsOptions>): void {
  const { planning, readChecks, build } = options;
  if (planning !== undefined && readChecks !== undefined) {
    throw new Error(
      "Magpie cannot bind planning mode together with evidence readChecks.",
    );
  }
  if (
    build !== undefined &&
    (planning !== undefined || readChecks !== undefined)
  ) {
    throw new Error(
      "Magpie cannot bind build mode together with planning mode or evidence readChecks.",
    );
  }
}

/**
 * Binds Magpie's run guards (safety, checkpoints, repetition detection, edit
 * observations, shell bounds, fixed budgets, and settlement hand-back) once
 * immediately after `bindSession()` for one `ChildSession`.
 *
 * Called by `magpieModelLock` during extension startup.
 */
export function bindGuards(options: Readonly<BindGuardsOptions>): void {
  _assertSingleMode(options);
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
    registerPlanningReadTool(controller);
    registerMeasurementCommand(controller);
  } catch (error: unknown) {
    disposeController(controller);
    throw error;
  }
}
