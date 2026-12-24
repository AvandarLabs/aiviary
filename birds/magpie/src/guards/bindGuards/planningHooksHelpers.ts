import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createPinnedPlanningReadTool } from "../../planning/pinnedReadTool/createPinnedPlanningReadTool.ts";
import {
  MAGPIE_PLAN_STATUS_KEY,
  formatPlanningStatusText,
} from "../../planning/readPolicy/readPolicyStatusHelpers.ts";
import { validatePlanningWorkspaceBoundary } from "../../planning/readPolicy/readPolicyRuntimeHelpers.ts";
import type { createWorkspace } from "../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import type { PlanningGuardRuntime } from "./bindGuards.types.ts";
import {
  readContextCwd,
  readContextMode,
} from "./createRun/runTimerHelpers.ts";
import {
  isContextAborted,
  isSessionActiveAndUnblocked,
  rememberControllerSessionManager,
  type GuardController,
} from "./guardContextHelpers.ts";
import { observeAgentSessionAbort } from "./sessionAbortObserverHelpers.ts";

type EmitPlanningReadyStatusOptions = {
  controller: GuardController;
  planning: PlanningGuardRuntime;
  workspace: Awaited<ReturnType<typeof createWorkspace>>;
  ctx: ExtensionContext;
};

type PlanningSessionStartOptions = {
  controller: GuardController;
  planning: PlanningGuardRuntime;
  event: unknown;
  ctx: ExtensionContext;
};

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
  const { controller, planning, ctx: context } = options;
  if (readContextMode(context) !== "rpc") {
    return { ok: false, reason: "Planning mode requires RPC execution." };
  }
  const flagCheck = planning.verifyLaunchFlags?.();
  if (flagCheck !== undefined && !flagCheck.ok) {
    return flagCheck;
  }
  const rawCwd = readContextCwd(context);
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
async function _getPlanningStartupWorkspace(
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

/** Activates planning policy and emits the single `ready` RPC status. */
function _emitPlanningReadyStatus(
  options: Readonly<EmitPlanningReadyStatusOptions>,
): void {
  const { controller, planning, workspace, ctx: context } = options;
  const stillHealthy =
    isSessionActiveAndUnblocked(controller) &&
    controller.options.session.isReady() &&
    !isContextAborted(context) &&
    readContextMode(context) === "rpc" &&
    planning.getFailureReason() === undefined;
  if (!stillHealthy) {
    return;
  }
  if (typeof context.ui?.setStatus !== "function") {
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
    context.ui.setStatus(MAGPIE_PLAN_STATUS_KEY, statusText);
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

/** Emits `magpie-plan` ready status once after runtime and workspace pass. */
async function _onPlanningSessionStart(
  options: Readonly<PlanningSessionStartOptions>,
): Promise<void> {
  const { controller, planning, event, ctx: context } = options;
  rememberControllerSessionManager({ controller, ctx: context });
  if (!_checkPlanningStartPreconditions({ controller, planning, event })) {
    return;
  }
  const resolved = await _getPlanningStartupWorkspace({
    controller,
    planning,
    ctx: context,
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
    ctx: context,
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

/** Rejects planning input events unless session, policy, and RPC are ready. */
function _onPlanningInput(
  options: Readonly<{
    controller: GuardController;
    planning: PlanningGuardRuntime;
    ctx: ExtensionContext;
  }>,
): { action: "handled" } | undefined {
  const { controller, planning, ctx: context } = options;
  const canPrompt =
    !controller.isDisposed &&
    isSessionActiveAndUnblocked(controller) &&
    planning.isReady() &&
    readContextMode(context) === "rpc";
  return canPrompt ? undefined : { action: "handled" };
}

function _onPlanningSessionBeforeSwitch(
  options: Readonly<{
    controller: GuardController;
    planning: PlanningGuardRuntime;
  }>,
): { cancel: true } {
  _failPlanningPolicy({
    ...options,
    reason: "Magpie refused session switching in planning mode.",
  });
  return { cancel: true };
}

/** Registers planning-only lifecycle, abort-observer, and readiness hooks. */
export function registerPlanningLifecycleHooks(
  options: Readonly<{
    controller: GuardController;
    onObservedAbort: () => void;
    trackHook: (unsubscribe: (() => void) | undefined) => void;
  }>,
): void {
  const { controller, onObservedAbort, trackHook } = options;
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
      onAbort: onObservedAbort,
    }),
    pi.on("session_before_switch", () => {
      return _onPlanningSessionBeforeSwitch({ controller, planning });
    }),
    pi.on("user_bash", () => {
      return _onPlanningUserBash({ controller, planning });
    }),
    pi.on("session_start", (event, context) => {
      return _onPlanningSessionStart({
        controller,
        planning,
        event,
        ctx: context,
      });
    }),
    pi.on("input", (_event, context) => {
      return _onPlanningInput({ controller, planning, ctx: context });
    }),
  ];
  subscriptions.forEach((unsubscribe) => {
    trackHook(unsubscribe);
  });
}

/** Registers the handle-pinned stock `read` override in planning mode. */
export function registerPlanningReadTool(controller: GuardController): void {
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
