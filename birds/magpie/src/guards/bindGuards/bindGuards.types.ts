import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import type { ReportRuntimeError } from "../../runtime/bindSession/bindSession.ts";
import type { ChildSession } from "../../runtime/session/session.ts";
import type { capture } from "../checkpoint/checkpoint.ts";
import type {
  Checkpoint,
  CheckpointDelta,
  CheckpointObservation,
} from "../checkpoint/checkpoint.types.ts";
import type { GuardObservations } from "../repetition/observations.ts";
import type { Repetition } from "../repetition/repetition.ts";
import type { createWorkspace } from "../safety/paths.ts";
import type { authorize } from "../safety/safety.ts";
import type { Workspace } from "../safety/safety.types.ts";
import type { createShell } from "../shell/shell.ts";
import type { ShellFailure, ShellGuard } from "../shell/shell.types.ts";

/** Maximum wall-clock duration allowed for one Magpie run (60 minutes). */
export const WALL_BUDGET_MS = 3_600_000;

/** Maximum number of turns permitted in one Magpie run before request 101. */
export const MAX_RUN_TURNS = 100;

/** Maximum consecutive unchanged tool-bearing turns before stopping. */
export const MAX_UNCHANGED_TURNS = 20;

/** Terminal guard stop reason recorded once per run. */
export type StopReason =
  | "wall-time"
  | "turn-limit"
  | "unchanged-turns"
  | "tool-repetition"
  | "assistant-repetition";

/** Lifecycle state of a run's lazily captured workspace checkpoint. */
export type CheckpointStatus = "absent" | "captured" | "failed";

/** Timer interface used by `bindGuards` for monotonic wall-time deadlines. */
export type GuardClock = {
  setTimeout: (callback: () => void, delayMs: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

/** Final baseline delta reported at settlement for a stopped run. */
export type HandBackDelta = CheckpointDelta | "absent" | "unknown";

/** Frozen per-run counters and references captured at settlement. */
export type RunSnapshot = {
  stopReason: StopReason | undefined;
  elapsedMs: number;
  turns: number;
  unchangedTurns: number;
  repetitionBlocks: number;
  safetyBlocks: number;
  checkpointBlocks: number;
  checkpointStatus: CheckpointStatus;
  checkpointDirectory: string | undefined;
  lastShellFailure: ShellFailure | undefined;
};

/** Options for constructing a per-run guard state object via `createRun`. */
export type CreateRunOptions = {
  ctx: ExtensionContext;
  now?: () => number;
  pi?: Pick<ExtensionAPI, "appendEntry">;
  createShellFn?: typeof createShell;
};

/** Result of lazily resolving and memoizing a run's workspace boundaries. */
export type WorkspaceResolutionResult =
  | { ok: true; workspace: Workspace }
  | { ok: false; reason: string };

/** Result of lazily capturing and memoizing a run's baseline checkpoint. */
export type CheckpointCaptureResult =
  | { ok: true; checkpoint: Checkpoint }
  | { ok: false; reason: string };

/** Options for lazily resolving a run's workspace once per run. */
export type EnsureWorkspaceOptions = {
  packageDir: string;
  createWorkspaceFn: typeof createWorkspace;
};

/** Options for lazily capturing a run's shared checkpoint once per run. */
export type EnsureCheckpointOptions = {
  workspace: Readonly<Workspace>;
  captureFn: typeof capture;
};

/** Options for arming a run's single wall-time deadline timer. */
export type ArmRunTimerOptions = {
  clock: Readonly<GuardClock>;
  onExpired: () => void;
};

/** Per-run guard owner holding Tasks 1-4 state, budgets, and stop state. */
export type Run = {
  readonly identity: object;
  readonly startedAtMs: number;
  readonly repetition: Repetition;
  readonly shell: ShellGuard;
  readonly observations: GuardObservations;
  getContext: () => ExtensionContext | undefined;
  setContext: (ctx: ExtensionContext) => void;
  getMode: () => ExtensionContext["mode"] | undefined;
  elapsedMs: () => number;
  remainingMs: () => number;
  getTurns: () => number;
  getUnchangedTurns: () => number;
  getStopReason: () => StopReason | undefined;
  isSettled: () => boolean;
  isDisposed: () => boolean;
  recordTurnStart: () => void;
  recordToolTurnProgress: (
    outcome: CheckpointObservation | "pre-capture",
  ) => void;
  incrementRepetitionBlocks: () => void;
  incrementSafetyBlocks: () => void;
  incrementCheckpointBlocks: () => void;
  markAssistantMessageMatched: () => void;
  resetAssistantMessageMatch: () => void;
  wasCurrentAssistantMessageMatched: () => boolean;
  ensureWorkspace: (
    options: Readonly<EnsureWorkspaceOptions>,
  ) => Promise<WorkspaceResolutionResult>;
  getWorkspace: () => Workspace | undefined;
  ensureCheckpoint: (
    options: Readonly<EnsureCheckpointOptions>,
  ) => Promise<CheckpointCaptureResult>;
  getCheckpoint: () => Checkpoint | undefined;
  getCheckpointStatus: () => CheckpointStatus;
  trackInFlight: <TResult>(work: Promise<TResult>) => Promise<TResult>;
  waitForInFlight: () => Promise<void>;
  armTimer: (options: Readonly<ArmRunTimerOptions>) => void;
  clearTimer: () => void;
  stop: (reason: StopReason) => void;
  freeze: () => RunSnapshot;
  getSnapshot: () => RunSnapshot;
  measureFinalDelta: () => Promise<HandBackDelta>;
  dispose: () => void;
};

/** Sanitized hand-back diagnostic produced at settlement for a stopped run. */
export type HandBackReport = {
  message: string;
  fix: string;
};

/** Dependencies for binding Magpie's M4 run guards to a pi extension. */
export type BindGuardsOptions = {
  pi: ExtensionAPI;
  session: ChildSession;
  packageDir?: string;
  reportError?: ReportRuntimeError;
  onOneShotFailure?: () => void;
  now?: () => number;
  clock?: Readonly<GuardClock>;
  createWorkspaceFn?: typeof createWorkspace;
  authorizeFn?: typeof authorize;
  captureFn?: typeof capture;
  createShellFn?: typeof createShell;
};

/** Internal dependencies passed to tool-call and tool-result guard helpers. */
export type GuardToolContext = {
  session: ChildSession;
  packageDir: string | undefined;
  createWorkspaceFn: typeof createWorkspace;
  authorizeFn: typeof authorize;
  captureFn: typeof capture;
  getActiveRun: () => Run | undefined;
  isDisposed: () => boolean;
};

/** Options for evaluating one `tool_call` through all M4 guard gates. */
export type EvaluateToolCallOptions = {
  toolContext: Readonly<GuardToolContext>;
  event: ToolCallEvent;
  ctx: ExtensionContext;
};

/** Options for forwarding one `tool_result` to observations and shell spill. */
export type ForwardToolResultOptions = {
  toolContext: Readonly<GuardToolContext>;
  event: Readonly<ToolResultEvent>;
};

/** Result alias matching pi's `tool_call` hook return contract. */
export type GuardToolCallOutcome = ToolCallEventResult | undefined;

/** Result alias matching pi's `tool_result` hook return contract. */
export type GuardToolResultOutcome = ToolResultEventResult | undefined;
