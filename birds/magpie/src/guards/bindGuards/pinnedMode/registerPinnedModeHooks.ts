import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RPC_CHILD_WORDING } from "../../../rpcChild/rpcChild.constants.ts";
import type { createWorkspace } from "../../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import {
  readContextCwd,
  readContextMode,
} from "../createRun/runTimerHelpers.ts";
import {
  isContextAborted,
  isSessionActiveAndUnblocked,
  rememberControllerSessionManager,
  type GuardController,
} from "../guardContextHelpers.ts";
import { observeAgentSessionAbort } from "../sessionAbortObserverHelpers.ts";
import type { PinnedMode } from "./pinnedMode.types.ts";
import { findWorkspaceBoundaryProblem } from "./workspaceBoundaryHelpers.ts";

/** Returns the mode's name as it starts a sentence. */
function _getTitle(mode: Readonly<PinnedMode>): string {
  return RPC_CHILD_WORDING[mode.label].title;
}

type EmitReadyStatusOptions = {
  controller: GuardController;
  mode: PinnedMode;
  workspace: Awaited<ReturnType<typeof createWorkspace>>;
  ctx: ExtensionContext;
};

type SessionStartOptions = {
  controller: GuardController;
  mode: PinnedMode;
  event: unknown;
  ctx: ExtensionContext;
};

/** Fails the mode closed and latches failure on the active session. */
function _failPinnedMode(
  options: Readonly<{
    controller: GuardController;
    mode: PinnedMode;
    reason: string;
  }>,
): void {
  options.mode.readiness.markFailed(options.reason);
  if (
    options.controller.options.session.isCurrent() &&
    options.controller.options.session.getFailure() === undefined
  ) {
    options.controller.options.session.fail({
      available: false,
      code: `${options.mode.label}-policy-failed`,
      message: options.reason,
      fix: options.mode.fix,
    });
  }
}

/** Verifies the canonical path of `mode.launchCwd` matches the workspace. */
async function _verifyPinnedLaunchCwd(
  options: Readonly<{
    controller: GuardController;
    mode: PinnedMode;
    workspaceCwd: string;
  }>,
): Promise<string | undefined> {
  const { controller, mode, workspaceCwd } = options;
  const { launchCwd } = mode;
  if (launchCwd === undefined) {
    return undefined;
  }
  if (launchCwd.trim() === "" || launchCwd.includes("\0")) {
    return `Pinned ${mode.label} launch cwd is invalid.`;
  }
  const canonicalLaunchCwd = await controller.resolveRealCwdFn(launchCwd);
  return canonicalLaunchCwd === workspaceCwd
    ? undefined
    : `${_getTitle(mode)} session cwd does not match pinned launch cwd.`;
}

/** Validates RPC mode, flags, and raw cwd/packageDir inputs upfront. */
function _readStartupInputs(
  options: Readonly<{
    controller: GuardController;
    mode: PinnedMode;
    ctx: ExtensionContext;
  }>,
):
  | { ok: true; rawCwd: string; packageDir: string }
  | { ok: false; reason: string } {
  const { controller, mode, ctx: context } = options;
  const title = _getTitle(mode);
  if (readContextMode(context) !== "rpc") {
    return { ok: false, reason: `${title} mode requires RPC execution.` };
  }
  const flagCheck = mode.verifyLaunchFlags?.();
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
      reason: `${title} workspace cwd or isolated launch layout is missing.`,
    };
  }
  return { ok: true, rawCwd, packageDir };
}

/** Validates RPC mode, flags, cwd, and workspace before emitting ready. */
async function _getStartupWorkspace(
  options: Readonly<{
    controller: GuardController;
    mode: PinnedMode;
    ctx: ExtensionContext;
  }>,
): Promise<
  | { ok: true; workspace: Awaited<ReturnType<typeof createWorkspace>> }
  | { ok: false; reason: string }
> {
  const inputs = _readStartupInputs(options);
  if (!inputs.ok) {
    return inputs;
  }
  try {
    const workspace = await options.controller.toolContext.createWorkspaceFn({
      cwd: inputs.rawCwd,
      packageDir: inputs.packageDir,
    });
    const launchCwdError = await _verifyPinnedLaunchCwd({
      controller: options.controller,
      mode: options.mode,
      workspaceCwd: workspace.cwd,
    });
    const boundaryError =
      launchCwdError ??
      findWorkspaceBoundaryProblem({
        workspace,
        title: _getTitle(options.mode),
      });
    return boundaryError !== undefined
      ? { ok: false, reason: boundaryError }
      : { ok: true, workspace };
  } catch {
    return {
      ok: false,
      reason: `Failed to verify ${options.mode.label} workspace boundaries.`,
    };
  }
}

