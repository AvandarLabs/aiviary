import type { Readable, Writable } from "node:stream";

/**
 * How one workflow listens to its guarded child.
 *
 * `onEvent` receives every parsed stdout object while the child is open.
 * `onFailure` runs once, after the child has exited, when the child failed or
 * was cancelled. An ordinary shutdown does not call it.
 */
export type RpcChildHooks = Readonly<{
  label: "planning" | "build";
  onEvent: (event: Readonly<Record<string, unknown>>) => void;
  onFailure: (error: Error) => void;
}>;

/** Words one workflow uses in child errors and RPC command IDs. */
export type RpcChildWording = {
  title: string;
  commandIdPrefix: string;
};

/** Exact spawn options passed when launching a guarded RPC child. */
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

/** Validated millisecond timeout limits for one guarded RPC child. */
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

/** Bounded stdout JSONL framing buffer state. */
export type FrameBufferState = {
  chunks: Buffer[];
  pendingBytes: number;
};

/** Bounded pre-readiness child stderr capture state. */
export type StartupStderrState = {
  isActive: boolean;
  chunks: Buffer[];
  capturedBytes: number;
  isTruncated: boolean;
};

/** Lifecycle phase of one guarded RPC child. */
export type ConversationPhase = "starting" | "idle" | "prompting" | "closed";

/**
 * Mutable process state of one guarded RPC child.
 *
 * The owning workflow moves `phase` between `starting`, `idle`, and
 * `prompting`. Only `teardownAndReap` moves it to `closed`, whether the child
 * failed or is shut down normally.
 */
export type RpcChildState = {
  readonly hooks: RpcChildHooks;
  readonly child: ConversationChildProcess;
  readonly isDetached: boolean;
  readonly timeouts: ConversationTimeouts;
  readonly signal: AbortSignal | undefined;
  readonly killProcessGroup: (pid: number, signal: NodeJS.Signals) => void;
  readonly abortCommandIds: Set<string>;
  readonly frameBuffer: FrameBufferState;
  readonly startupStderr: StartupStderrState;
  readonly exitPromise: Promise<ProcessExitOutcome>;
  readonly resolveExit: (outcome: ProcessExitOutcome) => void;
  phase: ConversationPhase;
  abortCounter: number;
  deadlineTimer: NodeJS.Timeout | undefined;
  exitOutcome: ProcessExitOutcome | undefined;
  teardownPromise: Promise<ProcessExitOutcome> | undefined;
  closingInitiated: boolean;
  escalatedToSignal: boolean;
  failedByOperation: boolean;
  idleFailure: Error | undefined;
  onAbortSignal: (() => void) | undefined;
};
