import type { open } from "node:fs/promises";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolCallEventResult,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import type {
  BuildGuardBinding,
  BuildGuardRuntime,
} from "../../delivery/buildChild/buildChild.types.ts";
import type { ReportRuntimeError } from "../../runtime/bindSession/bindSession.ts";
import type { ChildSession } from "../../runtime/session/session.ts";
import type { capture } from "../checkpoint/capture.ts";
import type { enumerateDetailed } from "../checkpoint/enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import type {
  Checkpoint,
  CheckpointDelta,
  CheckpointObservation,
} from "../checkpoint/checkpoint.types.ts";
import type { CompletionState } from "../evidence/completion/completionHelpers.ts";
import type { Selection } from "../evidence/declarations/declarationsHelpers.ts";
import type {
  EvidenceRun,
  Ledger,
  openLedger,
} from "../evidence/ledger/ledgerHelpers.ts";
import type {
  CheckResult,
  End,
} from "../evidence/recordsHelpers/recordsHelpers.ts";
import type {
  CreateBashToolFunction,
  runChecks,
} from "../evidence/runChecks/runChecks.ts";
import type { GuardObservations } from "../repetition/createObservations/createObservations.ts";
import type { Repetition } from "../repetition/createRepetition.ts";
import type { authorize } from "../safety/authorize.ts";
import type { FileIdentity, Workspace } from "../safety/safety.types.ts";
import type { createWorkspace } from "../safety/workspacePathHelpers/launchLayoutHelpers.ts";
import type { makeWorkspacePathFromInput } from "../safety/workspacePathHelpers/workspacePathHelpers.ts";
import type { createShell } from "../shell/createShell.ts";
import type { ShellFailure, ShellGuard } from "../shell/shell.types.ts";
import type {
  PinnedReadiness,
  VerifyLaunchFlags,
} from "./pinnedMode/pinnedMode.types.ts";
import type { SessionAbortObserverEntry } from "./sessionAbortObserverHelpers.ts";

/** Maximum wall-clock duration allowed for one Magpie run (60 minutes). */
export const WALL_BUDGET_MS = 3_600_000;

/** Maximum number of turns permitted in one Magpie run before request 101. */
export const MAX_RUN_TURNS = 100;

/** Maximum consecutive unchanged tool-bearing turns before stopping. */
export const MAX_UNCHANGED_TURNS = 20;

/** Every reason for which the guards end a run. */
export const STOP_REASONS = [
  "wall-time",
  "turn-limit",
  "unchanged-turns",
  "tool-repetition",
  "assistant-repetition",
] as const;

/** Terminal guard stop reason recorded once per run. */
export type StopReason = (typeof STOP_REASONS)[number];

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
  unknownScanTurns: number;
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
  wallClock?: () => Date;
  pi?: Pick<ExtensionAPI, "appendEntry">;
  createShellFn?: typeof createShell;
};

/** Result of lazily verifying and memoizing a run's workspace boundaries. */
export type WorkspaceResolutionResult =
  | { ok: true; workspace: Workspace }
  | { ok: false; reason: string };

/** Result of lazily capturing and memoizing a run's baseline checkpoint. */
export type CheckpointCaptureResult =
  | { ok: true; checkpoint: Checkpoint }
  | { ok: false; reason: string };

/** Options for lazily verifying a run's workspace once per run. */
export type EnsureWorkspaceOptions = {
  packageDir: string;
  createWorkspaceFn: typeof createWorkspace;
};

/** Options for lazily capturing a run's shared checkpoint once per run. */
export type EnsureCheckpointOptions = {
  workspace: Workspace;
  captureFn: typeof capture;
};

/** Options for arming a run's single wall-time deadline timer. */
export type ArmRunTimerOptions = {
  clock: GuardClock;
  onExpired: () => void;
};

/** Launch-scoped check selection and launch cwd returned by `readChecks`. */
export type ReadChecksResult = {
  selection: Selection;
  launchCwd: string;
};

