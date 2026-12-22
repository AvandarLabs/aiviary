import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import type { Readable, Writable } from "node:stream";
import { WALL_BUDGET_MS } from "../guards/bindGuards/bindGuards.types.ts";
import type { WorkspaceScope } from "../guards/safety/safety.types.ts";
import { escapeForDisplay } from "../guards/safety/safetyConfirmHelpers.ts";
import { MAGPIE_RUNTIME_STATUS_KEY } from "../runtime/session/buildStatus.ts";
import {
  createVisibleReadTracker,
  type VisibleRead,
  type VisibleReadTracker,
} from "./citations.ts";
import {
  MAGPIE_PLAN_STATUS_KEY,
  PLAN_CORRELATION_PATTERN,
  buildPlanningChildArgvSuffix,
  parsePlanningStatusText,
} from "./readPolicy.ts";
import {
  MAX_PLANNING_RESPONSE_BYTES,
  PLAN_RUN_ID_PATTERN,
} from "./records/recordsPathHelpers.ts";
import { isWellFormedUtf16 } from "./sharedHelpers/jsonObjectHelpers.ts";

export type { VisibleRead } from "./citations.ts";

/** Max UTF-8 bytes allowed for one incoming RPC JSONL frame (4 MiB). */
export const MAX_RPC_FRAME_BYTES = 4 * 1024 * 1024;

/** Max child stderr bytes retained strictly before planning readiness (4 KiB). */
export const MAX_STARTUP_STDERR_BYTES = 4_096;

/** Max milliseconds allowed for a planning RPC child to emit readiness (5m). */
export const PLANNING_STARTUP_TIMEOUT_MS = 5 * 60_000;

/** Maximum milliseconds allowed for one planning prompt to settle (M4 1h). */
export const PLANNING_PROMPT_TIMEOUT_MS = WALL_BUDGET_MS;

/** Grace window before escalating child shutdown to `SIGTERM` (5 seconds). */
export const PLANNING_SHUTDOWN_GRACE_MS = 5_000;

/** Grace window after `SIGTERM` before escalating to `SIGKILL` (5 seconds). */
export const PLANNING_KILL_GRACE_MS = 5_000;