/** Activates the mode and emits its single `ready` RPC status. */
function _emitReadyStatus(options: Readonly<EmitReadyStatusOptions>): void {
  const { controller, mode, workspace, ctx: context } = options;
  const isStillHealthy =
    isSessionActiveAndUnblocked(controller) &&
    controller.options.session.isReady() &&
    !isContextAborted(context) &&
    readContextMode(context) === "rpc" &&
    mode.readiness.getFailureReason() === undefined;
  if (!isStillHealthy) {
    return;
  }
  if (typeof context.ui?.setStatus !== "function") {
    _failPinnedMode({
      controller,
      mode,
      reason: `${_getTitle(mode)} RPC status channel is unavailable.`,
    });
    return;
  }
  mode.readiness.activateReady(workspace);
  try {
    mode.emitReady({ ctx: context, workspace });
  } catch {
    _failPinnedMode({
      controller,
      mode,
      reason: `Failed to emit ${mode.label} RPC readiness status.`,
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
function _checkStartPreconditions(
  options: Readonly<{
    controller: GuardController;
    mode: PinnedMode;
    event: unknown;
  }>,
): boolean {
  const { controller, mode, event } = options;
  if (controller.isDisposed || !controller.options.session.isCurrent()) {
    return false;
  }
  const reason = _readSessionStartReason(event);
  const isReplacement =
    !mode.readiness.markSessionStartAttempted() ||
    (reason !== undefined && reason !== "startup");
  if (isReplacement) {
    _failPinnedMode({
      controller,
      mode,
      reason: `Magpie refused session replacement in ${mode.label} mode.`,
    });
    return false;
  }
  if (
    !isSessionActiveAndUnblocked(controller) ||
    !controller.options.session.isReady()
  ) {
    mode.readiness.markFailed(`Runtime is not ready for ${mode.label} mode.`);
    return false;
  }
  return true;
}

/** Emits the ready status once after runtime and workspace checks pass. */
async function _onPinnedSessionStart(
  options: Readonly<SessionStartOptions>,
): Promise<void> {
  const { controller, mode, event, ctx: context } = options;
  rememberControllerSessionManager({ controller, ctx: context });
  if (!_checkStartPreconditions({ controller, mode, event })) {
    return;
  }
  const startupWorkspace = await _getStartupWorkspace({
    controller,
    mode,
    ctx: context,
  });
  if (controller.isDisposed || !controller.options.session.isCurrent()) {
    return;
  }
  if (!startupWorkspace.ok) {
    _failPinnedMode({ controller, mode, reason: startupWorkspace.reason });
    return;
  }
  _emitReadyStatus({
    controller,
    mode,
    workspace: startupWorkspace.workspace,
    ctx: context,
  });
}

/** Refuses direct `user_bash` and latches failure. */
function _onPinnedUserBash(
  options: Readonly<{
    controller: GuardController;
    mode: PinnedMode;
  }>,
): {
  result: {
    output: string;
    exitCode: number;
    cancelled: boolean;
    truncated: boolean;
  };
} {
  const reason = `Magpie refused direct bash execution in ${options.mode.label} mode.`;
  _failPinnedMode({
    controller: options.controller,
    mode: options.mode,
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

/** Rejects input events unless the session, mode, and RPC are ready. */
function _onPinnedInput(
  options: Readonly<{
    controller: GuardController;
    mode: PinnedMode;
    ctx: ExtensionContext;
  }>,
): { action: "handled" } | undefined {
  const { controller, mode, ctx: context } = options;
  const canPrompt =
    !controller.isDisposed &&
    isSessionActiveAndUnblocked(controller) &&
    mode.readiness.isReady() &&
    readContextMode(context) === "rpc";
  return canPrompt ? undefined : { action: "handled" };
}

/** Refuses a session switch and latches failure. */
function _onPinnedSessionBeforeSwitch(
  options: Readonly<{
    controller: GuardController;
    mode: PinnedMode;
  }>,
): { cancel: true } {
  _failPinnedMode({
    ...options,
    reason: `Magpie refused session switching in ${options.mode.label} mode.`,
  });
  return { cancel: true };
}

/**
 * Registers the lifecycle hooks that planning and build children share.
 *
 * They verify the launch once, emit `ready`, and refuse prompts before it.
 * They also refuse session replacement and direct shell commands.
 */
export function registerPinnedModeHooks(
  options: Readonly<{
    controller: GuardController;
    mode: PinnedMode;
    onObservedAbort: () => void;
    trackHook: (unsubscribe: (() => void) | undefined) => void;
  }>,
): void {
  const { controller, mode, onObservedAbort, trackHook } = options;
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
      return _onPinnedSessionBeforeSwitch({ controller, mode });
    }),
    pi.on("user_bash", () => {
      return _onPinnedUserBash({ controller, mode });
    }),
    pi.on("session_start", (event, context) => {
      return _onPinnedSessionStart({
        controller,
        mode,
        event,
        ctx: context,
      });
    }),
    pi.on("input", (_event, context) => {
      return _onPinnedInput({ controller, mode, ctx: context });
    }),
  ];
  subscriptions.forEach((unsubscribe) => {
    trackHook(unsubscribe);
  });
}