/** Async reader supplying the launch check selection once per binding. */
export type ReadChecksFunction = () => Promise<ReadChecksResult>;

/** Cached, validated launch check binding for one `GuardController`. */
export type LoadedChecksBinding = {
  selection: Selection;
  launchCwd: string;
  canonicalLaunchCwd: string | undefined;
  launchCwdError: string | undefined;
};

/** Startup failure recorded before model work when checks cannot begin. */
export type RunEvidenceStartupFailure = {
  reason: string;
  fix?: string;
  isInvalidDeclaration: boolean;
};

/** Incomplete baseline failure retained for settlement hand-back. */
export type RunEvidenceBaselineFailure = {
  reason: string;
  results: CheckResult[];

  /** Whether the run was aborted before the gate recorded this failure. */
  wasAlreadyAborted: boolean;
};

/** Async observer subscription for pi `AgentSession.prototype.abort`. */
export type SessionAbortObserver = (
  entry: Readonly<SessionAbortObserverEntry>,
) => () => void;

/** Mutable per-run evidence state held beside guard state on `Run`. */
export type RunEvidenceState = {
  completion: CompletionState;
  abortController: AbortController;
  baselinePromise: Promise<void> | undefined;
  evidenceRun: EvidenceRun | undefined;
  ledger: Ledger | undefined;
  ledgerClosePromise: Promise<void> | undefined;
  ledgerEndAttempted: boolean;
  persistedEndVerdict: End["verdict"] | undefined;
  selection: Selection | undefined;
  launchCwd: string | undefined;
  startupFailure: RunEvidenceStartupFailure | undefined;
  baselineFailure: RunEvidenceBaselineFailure | undefined;
  cwdDriftFailure: string | undefined;
  lastRecordedCompletionAttempt: number;
};

/** Final run-level evidence verdict computed once at `agent_settled`. */
export type Verdict =
  | {
      kind: "suppressed";
    }
  | {
      kind: "omitted";
    }
  | {
      kind: "verified";
      checkCount: number;
      attempts: number;
      repairs: number;
      finalDigest: string;
      ledgerPath: string;
    }
  | {
      kind: "failed";
      reason: string;
      attempts: number;
      repairs: number;
      finalDigest: string;
      failures: CheckResult[];
      ledgerPath: string | undefined;
    }
  | {
      kind: "unverified";
      reason: string;
      fix?: string;
      isInvalidDeclaration: boolean;
      attempts: number;
      repairs: number;
      results: CheckResult[];
      ledgerPath: string | undefined;
    };

/** Per-run guard owner for repetition, shell, budgets, stop, and evidence. */
export type Run = {
  repetition: Repetition;
  shell: ShellGuard;
  observations: GuardObservations;
  evidence: RunEvidenceState;
  getContext: () => ExtensionContext | undefined;
  setContext: (ctx: ExtensionContext) => void;
  getMode: () => ExtensionContext["mode"] | undefined;
  getStartedAt: () => string;
  remainingMs: () => number;
  getTurns: () => number;
  getUnchangedTurns: () => number;
  getStopReason: () => StopReason | undefined;
  beginSettling: () => boolean;
  isSettling: () => boolean;
  isSettled: () => boolean;
  isDisposed: () => boolean;
  getEvidenceSignal: () => AbortSignal;
  abortEvidence: () => void;
  closeLedgerOnce: () => Promise<void>;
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
  trackInFlight: <TResult>(work: Promise<TResult>) => Promise<TResult>;
  waitForInFlight: () => Promise<void>;
  armTimer: (options: Readonly<ArmRunTimerOptions>) => void;
  clearTimer: () => void;
  stop: (reason: StopReason) => void;
  freeze: () => RunSnapshot;
  measureFinalDelta: () => Promise<HandBackDelta>;
  dispose: () => void;
};

/** Sanitized hand-back diagnostic produced at settlement for a stopped run. */
export type HandBackReport = {
  message: string;
  fix: string;
};