const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});
const _LOSSY_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: false,
  ignoreBOM: true,
});
const _ESC = String.fromCharCode(0x1b);
const _ANSI_SGR_SUFFIX_PATTERN = /^\[[0-9;]*m/;
const _CHILD_ERROR_PREFIX = "❌ magpie:";
const _CHILD_REMEDY_PREFIX = "⚠️";
const _MAX_STARTUP_REASON_CHARS = 512;
const _MAX_STARTUP_REMEDY_CHARS = 512;
const _TURN_ACTIVITY_EVENTS = new Set([
  "turn_start",
  "turn_end",
  "message_end",
  "tool_execution_start",
  "tool_execution_end",
]);
const _ALLOWED_CHILD_ENV_KEYS: readonly string[] = [
  "TERM",
  "COLORTERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "COLUMNS",
  "LINES",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "LC_MESSAGES",
  "LC_COLLATE",
  "TZ",
  "PATH",
  "SHELL",
  "USER",
  "LOGNAME",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TMP",
  "TEMP",
];
const _FORBIDDEN_DIALOG_METHODS = new Set([
  "confirm",
  "select",
  "input",
  "editor",
]);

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

type ResolvedConversationTimeouts = {
  startupTimeoutMs: number;
  promptTimeoutMs: number;
  shutdownGraceMs: number;
  killGraceMs: number;
};

type ProcessExitOutcome = {
  code: number | undefined;
  signal: NodeJS.Signals | undefined;
  spawnError: Error | undefined;
};

type ActivePromptState = {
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

type StartupState = {
  timer: NodeJS.Timeout | undefined;
  resolve: () => void;
  reject: (error: Error) => void;
};

type FrameBufferState = {
  chunks: Buffer[];
  pendingBytes: number;
};

type StartupStderrState = {
  active: boolean;
  chunks: Buffer[];
  capturedBytes: number;
  truncated: boolean;
};

type ConversationPhase = "starting" | "idle" | "prompting" | "closed";

type ConversationState = {
  readonly scope: WorkspaceScope;
  readonly runId: string;
  readonly correlation: string;
  readonly child: ConversationChildProcess;
  readonly isDetached: boolean;
  readonly timeouts: ResolvedConversationTimeouts;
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

type CreateConversationStateOptions = {
  openOptions: Readonly<OpenConversationOptions>;
  correlation: string;
  child: ConversationChildProcess;
  isDetached: boolean;
  timeouts: ResolvedConversationTimeouts;
};

/** Checks whether an unknown value is a non-null plain object. */
function _isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validates a positive safe millisecond timeout parameter. */
function _assertPositiveTimeout(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${label} must be a positive integer.`);
  }
  return value;
}

/** Validates and defaults all timeout options for `openConversation`. */
function _resolveConversationTimeouts(
  options: Readonly<OpenConversationOptions>,
): ResolvedConversationTimeouts {
  return {
    startupTimeoutMs: _assertPositiveTimeout(
      options.startupTimeoutMs ?? PLANNING_STARTUP_TIMEOUT_MS,
      "startupTimeoutMs",
    ),
    promptTimeoutMs: _assertPositiveTimeout(
      options.promptTimeoutMs ?? PLANNING_PROMPT_TIMEOUT_MS,
      "promptTimeoutMs",
    ),
    shutdownGraceMs: _assertPositiveTimeout(
      options.shutdownGraceMs ?? PLANNING_SHUTDOWN_GRACE_MS,
      "shutdownGraceMs",
    ),
    killGraceMs: _assertPositiveTimeout(
      options.killGraceMs ?? PLANNING_KILL_GRACE_MS,
      "killGraceMs",
    ),
  };
}

/** Validates required `openConversation` path, runId, and signal inputs. */
function _assertValidOpenInputs(
  options: Readonly<OpenConversationOptions>,
): void {
  if (options.signal?.aborted) {
    throw new Error("Planning conversation was cancelled before launch.");
  }
  if (
    typeof options.entry !== "string" ||
    options.entry.trim() === "" ||
    options.entry.includes("\0") ||
    !isAbsolute(options.entry)
  ) {
    throw new Error(
      "Planning conversation entry must be a clean absolute path.",
    );
  }
  if (
    !isAbsolute(options.scope.cwd) ||
    options.scope.cwd.includes("\0") ||
    !isAbsolute(options.scope.birdHome) ||
    options.scope.birdHome.includes("\0")
  ) {
    throw new Error(
      "Planning conversation scope requires canonical cwd and birdHome.",
    );
  }
  if (!PLAN_RUN_ID_PATTERN.test(options.runId)) {
    throw new Error("Planning conversation runId must be 32 lowercase hex.");
  }
}

/** Builds a sterile child env copying only safe keys plus `MAGPIE_HOME`. */
function _buildPlanningChildEnv(
  options: Readonly<{
    birdHome: string;
    sourceEnv: Readonly<Record<string, string | undefined>>;
  }>,
): Record<string, string> {
  const childEnv: Record<string, string> = {};
  _ALLOWED_CHILD_ENV_KEYS.forEach((key) => {
    const value = options.sourceEnv[key];
    if (value !== undefined) {
      childEnv[key] = value;
    }
  });
  childEnv["MAGPIE_HOME"] = options.birdHome;
  return childEnv;
}

/** Default POSIX process-group signaler ignoring `ESRCH`. */
function _defaultKillProcessGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error: unknown) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ESRCH"
    ) {
      return;
    }
    throw error;
  }
}

/** Sends `signal` to the owned POSIX process group or falls back to `kill`. */
function _signalOwnedChild(
  state: Readonly<ConversationState>,
  signal: NodeJS.Signals,
): void {
  const pid = state.child.pid;
  if (state.isDetached && pid !== undefined && pid > 0) {
    try {
      state.killProcessGroup(pid, signal);
      return;
    } catch {
      // Fall back to direct child signaling if group signaling fails.
    }
  }
  try {
    state.child.kill(signal);
  } catch {
    // Ignore errors when the process has already terminated.
  }
}

/** Detaches the caller's `AbortSignal` listener when no longer needed. */
function _detachAbortSignal(state: ConversationState): void {
  if (state.signal !== undefined && state.onAbortSignal !== undefined) {
    state.signal.removeEventListener("abort", state.onAbortSignal);
    state.onAbortSignal = undefined;
  }
}

/** Safely writes one JSONL command (`prompt` or `abort`) to child stdin. */
function _writeJsonLineSafely(
  state: Readonly<ConversationState>,
  payload: Readonly<Record<string, unknown>>,
): boolean {
  const stdin = state.child.stdin;
  if (stdin === null || stdin.destroyed || stdin.writableEnded) {
    return false;
  }
  try {
    stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  } catch {
    return false;
  }
}

/** Sends one cancellation `abort` RPC command if child stdin is open. */
function _sendAbortCommand(state: ConversationState): void {
  if (state.exitOutcome !== undefined) {
    return;
  }
  state.abortCounter += 1;
  const abortId = `plan-abort-${state.abortCounter}`;
  state.abortCommandIds.add(abortId);
  _writeJsonLineSafely(state, { id: abortId, type: "abort" });
}

/** Awaits child exit while escalating `SIGTERM` then `SIGKILL` on stall. */
async function _awaitReapWithEscalation(
  state: ConversationState,
): Promise<ProcessExitOutcome> {
  if (state.exitOutcome !== undefined) {
    _detachAbortSignal(state);
    return state.exitOutcome;
  }
  let killTimer: NodeJS.Timeout | undefined;
  const termTimer = setTimeout(() => {
    if (state.exitOutcome !== undefined) {
      return;
    }
    state.escalatedToSignal = true;
    _signalOwnedChild(state, "SIGTERM");
    killTimer = setTimeout(() => {
      if (state.exitOutcome !== undefined) {
        return;
      }
      _signalOwnedChild(state, "SIGKILL");
      state.child.stdin?.destroy();
      state.child.stdout?.destroy();
      state.child.stderr?.destroy();
    }, state.timeouts.killGraceMs);
    killTimer.unref?.();
  }, state.timeouts.shutdownGraceMs);
  termTimer.unref?.();
  try {
    return await state.exitPromise;
  } finally {
    clearTimeout(termTimer);
    if (killTimer !== undefined) {
      clearTimeout(killTimer);
    }
    _detachAbortSignal(state);
  }
}

/** Ends stdin, drains pipes, escalates SIGTERM->SIGKILL, and awaits reap. */
function _teardownAndReap(
  state: ConversationState,
  options: Readonly<{ sendAbort: boolean }>,
): Promise<ProcessExitOutcome> {
  if (options.sendAbort && state.teardownPromise === undefined) {
    _sendAbortCommand(state);
  }
  if (state.teardownPromise !== undefined) {
    return state.teardownPromise;
  }
  state.closingInitiated = true;
  if (state.startup?.timer !== undefined) {
    clearTimeout(state.startup.timer);
    state.startup.timer = undefined;
  }
  if (state.activePrompt?.timer !== undefined) {
    clearTimeout(state.activePrompt.timer);
    state.activePrompt.timer = undefined;
  }
  try {
    state.child.stdin?.end();
  } catch {
    // Ignore broken stdin pipe during teardown.
  }
  state.child.stdout?.resume();
  state.child.stderr?.resume();
  state.teardownPromise = _awaitReapWithEscalation(state);
  return state.teardownPromise;
}

/** Creates initial bounded pre-readiness stderr capture state. */
function _createInitialStartupStderrState(): StartupStderrState {
  return {
    active: true,
    chunks: [],
    capturedBytes: 0,
    truncated: false,
  };
}

/** Releases any retained pre-readiness stderr buffer bytes immediately. */
function _clearStartupStderr(state: ConversationState): void {
  state.startupStderr.active = false;
  state.startupStderr.chunks = [];
  state.startupStderr.capturedBytes = 0;
  state.startupStderr.truncated = false;
}

/** Buffers child stderr strictly before readiness up to `MAX_STARTUP_STDERR_BYTES`. */
function _recordStartupStderrChunk(
  state: ConversationState,
  chunk: Buffer,
): void {
  if (!state.startupStderr.active || chunk.byteLength === 0) {
    return;
  }
  const remaining =
    MAX_STARTUP_STDERR_BYTES - state.startupStderr.capturedBytes;
  if (remaining <= 0) {
    state.startupStderr.truncated = true;
    return;
  }
  const slice =
    chunk.byteLength <= remaining ? chunk : chunk.subarray(0, remaining);
  if (chunk.byteLength > remaining) {
    state.startupStderr.truncated = true;
  }
  state.startupStderr.chunks.push(slice);
  state.startupStderr.capturedBytes += slice.byteLength;
}

/** Decodes buffered startup stderr lossily and clears the buffer immediately. */
function _drainStartupStderr(state: ConversationState): string {
  const rawBytes =
    state.startupStderr.capturedBytes === 0
      ? Buffer.alloc(0)
      : Buffer.concat(
          state.startupStderr.chunks,
          state.startupStderr.capturedBytes,
        );
  _clearStartupStderr(state);
  return _LOSSY_UTF8_DECODER.decode(rawBytes);
}

/** Bounds an escaped startup diagnostic segment to `maxChars` code units. */
function _boundStartupText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars - 3)}...`;
}

/** Removes pure ANSI SGR color sequences while preserving non-SGR escapes. */
function _stripAnsiSgr(line: string): string {
  const parts = line.split(_ESC);
  if (parts.length === 1) {
    return line;
  }
  return parts
    .map((part, index) => {
      if (index === 0) {
        return part;
      }
      const match = _ANSI_SGR_SUFFIX_PATTERN.exec(part);
      return match === null ? `${_ESC}${part}` : part.slice(match[0].length);
    })
    .join("");
}

/** Extracts an escaped single-line M3/launcher refusal from startup stderr. */
function _extractStartupRefusalDiagnostic(
  rawStderr: string,
): string | undefined {
  if (rawStderr.trim() === "") {
    return undefined;
  }
  const lines = rawStderr.split(/\r?\n/).map(_stripAnsiSgr);
  let matchIndex = -1;
  lines.forEach((line, index) => {
    if (line.trimStart().startsWith(_CHILD_ERROR_PREFIX)) {
      matchIndex = index;
    }
  });
  if (matchIndex === -1) {
    return undefined;
  }
  const errorLine = lines[matchIndex] ?? "";
  const prefixOffset = errorLine.indexOf(_CHILD_ERROR_PREFIX);
  const rawReason = errorLine
    .slice(prefixOffset + _CHILD_ERROR_PREFIX.length)
    .trim();
  if (rawReason === "") {
    return undefined;
  }
  const escapedReason = _boundStartupText(
    escapeForDisplay(rawReason),
    _MAX_STARTUP_REASON_CHARS,
  );
  const nextLine = (lines[matchIndex + 1] ?? "").trim();
  const rawRemedy = nextLine.startsWith(_CHILD_REMEDY_PREFIX)
    ? nextLine.slice(_CHILD_REMEDY_PREFIX.length).trim()
    : "";
  if (rawRemedy === "") {
    return `Planning RPC child refused startup before readiness: ${escapedReason}`;
  }
  const escapedRemedy = _boundStartupText(
    escapeForDisplay(rawRemedy),
    _MAX_STARTUP_REMEDY_CHARS,
  );
  return `Planning RPC child refused startup before readiness: ${escapedReason} Remedy: ${escapedRemedy}`;
}

/** Reaps an early-exiting child, drains startup stderr, and rejects startup. */
function _failStartupWithStderr(
  options: Readonly<{
    state: ConversationState;
    fallbackMessage: string;
    sendAbort: boolean;
  }>,
): void {
  const { state, fallbackMessage, sendAbort } = options;
  if (state.phase !== "starting" || state.startup === undefined) {
    return;
  }
  const startup = state.startup;
  state.startup = undefined;
  state.phase = "closed";
  state.failedByOperation = true;
  void _teardownAndReap(state, { sendAbort }).finally(() => {
    const rawStderr = _drainStartupStderr(state);
    const refusal = _extractStartupRefusalDiagnostic(rawStderr);
    startup.reject(new Error(refusal ?? fallbackMessage));
  });
}

/** Tears down and reaps the child before rejecting the active operation. */
function _failConversation(
  state: ConversationState,
  error: Error,
  options: Readonly<{ sendAbort: boolean }> = { sendAbort: true },
): void {
  if (state.phase === "starting" && state.startup !== undefined) {
    const startup = state.startup;
    state.startup = undefined;
    state.phase = "closed";
    state.failedByOperation = true;
    _clearStartupStderr(state);
    void _teardownAndReap(state, options).finally(() => {
      startup.reject(error);
    });
    return;
  }
  if (state.phase === "prompting" && state.activePrompt !== undefined) {
    const activePrompt = state.activePrompt;
    state.activePrompt = undefined;
    state.phase = "closed";
    state.failedByOperation = true;
    void _teardownAndReap(state, options).finally(() => {
      activePrompt.reject(error);
    });
    return;
  }
  if (state.phase === "idle") {
    state.idleFailure ??= error;
    state.phase = "closed";
    void _teardownAndReap(state, options);
  }
}

/** Completes startup once authentic `magpie-plan` ready (ordinal 0) arrives. */
function _completeStartupIfReady(
  state: ConversationState,
  matchesReady: boolean,
): void {
  if (!matchesReady || state.startup === undefined) {
    return;
  }
  const startup = state.startup;
  if (startup.timer !== undefined) {
    clearTimeout(startup.timer);
    startup.timer = undefined;
  }
  state.startup = undefined;
  state.phase = "idle";
  _clearStartupStderr(state);
  startup.resolve();
}

/** Records one authenticated `settled` planning status on `activePrompt`. */
function _recordSettledPlanningStatus(
  activePrompt: ActivePromptState,
  promptOrdinal: number,
): void {
  if (
    activePrompt.started &&
    promptOrdinal === activePrompt.ordinal &&
    !activePrompt.settledStatusVerified &&
    activePrompt.settledStatusCount === 0
  ) {
    activePrompt.settledStatusVerified = true;
    activePrompt.settledStatusCount += 1;
    return;
  }
  activePrompt.settledStatusInvalid = true;
  activePrompt.settledStatusVerified = false;
}

/** Evaluates an authenticated `magpie-plan` `setStatus` UI request. */
function _onPlanningStatusUpdate(
  state: ConversationState,
  statusText: unknown,
): void {
  const payload = parsePlanningStatusText(statusText);
  const matchesMeta =
    payload !== undefined &&
    payload.runId === state.runId &&
    payload.correlation === state.correlation &&
    payload.cwd === state.scope.cwd;
  if (state.phase === "starting") {
    _completeStartupIfReady(
      state,
      matchesMeta && payload.phase === "ready" && payload.promptOrdinal === 0,
    );
    return;
  }
  if (payload?.phase === "ready") {
    _failConversation(
      state,
      new Error("Unexpected duplicate planning readiness status."),
    );
    return;
  }
  if (
    state.phase === "prompting" &&
    state.activePrompt !== undefined &&
    matchesMeta &&
    payload.phase === "settled"
  ) {
    _recordSettledPlanningStatus(state.activePrompt, payload.promptOrdinal);
  }
}

/** Tracks M3 `magpie-runtime` progression and fails on latched blocks. */
function _onRuntimeStatusUpdate(
  state: ConversationState,
  statusText: unknown,
): void {
  if (typeof statusText !== "string") {
    return;
  }
  if (statusText.startsWith("ready ·") || statusText.startsWith("waiting ·")) {
    state.sawRuntimeStartupStatus = true;
    return;
  }
  if (!statusText.startsWith("blocked ·")) {
    return;
  }
  if (state.phase === "starting" && !state.sawRuntimeStartupStatus) {
    state.sawRuntimeStartupStatus = true;
    return;
  }
  _failConversation(
    state,
    new Error(
      `Magpie planning runtime preflight or session blocked: ${statusText}`,
    ),
  );
}

/** Handles one `extension_ui_request` event from the RPC stream. */
function _onExtensionUiRequest(
  state: ConversationState,
  event: Readonly<Record<string, unknown>>,
): void {
  const method = event["method"];
  if (typeof method === "string" && _FORBIDDEN_DIALOG_METHODS.has(method)) {
    _failConversation(
      state,
      new Error(
        `Unexpected interactive RPC UI request (${method}) in planning mode.`,
      ),
    );
    return;
  }
  if (method !== "setStatus") {
    return;
  }
  if (event["statusKey"] === MAGPIE_RUNTIME_STATUS_KEY) {
    _onRuntimeStatusUpdate(state, event["statusText"]);
    return;
  }
  if (event["statusKey"] === MAGPIE_PLAN_STATUS_KEY) {
    _onPlanningStatusUpdate(state, event["statusText"]);
  }
}

/** Validates a correlated `prompt` RPC response for `activePrompt`. */
function _acceptPromptResponse(
  state: ConversationState,
  activePrompt: ActivePromptState,
  event: Readonly<Record<string, unknown>>,
): void {
  if (activePrompt.responseReceived) {
    _failConversation(
      state,
      new Error("Received duplicate RPC response for active planning prompt."),
    );
    return;
  }
  activePrompt.responseReceived = true;
  if (event["success"] !== true) {
    const errorMessage =
      typeof event["error"] === "string"
        ? event["error"]
        : "Prompt preflight failed.";
    _failConversation(
      state,
      new Error(`Planning prompt rejected: ${errorMessage}`),
    );
    return;
  }
  const data = event["data"];
  const disposition = _isPlainRecord(data) ? data["disposition"] : undefined;
  if (disposition !== "started") {
    _failConversation(
      state,
      new Error(
        `Planning prompt was not started (disposition=${String(disposition)}).`,
      ),
    );
    return;
  }
  activePrompt.started = true;
}

/** Validates an incoming RPC `response` line against the active prompt. */
function _onRpcResponse(
  state: ConversationState,
  event: Readonly<Record<string, unknown>>,
): void {
  const id = event["id"];
  if (
    event["command"] === "abort" &&
    typeof id === "string" &&
    state.abortCommandIds.has(id)
  ) {
    return;
  }
  if (event["command"] === "parse" && event["success"] === false) {
    _failConversation(
      state,
      new Error("Planning RPC child reported a protocol parse fault."),
    );
    return;
  }
  if (state.phase !== "prompting" || state.activePrompt === undefined) {
    _failConversation(
      state,
      new Error("Received unexpected RPC response while no prompt was active."),
    );
    return;
  }
  if (id !== state.activePrompt.commandId || event["command"] !== "prompt") {
    _failConversation(
      state,
      new Error("Received mismatched RPC command response during prompt."),
    );
    return;
  }
  _acceptPromptResponse(state, state.activePrompt, event);
}

/** Validates joined assistant text for nonblank well-formed 64 KiB bounds. */
function _validateJoinedAssistantText(textBlocks: readonly string[]): {
  text: string | undefined;
  error: string | undefined;
} {
  if (textBlocks.length === 0) {
    return {
      text: undefined,
      error: "Assistant finished without final text content.",
    };
  }
  const joined = textBlocks.join("");
  if (joined.trim().length === 0) {
    return {
      text: undefined,
      error: "Assistant finished with blank final text content.",
    };
  }
  if (!isWellFormedUtf16(joined)) {
    return {
      text: undefined,
      error: "Assistant response contained malformed Unicode.",
    };
  }
  if (Buffer.byteLength(joined, "utf8") > MAX_PLANNING_RESPONSE_BYTES) {
    return {
      text: undefined,
      error: "Assistant response exceeded 64 KiB planning limit.",
    };
  }
  return { text: joined, error: undefined };
}

/** Validates final assistant text blocks, ignoring reasoning blocks. */
function _collectStrictAssistantText(content: readonly unknown[]): {
  text: string | undefined;
  error: string | undefined;
} {
  if (
    content.some((block) => {
      return _isPlainRecord(block) && block["type"] === "toolCall";
    })
  ) {
    return { text: undefined, error: undefined };
  }
  const textBlocks: string[] = [];
  const hasMalformedText = content.some((block) => {
    if (!_isPlainRecord(block) || block["type"] !== "text") {
      return false;
    }
    if (typeof block["text"] !== "string") {
      return true;
    }
    textBlocks.push(block["text"]);
    return false;
  });
  if (hasMalformedText) {
    return {
      text: undefined,
      error: "Assistant message_end contained malformed text block.",
    };
  }
  return _validateJoinedAssistantText(textBlocks);
}

/** Extracts final assistant text from a `message_end` event with `stop`. */
function _extractFinalAssistantCandidate(
  message: Readonly<Record<string, unknown>>,
): { text: string | undefined; error: string | undefined } {
  if (
    message["stopReason"] !== "stop" ||
    message["errorMessage"] !== undefined
  ) {
    return { text: undefined, error: undefined };
  }
  const content = message["content"];
  if (!Array.isArray(content)) {
    return {
      text: undefined,
      error: "Assistant message_end had malformed content.",
    };
  }
  return _collectStrictAssistantText(content);
}

/** Invalidates a premature `settled` status if more turn work arrives. */
function _invalidatePrematureSettledStatus(
  activePrompt: ActivePromptState,
): void {
  if (activePrompt.settledStatusVerified) {
    activePrompt.settledStatusInvalid = true;
    activePrompt.settledStatusVerified = false;
  }
}

/** Resets candidate text if a `turn_end` bore tools or non-stop assistant. */
function _onPromptTurnEnd(
  activePrompt: ActivePromptState,
  event: Readonly<Record<string, unknown>>,
): void {
  const toolResults = event["toolResults"];
  const message = event["message"];
  const hasToolResults = Array.isArray(toolResults) && toolResults.length > 0;
  const isNonStopAssistant =
    _isPlainRecord(message) &&
    message["role"] === "assistant" &&
    message["stopReason"] !== "stop";
  if (hasToolResults || isNonStopAssistant) {
    activePrompt.candidateText = undefined;
    activePrompt.candidateError = undefined;
  }
}

/** Processes assistant `message_end` and resets candidates on turns/tools. */
function _onPromptTurnOrMessageEvent(
  activePrompt: ActivePromptState,
  event: Readonly<Record<string, unknown>>,
): void {
  const eventType = event["type"];
  if (typeof eventType !== "string" || !_TURN_ACTIVITY_EVENTS.has(eventType)) {
    return;
  }
  _invalidatePrematureSettledStatus(activePrompt);
  if (eventType === "turn_start") {
    activePrompt.candidateText = undefined;
    activePrompt.candidateError = undefined;
    return;
  }
  if (eventType === "turn_end") {
    _onPromptTurnEnd(activePrompt, event);
    return;
  }
  if (eventType === "message_end") {
    const message = event["message"];
    if (!_isPlainRecord(message) || message["role"] !== "assistant") {
      return;
    }
    const extracted = _extractFinalAssistantCandidate(message);
    activePrompt.candidateText = extracted.text;
    activePrompt.candidateError = extracted.error;
    return;
  }
  if (eventType === "tool_execution_start") {
    activePrompt.candidateText = undefined;
    activePrompt.candidateError = undefined;
    activePrompt.readTracker.recordToolExecutionStart(event);
    return;
  }
  activePrompt.readTracker.recordToolExecutionEnd(event);
}

/** Finds the first settlement precondition violation or returns undefined. */
function _findSettlementFailureReason(
  activePrompt: Readonly<ActivePromptState>,
  event: Readonly<Record<string, unknown>>,
): string | undefined {
  if (!activePrompt.started) {
    return "Prompt settled before receiving started disposition.";
  }
  if (event["aborted"] !== false) {
    return "Planning prompt settlement was aborted.";
  }
  if (
    !activePrompt.settledStatusVerified ||
    activePrompt.settledStatusInvalid ||
    activePrompt.settledStatusCount !== 1
  ) {
    return `Planning prompt ${activePrompt.ordinal} settled without matching clean magpie-plan status.`;
  }
  if (
    activePrompt.candidateError !== undefined ||
    activePrompt.candidateText === undefined
  ) {
    return (
      activePrompt.candidateError ??
      "Planning prompt settled without a final stop assistant text response."
    );
  }
  return undefined;
}

/** Validates complete authenticated settlement on `agent_settled`. */
function _onAgentSettled(
  state: ConversationState,
  event: Readonly<Record<string, unknown>>,
): void {
  if (state.phase !== "prompting" || state.activePrompt === undefined) {
    _failConversation(
      state,
      new Error("Received unexpected agent_settled without an active prompt."),
    );
    return;
  }
  const activePrompt = state.activePrompt;
  const failureReason = _findSettlementFailureReason(activePrompt, event);
  if (failureReason !== undefined || activePrompt.candidateText === undefined) {
    _failConversation(
      state,
      new Error(failureReason ?? "Incomplete planning prompt settlement."),
    );
    return;
  }
  if (activePrompt.timer !== undefined) {
    clearTimeout(activePrompt.timer);
    activePrompt.timer = undefined;
  }
  const finalText = activePrompt.candidateText;
  const finalReads = activePrompt.readTracker.getReads();
  state.activePrompt = undefined;
  state.phase = "idle";
  activePrompt.resolve({ text: finalText, reads: finalReads });
}

/** Dispatches one parsed RPC JSON object to the state machine. */
function _dispatchRpcEvent(
  state: ConversationState,
  event: Readonly<Record<string, unknown>>,
): void {
  if (state.phase === "closed") {
    return;
  }
  const eventType = event["type"];
  if (eventType === "extension_error") {
    const message =
      typeof event["error"] === "string"
        ? event["error"]
        : "Extension failed inside planning child.";
    _failConversation(state, new Error(`Planning extension error: ${message}`));
    return;
  }
  if (eventType === "extension_ui_request") {
    _onExtensionUiRequest(state, event);
    return;
  }
  if (eventType === "response") {
    _onRpcResponse(state, event);
    return;
  }
  if (eventType === "agent_settled") {
    _onAgentSettled(state, event);
    return;
  }
  if (
    state.phase === "prompting" &&
    state.activePrompt !== undefined &&
    state.activePrompt.started
  ) {
    _onPromptTurnOrMessageEvent(state.activePrompt, event);
  }
}

/** Decodes one byte-bounded frame buffer as strict UTF-8 JSON object. */
function _processFrameBuffer(
  state: ConversationState,
  rawFrame: Buffer,
): boolean {
  const trimmedFrame =
    rawFrame.byteLength > 0 && rawFrame[rawFrame.byteLength - 1] === 0x0d
      ? rawFrame.subarray(0, rawFrame.byteLength - 1)
      : rawFrame;
  if (trimmedFrame.byteLength > MAX_RPC_FRAME_BYTES) {
    _failConversation(
      state,
      new Error("Planning RPC JSONL frame exceeded 4 MiB byte limit."),
    );
    return false;
  }
  if (trimmedFrame.byteLength === 0) {
    return true;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(_STRICT_UTF8_DECODER.decode(trimmedFrame));
  } catch (error: unknown) {
    _failConversation(
      state,
      new Error(
        "Planning RPC stream emitted invalid UTF-8 or malformed JSON.",
        {
          cause: error,
        },
      ),
    );
    return false;
  }
  if (!_isPlainRecord(parsed)) {
    _failConversation(
      state,
      new Error("Planning RPC stream emitted a non-object JSONL frame."),
    );
    return false;
  }
  _dispatchRpcEvent(state, parsed);
  return state.phase !== "closed";
}

/** Appends or flushes one bounded piece against the 4 MiB pre-parse cap. */
function _takeBoundedFrameOrFail(
  state: ConversationState,
  piece: Buffer,
  isCompleteLine: boolean,
): Buffer | undefined {
  const nextBytes = state.frameBuffer.pendingBytes + piece.byteLength;
  if (nextBytes > MAX_RPC_FRAME_BYTES + 1) {
    state.frameBuffer.chunks = [];
    state.frameBuffer.pendingBytes = 0;
    _failConversation(
      state,
      new Error("Planning RPC JSONL frame exceeded 4 MiB byte limit."),
    );
    return undefined;
  }
  if (!isCompleteLine) {
    state.frameBuffer.chunks.push(piece);
    state.frameBuffer.pendingBytes = nextBytes;
    return undefined;
  }
  const combined =
    state.frameBuffer.chunks.length === 0
      ? piece
      : Buffer.concat([...state.frameBuffer.chunks, piece], nextBytes);
  state.frameBuffer.chunks = [];
  state.frameBuffer.pendingBytes = 0;
  return combined;
}

/** Consumes one incoming stdout `Buffer` chunk with pre-parse 4 MiB cap. */
function _consumeStdoutChunk(state: ConversationState, chunk: Buffer): void {
  let offset = 0;
  while (state.phase !== "closed" && offset < chunk.byteLength) {
    const newlineIndex = chunk.indexOf(0x0a, offset);
    if (newlineIndex === -1) {
      _takeBoundedFrameOrFail(state, chunk.subarray(offset), false);
      return;
    }
    const frame = _takeBoundedFrameOrFail(
      state,
      chunk.subarray(offset, newlineIndex),
      true,
    );
    if (frame === undefined || !_processFrameBuffer(state, frame)) {
      return;
    }
    offset = newlineIndex + 1;
  }
}

/** Flushes trailing buffered bytes on stdout EOF and detects unexpected EOF. */
function _onStdoutEnd(state: ConversationState): void {
  if (state.phase === "closed") {
    return;
  }
  if (state.frameBuffer.pendingBytes > 0) {
    const trailing = Buffer.concat(
      state.frameBuffer.chunks,
      state.frameBuffer.pendingBytes,
    );
    state.frameBuffer.chunks = [];
    state.frameBuffer.pendingBytes = 0;
    if (!_processFrameBuffer(state, trailing)) {
      return;
    }
  }
  if (!state.closingInitiated) {
    if (state.phase === "starting") {
      _failStartupWithStderr({
        state,
        fallbackMessage:
          "Planning RPC child closed stdout before emitting planning readiness.",
        sendAbort: false,
      });
      return;
    }
    _failConversation(
      state,
      new Error(
        "Planning RPC child closed stdout unexpectedly before settlement.",
      ),
      { sendAbort: false },
    );
  }
}

/** Records terminal child exit or spawn error and fails active operations. */
function _onChildExitOutcome(
  options: Readonly<{
    state: ConversationState;
    outcome: ProcessExitOutcome;
    resolveExit: (outcome: ProcessExitOutcome) => void;
  }>,
): void {
  const { state, outcome, resolveExit } = options;
  if (state.exitOutcome !== undefined) {
    return;
  }
  state.exitOutcome = outcome;
  resolveExit(outcome);
  if (outcome.spawnError !== undefined) {
    _failConversation(
      state,
      new Error(
        `Planning RPC child process error: ${outcome.spawnError.message}`,
        { cause: outcome.spawnError },
      ),
      { sendAbort: false },
    );
    return;
  }
  if (!state.closingInitiated) {
    const fallbackMessage = `Planning RPC child exited unexpectedly before readiness or settlement (code=${String(outcome.code)}, signal=${String(outcome.signal)}).`;
    if (state.phase === "starting") {
      _failStartupWithStderr({
        state,
        fallbackMessage,
        sendAbort: false,
      });
      return;
    }
    _failConversation(state, new Error(fallbackMessage), { sendAbort: false });
  }
}

/** Fails closed on unexpected child stdio stream errors outside shutdown. */
function _onChildStreamError(
  options: Readonly<{
    state: ConversationState;
    streamName: "stdout" | "stderr";
    rawError: unknown;
  }>,
): void {
  const { state, streamName, rawError } = options;
  if (state.closingInitiated || state.phase === "closed") {
    return;
  }
  const streamError =
    rawError instanceof Error ? rawError : new Error(String(rawError));
  _failConversation(
    state,
    new Error(
      `Planning RPC child ${streamName} stream error: ${streamError.message}`,
      { cause: streamError },
    ),
  );
}

/** Attaches stdin/stdout/stderr listeners with safe draining and faults. */
function _attachStdioListeners(state: ConversationState): void {
  state.child.stdin?.on("error", () => {});
  state.child.stderr?.on("data", (chunk: Buffer | string) => {
    const buffer =
      typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    _recordStartupStderrChunk(state, buffer);
  });
  state.child.stderr?.on("error", (rawError) => {
    _onChildStreamError({ state, streamName: "stderr", rawError });
  });
  state.child.stdout?.on("data", (chunk: Buffer | string) => {
    const buffer =
      typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    _consumeStdoutChunk(state, buffer);
  });
  state.child.stdout?.on("end", () => {
    _onStdoutEnd(state);
  });
  state.child.stdout?.on("error", (rawError) => {
    _onChildStreamError({ state, streamName: "stdout", rawError });
  });
}

/** Attaches stdout JSONL framing, stderr draining, and exit/error listeners. */
function _attachProcessListeners(
  state: ConversationState,
  resolveExit: (outcome: ProcessExitOutcome) => void,
): void {
  _attachStdioListeners(state);
  state.child.once("error", (rawError) => {
    const spawnError =
      rawError instanceof Error ? rawError : new Error(String(rawError));
    _onChildExitOutcome({
      state,
      outcome: { code: undefined, signal: undefined, spawnError },
      resolveExit,
    });
  });
  state.child.once("close", (rawCode, rawSignal) => {
    const code = typeof rawCode === "number" ? rawCode : undefined;
    const signal =
      typeof rawSignal === "string" ? (rawSignal as NodeJS.Signals) : undefined;
    _onChildExitOutcome({
      state,
      outcome: { code, signal, spawnError: undefined },
      resolveExit,
    });
  });
}

/** Checks preconditions before sending a serial prompt on `state`. */
function _validatePromptPreconditions(
  state: ConversationState,
  message: string,
): Error | undefined {
  if (
    typeof message !== "string" ||
    message.trim().length === 0 ||
    !isWellFormedUtf16(message)
  ) {
    return new Error("Planning prompt message must be nonblank valid Unicode.");
  }
  if (state.idleFailure !== undefined) {
    return state.idleFailure;
  }
  if (state.phase === "prompting") {
    return new Error(
      "Planning conversation allows only one active prompt at a time.",
    );
  }
  if (state.phase !== "idle") {
    return new Error(
      "Planning conversation is closed and cannot accept prompts.",
    );
  }
  if (state.signal?.aborted) {
    const cancelError = new Error("Planning conversation was cancelled.");
    _failConversation(state, cancelError);
    return cancelError;
  }
  return undefined;
}

type CreateActivePromptStateOptions = {
  state: ConversationState;
  ordinal: number;
  commandId: string;
  resolve: (result: ConversationPromptResult) => void;
  reject: (error: Error) => void;
};

/** Creates fresh per-prompt mutable tracking state with armed timeout. */
function _createActivePromptState(
  options: Readonly<CreateActivePromptStateOptions>,
): ActivePromptState {
  const timer = setTimeout(() => {
    _failConversation(
      options.state,
      new Error(
        `Planning prompt ${options.ordinal} timed out after ${options.state.timeouts.promptTimeoutMs} ms.`,
      ),
    );
  }, options.state.timeouts.promptTimeoutMs);
  timer.unref?.();
  return {
    ordinal: options.ordinal,
    commandId: options.commandId,
    responseReceived: false,
    started: false,
    candidateText: undefined,
    candidateError: undefined,
    settledStatusVerified: false,
    settledStatusInvalid: false,
    settledStatusCount: 0,
    readTracker: createVisibleReadTracker(),
    timer,
    resolve: options.resolve,
    reject: options.reject,
  };
}

/** Sends one serial planning prompt and awaits authenticated settlement. */
async function _sendPlanningPrompt(
  state: ConversationState,
  message: string,
): Promise<ConversationPromptResult> {
  const preError = _validatePromptPreconditions(state, message);
  if (preError !== undefined) {
    if (state.teardownPromise !== undefined) {
      await state.teardownPromise;
    }
    throw preError;
  }
  state.promptOrdinal += 1;
  const ordinal = state.promptOrdinal;
  const commandId = `plan-prompt-${ordinal}`;
  return new Promise<ConversationPromptResult>((resolve, reject) => {
    state.activePrompt = _createActivePromptState({
      state,
      ordinal,
      commandId,
      resolve,
      reject,
    });
    state.phase = "prompting";
    if (
      !_writeJsonLineSafely(state, { id: commandId, type: "prompt", message })
    ) {
      _failConversation(
        state,
        new Error("Failed to write prompt to planning RPC child stdin."),
        { sendAbort: false },
      );
    }
  });
}

/** Closes the planning RPC conversation idempotently and rejects bad exits. */
function _closePlanningConversation(state: ConversationState): Promise<void> {
  if (state.closePromise !== undefined) {
    return state.closePromise;
  }
  state.closePromise = (async (): Promise<void> => {
    if (state.phase === "prompting" && state.activePrompt !== undefined) {
      const activePrompt = state.activePrompt;
      state.activePrompt = undefined;
      state.phase = "closed";
      state.failedByOperation = true;
      await _teardownAndReap(state, { sendAbort: true });
      activePrompt.reject(
        new Error("Planning conversation closed before prompt settled."),
      );
      return;
    }
    if (state.failedByOperation) {
      await _teardownAndReap(state, { sendAbort: false });
      return;
    }
    if (state.idleFailure !== undefined) {
      await _teardownAndReap(state, { sendAbort: true });
      throw state.idleFailure;
    }
    state.phase = "closed";
    const outcome = await _teardownAndReap(state, { sendAbort: false });
    if (outcome.spawnError !== undefined) {
      throw new Error("Planning RPC child process errored during shutdown.", {
        cause: outcome.spawnError,
      });
    }
    if (
      state.escalatedToSignal ||
      outcome.signal !== undefined ||
      outcome.code !== 0
    ) {
      throw new Error(
        `Planning RPC child exited abnormally (code=${String(outcome.code)}, signal=${String(outcome.signal)}).`,
      );
    }
  })();
  return state.closePromise;
}

/** Creates initial mutable `ConversationState` for a newly spawned child. */
function _createConversationState(
  options: Readonly<CreateConversationStateOptions>,
): {
  state: ConversationState;
  resolveExit: (outcome: ProcessExitOutcome) => void;
} {
  let resolveExit!: (outcome: ProcessExitOutcome) => void;
  const exitPromise = new Promise<ProcessExitOutcome>((resolve) => {
    resolveExit = resolve;
  });
  const state: ConversationState = {
    scope: options.openOptions.scope,
    runId: options.openOptions.runId,
    correlation: options.correlation,
    child: options.child,
    isDetached: options.isDetached,
    timeouts: options.timeouts,
    signal: options.openOptions.signal,
    killProcessGroup:
      options.openOptions.killProcessGroup ?? _defaultKillProcessGroup,
    abortCommandIds: new Set(),
    frameBuffer: { chunks: [], pendingBytes: 0 },
    startupStderr: _createInitialStartupStderrState(),
    exitPromise,
    phase: "starting",
    sawRuntimeStartupStatus: false,
    promptOrdinal: 0,
    abortCounter: 0,
    startup: undefined,
    activePrompt: undefined,
    exitOutcome: undefined,
    teardownPromise: undefined,
    closePromise: undefined,
    closingInitiated: false,
    escalatedToSignal: false,
    failedByOperation: false,
    idleFailure: undefined,
    onAbortSignal: undefined,
  };
  return { state, resolveExit };
}

/** Arms startup timeout and abort listener, returning the readiness promise. */
function _armStartupAndSignal(
  state: ConversationState,
  startupTimeoutMs: number,
): Promise<void> {
  const readyPromise = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      _failConversation(
        state,
        new Error(
          `Planning RPC child timed out waiting for readiness after ${startupTimeoutMs} ms.`,
        ),
      );
    }, startupTimeoutMs);
    timer.unref?.();
    state.startup = { timer, resolve, reject };
  });
  if (state.signal !== undefined) {
    const onAbort = (): void => {
      _failConversation(
        state,
        new Error("Planning conversation was cancelled."),
      );
    };
    state.onAbortSignal = onAbort;
    state.signal.addEventListener("abort", onAbort, { once: true });
  }
  return readyPromise;
}

