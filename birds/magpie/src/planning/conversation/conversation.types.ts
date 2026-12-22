import type { Readable, Writable } from "node:stream";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type {
  VisibleRead,
  VisibleReadTracker,
} from "../citations/citations.types.ts";

/** Authenticated assistant text and correlated stock `read` observations. */
export type ConversationPromptResult = {
  text: string;
  reads: VisibleRead[];
};

/** One guarded planning RPC conversation for serial prompts and close. */
export type Conversation = {
  prompt: (message: string) => Promise<ConversationPromptResult>;
  close: () => Promise<void>;
};

/** Exact spawn options passed when launching the planning RPC child. */
export type ConversationSpawnOptions = {
  cwd: string;
  env: Record<string, string>;
  detached: boolean;
  shell: false;
  stdio: ["pipe", "pipe", "pipe"];
};

/** Minimal child-process handle satisfied by `node:child_process` and mocks. */
export type ConversationChildProcess = {
  pid?: number;
  stdin: Writable | null;
  stdout: Readable | null;
  stderr: Readable | null;
  kill: (signal?: NodeJS.Signals | number) => boolean;
  once: (event: string, listener: (...args: unknown[]) => void) => unknown;
};

/** Injectable process spawner defaulting to `node:child_process.spawn`. */
export type ConversationSpawnFn = (
  command: string,
  args: readonly string[],
  options: Readonly<ConversationSpawnOptions>,
) => ConversationChildProcess;

/** Options for opening one read-only guarded Magpie planning conversation. */
export type OpenConversationOptions = {
  entry: string;
  scope: WorkspaceScope;
  runId: string;
  signal?: AbortSignal;
  startupTimeoutMs?: number;
  promptTimeoutMs?: number;
  shutdownGraceMs?: number;
  killGraceMs?: number;
  env?: Readonly<Record<string, string | undefined>>;
  generateCorrelation?: () => string;
  spawnProcess?: ConversationSpawnFn;
  killProcessGroup?: (pid: number, signal: NodeJS.Signals) => void;
};

/** Validated millisecond timeout limits for one planning RPC conversation. */
export type ConversationTimeouts = {
  startupTimeoutMs: number;
  promptTimeoutMs: number;
  shutdownGraceMs: number;
  killGraceMs: number;
};

/** Terminal exit or spawn-error outcome observed for the RPC child process. */
export type ProcessExitOutcome = {
  code: number | undefined;
  signal: string | undefined;
  spawnError: Error | undefined;
};

/** Mutable per-prompt correlation and settlement tracking state. */
export type ActivePromptState = {
  ordinal: number;
  commandId: string;
  responseReceived: boolean;
  started: boolean;
  candidateText: string | undefined;
  candidateError: string | undefined;
  settledStatusVerified: boolean;
  settledStatusInvalid: boolean;
  settledStatusCount: number;
  readTracker: VisibleReadTracker;
  timer: NodeJS.Timeout | undefined;
  resolve: (result: ConversationPromptResult) => void;
  reject: (error: Error) => void;
};

/** Pending startup readiness promise and timer state. */
export type StartupState = {
  timer: NodeJS.Timeout | undefined;
  resolve: () => void;
  reject: (error: Error) => void;
};

/** Bounded stdout JSONL framing buffer state. */
export type FrameBufferState = {
  chunks: Buffer[];
  pendingBytes: number;
};

/** Bounded pre-readiness child stderr capture state. */
export type StartupStderrState = {
  active: boolean;
  chunks: Buffer[];
  capturedBytes: number;
  truncated: boolean;
};

/** Lifecycle phase of one planning RPC conversation. */
export type ConversationPhase = "starting" | "idle" | "prompting" | "closed";

/** Full mutable state machine for one guarded planning RPC child session. */
export type ConversationState = {
  readonly scope: WorkspaceScope;
  readonly runId: string;
  readonly correlation: string;
  readonly child: ConversationChildProcess;
  readonly isDetached: boolean;
  readonly timeouts: ConversationTimeouts;
  readonly signal: AbortSignal | undefined;
  readonly killProcessGroup: (pid: number, signal: NodeJS.Signals) => void;
  readonly abortCommandIds: Set<string>;
  readonly frameBuffer: FrameBufferState;
  readonly startupStderr: StartupStderrState;
  readonly exitPromise: Promise<ProcessExitOutcome>;
  phase: ConversationPhase;
  sawRuntimeStartupStatus: boolean;
  promptOrdinal: number;
  abortCounter: number;
  startup: StartupState | undefined;
  activePrompt: ActivePromptState | undefined;
  exitOutcome: ProcessExitOutcome | undefined;
  teardownPromise: Promise<ProcessExitOutcome> | undefined;
  closePromise: Promise<void> | undefined;
  closingInitiated: boolean;
  escalatedToSignal: boolean;
  failedByOperation: boolean;
  idleFailure: Error | undefined;
  onAbortSignal: (() => void) | undefined;
};