/** Verified file admission recorded by `admitPlanningRead` for one call. */
export type AdmittedPlanningRead = {
  rawPath: string;
  offset: number | undefined;
  limit: number | undefined;
  segments: string[];
  canonicalPath: string;
  identity: FileIdentity;
  workspace: Workspace;
};

/** Launch-scoped planning policy configuration bound once per child. */
export type PlanningGuardBinding = {
  runId: string;
  correlation: string;
  launchCwd?: string;
  verifyLaunchFlags?: VerifyLaunchFlags;
  gitEnv?: Record<string, string>;
  enumerateDetailedFn?: typeof enumerateDetailed;
  makeWorkspacePathFromInputFn?: typeof makeWorkspacePathFromInput;
  openReadFileFn?: typeof open;
};

/** Mutable per-session planning runtime attached to `GuardToolContext`. */
export type PlanningGuardRuntime = PinnedReadiness & {
  readonly runId: string;
  readonly correlation: string;
  readonly launchCwd: string | undefined;
  readonly verifyLaunchFlags: VerifyLaunchFlags | undefined;
  readonly gitEnv: Record<string, string> | undefined;
  readonly enumerateDetailedFn: typeof enumerateDetailed;
  readonly makeWorkspacePathFromInputFn: typeof makeWorkspacePathFromInput;
  readonly openReadFileFn: typeof open;
  readonly resolveRealCwdFn: (cwd: string) => Promise<string>;
  registerRunPrompt: (run: Run) => number | undefined;
  getRunPromptOrdinal: (run: Run) => number | undefined;
  claimSettlementEmission: (run: Run) => number | undefined;
  recordAdmittedRead: (
    options: Readonly<{
      run: Run;
      toolCallId: string;
      admission: Readonly<AdmittedPlanningRead>;
    }>,
  ) => boolean;
  consumeAdmittedRead: (
    options: Readonly<{ run: Run; toolCallId: string }>,
  ) => AdmittedPlanningRead | undefined;
};

/**
 * Dependencies for binding Magpie's run guards to a pi extension.
 *
 * At most one of `readChecks`, `planning`, and `build` may be set.
 */
export type BindGuardsOptions = {
  pi: ExtensionAPI;
  session: ChildSession;
  packageDir?: string;
  readChecks?: ReadChecksFunction;
  planning?: PlanningGuardBinding;
  build?: BuildGuardBinding;
  reportError?: ReportRuntimeError;
  reportSuccess?: (message: string) => void;
  reportWarning?: (message: string) => void;
  onOneShotFailure?: () => void;
  now?: () => number;
  wallClock?: () => Date;
  clock?: GuardClock;
  createWorkspaceFn?: typeof createWorkspace;
  authorizeFn?: typeof authorize;
  captureFn?: typeof capture;
  createShellFn?: typeof createShell;
  openLedgerFn?: typeof openLedger;
  runChecksFn?: typeof runChecks;
  createBashToolFn?: CreateBashToolFunction;
  resolveRealCwdFn?: (cwd: string) => Promise<string>;
  observeSessionAbort?: SessionAbortObserver;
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
  planning?: PlanningGuardRuntime;
  build?: BuildGuardRuntime;
};

/** Options for evaluating one `tool_call` through all run guard gates. */
export type EvaluateToolCallOptions = {
  toolContext: GuardToolContext;
  event: ToolCallEvent;
  ctx: ExtensionContext;
};

/** Options for forwarding one `tool_result` to observations and shell spill. */
export type ForwardToolResultOptions = {
  toolContext: GuardToolContext;
  event: ToolResultEvent;
};

/** Result alias matching pi's `tool_call` hook return contract. */
export type GuardToolCallOutcome = ToolCallEventResult | undefined;

/** Result alias matching pi's `tool_result` hook return contract. */
export type GuardToolResultOutcome = ToolResultEventResult | undefined;