/** Spawns the isolated Magpie planning RPC child process with fixed argv. */
function _spawnPlanningChildProcess(
  options: Readonly<{
    openOptions: Readonly<OpenConversationOptions>;
    correlation: string;
    isDetached: boolean;
  }>,
): ConversationChildProcess {
  const { openOptions, correlation, isDetached } = options;
  const args = [
    openOptions.entry,
    ...buildPlanningChildArgvSuffix({ runId: openOptions.runId, correlation }),
  ];
  const spawnOptions: ConversationSpawnOptions = {
    cwd: openOptions.scope.cwd,
    env: _buildPlanningChildEnv({
      birdHome: openOptions.scope.birdHome,
      sourceEnv: openOptions.env ?? process.env,
    }),
    detached: isDetached,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  };
  const spawnFn: ConversationSpawnFn =
    openOptions.spawnProcess ??
    ((command, spawnArgs, spawnOpts) => {
      return spawn(command, [...spawnArgs], spawnOpts);
    });
  return spawnFn(process.execPath, args, spawnOptions);
}

/**
 * Spawns one isolated Magpie planning RPC child with Task 5's fixed argv
 * suffix, fresh correlation nonce, canonical cwd/home, private pipes, and
 * dedicated POSIX process group, waiting for authentic `magpie-plan` readiness
 * before returning a serial `Conversation` handle.
 */
export async function openConversation(
  options: Readonly<OpenConversationOptions>,
): Promise<Conversation> {
  _assertValidOpenInputs(options);
  const timeouts = _resolveConversationTimeouts(options);
  const correlation =
    options.generateCorrelation?.() ?? randomBytes(16).toString("hex");
  if (!PLAN_CORRELATION_PATTERN.test(correlation)) {
    throw new Error("Generated planning correlation nonce is invalid.");
  }
  const isDetached = process.platform !== "win32";
  const child = _spawnPlanningChildProcess({
    openOptions: options,
    correlation,
    isDetached,
  });
  const { state, resolveExit } = _createConversationState({
    openOptions: options,
    correlation,
    child,
    isDetached,
    timeouts,
  });
  const readyPromise = _armStartupAndSignal(state, timeouts.startupTimeoutMs);
  _attachProcessListeners(state, resolveExit);
  await readyPromise;
  return {
    prompt: (message: string) => {
      return _sendPlanningPrompt(state, message);
    },
    close: () => {
      return _closePlanningConversation(state);
    },
  };
}
