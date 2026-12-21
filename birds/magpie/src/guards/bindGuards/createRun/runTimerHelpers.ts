import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Checkpoint } from "../../checkpoint/checkpoint.types.ts";
import type { Workspace } from "../../safety/safety.types.ts";
import {
  WALL_BUDGET_MS,
  type ArmRunTimerOptions,
  type CheckpointCaptureResult,
  type CheckpointStatus,
  type CreateRunOptions,
  type GuardClock,
  type RunSnapshot,
  type StopReason,
  type WorkspaceResolutionResult,
} from "../bindGuards.types.ts";

/** Internal mutable state record owned by one `Run` instance. */
export type RunMutableState = {
  readonly startedAtMs: number;
  readonly startedAt: string;
  readonly now: () => number;
  currentCtx: ExtensionContext | undefined;
  lastMode: ExtensionContext["mode"] | undefined;
  turns: number;
  unchangedTurns: number;
  unknownScanTurns: number;
  repetitionBlocks: number;
  safetyBlocks: number;
  checkpointBlocks: number;
  stopReason: StopReason | undefined;
  settled: boolean;
  disposed: boolean;
  assistantMessageMatched: boolean;
  workspacePromise: Promise<WorkspaceResolutionResult> | undefined;
  resolvedWorkspace: Workspace | undefined;
  checkpointPromise: Promise<CheckpointCaptureResult> | undefined;
  capturedCheckpoint: Checkpoint | undefined;
  checkpointStatus: CheckpointStatus;
  frozenSnapshot: RunSnapshot | undefined;
  timerClock: GuardClock | undefined;
  timerHandle: unknown;
  readonly inFlightWork: Set<Promise<void>>;
};

/** Safely reads `ctx.mode` without throwing on invalidated contexts. */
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

/** Safely reads `ctx.cwd` without throwing on invalidated contexts. */
export function readContextCwd(ctx: ExtensionContext | undefined): string {
  if (ctx === undefined) {
    return "";
  }
  try {
    return typeof ctx.cwd === "string" ? ctx.cwd : "";
  } catch {
    return "";
  }
}

/** Safely calls `ctx.abort()`, ignoring errors on stale or idle contexts. */
export function abortContextSafely(ctx: ExtensionContext | undefined): void {
  if (ctx === undefined) {
    return;
  }
  try {
    ctx.abort();
  } catch {
    // Ignore abort failures on already-invalidated or idle contexts.
  }
}

/** Computes non-negative monotonic elapsed milliseconds for `state`. */
export function computeElapsedMs(state: Readonly<RunMutableState>): number {
  if (state.frozenSnapshot !== undefined) {
    return state.frozenSnapshot.elapsedMs;
  }
  const currentNow = state.now();
  if (!Number.isFinite(currentNow) || !Number.isFinite(state.startedAtMs)) {
    return WALL_BUDGET_MS;
  }
  return Math.max(0, currentNow - state.startedAtMs);
}

/** Clears any armed wall-time timer stored on `state`. */
export function clearRunTimer(state: RunMutableState): void {
  if (state.timerHandle === undefined || state.timerClock === undefined) {
    state.timerHandle = undefined;
    return;
  }
  const activeHandle = state.timerHandle;
  const activeClock = state.timerClock;
  state.timerHandle = undefined;
  try {
    activeClock.clearTimeout(activeHandle);
  } catch {
    // Ignore timer cancellation errors during teardown.
  }
}

/** Arms one wall-time timer that re-arms if libuv wakes slightly early. */
export function armRunTimer(
  options: Readonly<{ state: RunMutableState; timer: ArmRunTimerOptions }>,
): void {
  const { state, timer } = options;
  if (
    state.disposed ||
    state.settled ||
    state.stopReason !== undefined ||
    state.timerHandle !== undefined
  ) {
    return;
  }
  const scheduleCheck = (): void => {
    if (state.disposed || state.settled || state.stopReason !== undefined) {
      return;
    }
    const remaining = Math.max(0, WALL_BUDGET_MS - computeElapsedMs(state));
    const delayMs = remaining <= 0 ? 0 : Math.ceil(remaining);
    state.timerClock = timer.clock;
    state.timerHandle = timer.clock.setTimeout(() => {
      state.timerHandle = undefined;
      if (state.disposed || state.settled || state.stopReason !== undefined) {
        return;
      }
      const liveRemaining = Math.max(
        0,
        WALL_BUDGET_MS - computeElapsedMs(state),
      );
      if (liveRemaining > 0) {
        scheduleCheck();
        return;
      }
      timer.onExpired();
    }, delayMs);
  };
  scheduleCheck();
}

/** Creates the initial mutable state record owned by one `Run`. */
export function createRunState(
  options: Readonly<CreateRunOptions>,
): RunMutableState {
  const {
    ctx,
    now = () => {
      return performance.now();
    },
    wallClock = () => {
      return new Date();
    },
  } = options;
  return {
    startedAtMs: now(),
    startedAt: wallClock().toISOString(),
    now,
    currentCtx: ctx,
    lastMode: readContextMode(ctx),
    turns: 0,
    unchangedTurns: 0,
    unknownScanTurns: 0,
    repetitionBlocks: 0,
    safetyBlocks: 0,
    checkpointBlocks: 0,
    stopReason: undefined,
    settled: false,
    disposed: false,
    assistantMessageMatched: false,
    workspacePromise: undefined,
    resolvedWorkspace: undefined,
    checkpointPromise: undefined,
    capturedCheckpoint: undefined,
    checkpointStatus: "absent",
    frozenSnapshot: undefined,
    timerClock: undefined,
    timerHandle: undefined,
    inFlightWork: new Set(),
  };
}
