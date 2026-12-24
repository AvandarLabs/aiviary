import type { ChildProcess } from "node:child_process";
import type { IncomingMessage, ServerResponse } from "node:http";

/** Recorded child-process spawn emitted by the test preload. */
export type CliSpawnRecord = {
  role: "wrapper" | "child";
  op: string;
  command: string;
  args: string[];
  cwd: string;
};

/** Captured HTTP request received by the fixture's loopback Ollama server. */
export type CliHttpRequest = {
  method: string;
  path: string;
  rawBody: string;
  body: unknown;
};

/** Custom HTTP response returned by an endpoint handler override. */
export type CliEndpointResponse = {
  status: number;
  headers?: Readonly<Record<string, string>>;
  body?: string | Record<string, unknown>;
  delayMs?: number;
  stream?: (response: ServerResponse) => Promise<void> | void;
};

/** Tool call descriptor serialized into OpenAI SSE delta frames. */
export type CliSseToolCall = {
  id: string;
  name: string;
  argumentsJson: string;
};

/** Options for constructing realistic OpenAI SSE chat completion frames. */
export type BuildSseChatFramesOptions = {
  model?: string;
  text?: string;
  thinking?: string;
  toolCall?: Readonly<CliSseToolCall>;
  toolCalls?: CliSseToolCall[];
  finishReason?: "stop" | "tool_calls" | "length";
  includeNullIntermediateUsage?: boolean;
  choiceUsage?: Readonly<Record<string, unknown>>;
  usage?: Readonly<Record<string, unknown>> | null;
  usagePlacement?: "final-frame" | "inline" | "omit";
  includeDone?: boolean;
};

/** Endpoint handler callback for scripted preflight or chat behavior. */
export type CliEndpointHandler = (
  request: Readonly<CliHttpRequest>,
  context: Readonly<{ sinkUrl: string; callIndex: number }>,
) =>
  | CliEndpointResponse
  | Promise<CliEndpointResponse>
  | undefined
  | Promise<undefined>;

/** Per-endpoint scripted overrides for the fixture's fake Ollama server. */
export type CliServerHandlers = {
  tags?: CliEndpointHandler;
  show?: CliEndpointHandler;
  ps?: CliEndpointHandler;
  generate?: CliEndpointHandler;
  chat?: CliEndpointHandler;
};

/** Options for creating a disposable real-CLI Magpie test fixture. */
export type CreateCliFixtureOptions = {
  /** Initial server resident mode (`"warm"` skips load; `"cold"` is empty). */
  initialResident?: "warm" | "cold";
  /** Default assistant reply text for `/v1/chat/completions`. */
  replyText?: string;
  /** Optional endpoint handler overrides applied to the loopback server. */
  handlers?: Readonly<CliServerHandlers>;
};

/** One scripted step for driving a real PTY test interaction. */
export type CliPtyStep = {
  /** Optional ANSI-stripped stderr substring to wait for before acting. */
  waitFor?: string;
  /** Optional file path to wait for before executing this step's action. */
  waitForFile?: string;
  /** Optional delay in milliseconds before executing this step's action. */
  delayMs?: number;
  /** Optional UTF-8 text or terminal key sequence to write to the PTY. */
  send?: string;
  /** Optional file mutation to perform while the PTY prompt is waiting. */
  writeFile?: Readonly<{ path: string; content: string }>;
};

/** Real-PTY runner options attached to `RunCliOptions` for terminal tests. */
export type CliPtyOptions = {
  steps: readonly CliPtyStep[];
  /** Optional slave permissions to prevent Node from reopening the PTY. */
  slaveMode?: number;
  /** Optional PTY window rows (defaults to 30). */
  rows?: number;
  /** Optional PTY window columns (defaults to 120). */
  cols?: number;
};

/** Snapshot of POSIX termios flag integers before or after a PTY run. */
export type CliTermiosFlags = {
  iflag: number;
  oflag: number;
  cflag: number;
  lflag: number;
};

/** Terminal flag restoration telemetry returned for PTY CLI runs. */
export type CliPtyTelemetry = {
  termiosBefore: CliTermiosFlags;
  termiosAfter: CliTermiosFlags;
  termiosRestored: boolean;
  stepsCompleted: number;
  scriptError?: string;
};

/** Options for one `runCli()` execution against the fixture. */
export type RunCliOptions = {
  args: readonly string[];
  input?: string;
  /** Optional scripted real-PTY interaction driving stdin/stderr on a TTY. */
  pty?: Readonly<CliPtyOptions>;
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Controlled `process.availableMemory()` return value in the preload.
   * Pass `"unavailable"` to simulate an `undefined` memory reading.
   */
  availableMemoryBytes?: number | "unavailable";
  /** When true, sockets to `127.0.0.1:11434` fail with `ECONNREFUSED`. */
  ollamaUnavailable?: boolean;
  /** Optional per-run server handler overrides. */
  handlers?: Readonly<CliServerHandlers>;
  /** Reset resident state before this run (`"warm"` or `"cold"`). */
  initialResident?: "warm" | "cold";
  /** Optional marker path causing child `magpieModelLock.ts` reads to fail. */
  failMagpieReloadMarkerPath?: string;
  /** Bounded execution timeout in milliseconds (defaults to 20000 ms). */
  timeoutMs?: number;
};

/** Result of one controlled real-CLI execution. */
export type RunCliResult = {
  code: number | undefined;
  signal: NodeJS.Signals | undefined;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  pty?: CliPtyTelemetry;
  spawns: CliSpawnRecord[];
  requests: CliHttpRequest[];
  chatRequests: CliHttpRequest[];
  unexpectedRequests: CliHttpRequest[];
  sinkHits: number;
};

/** Handle for a disposable real-CLI Magpie fixture with redirect sink. */
export type CliFixture = {
  root: string;
  project: string;
  home: string;
  birdHome: string;
  ollamaPort: number;
  sinkPort: number;
  sinkUrl: string;
  /** Runs real `birds/magpie/src/main.ts` under the remapping preload. */
  runCli: (options: Readonly<RunCliOptions>) => Promise<RunCliResult>;
  /**
   * Independent positive control proving the preload allows connections to
   * the redirect sink when a redirect is followed, then resets the counter.
   */
  verifySinkReachable: () => Promise<number>;
  /** Resets captured counters and optionally updates resident mode. */
  reset: (initialResident?: "warm" | "cold") => void;
  /** Stops both HTTP servers and deletes the disposable temporary root. */
  close: () => Promise<void>;
};

/** Parsed JSON event emitted on stdout by a Magpie RPC child session. */
export type RpcDriverEvent = Record<string, unknown>;

/** Deterministic preload barrier pausing verification waits in RPC runs. */
export type FinalVerifyBarrier = {
  enteredPath: string;
  releasePath: string;
  stage?: "post-end-acceptance" | "pre-settle-cwd";
  birdHome?: string;
  projectPath?: string;
};

/** Options for launching a managed Magpie `--mode rpc` child session. */
export type StartRpcOptions = {
  fixture: Readonly<CliFixture>;
  extraArgs?: readonly string[];
  failMagpieReloadMarkerPath?: string;
  finalVerifyBarrier?: Readonly<FinalVerifyBarrier>;
};

/** Final process exit status returned when an RPC driver closes. */
export type RpcExitResult = {
  code: number | undefined;
  stderr: string;
};

/** Handle driving one Magpie `--mode rpc` child with POSIX group teardown. */
export type RpcSessionDriver = {
  sendCommand: (
    command: Readonly<Record<string, unknown>>,
  ) => Promise<RpcDriverEvent>;
  respondToConfirm: (id: string, confirmed: boolean) => void;
  waitForEvent: (
    options: Readonly<{
      predicate: (event: Readonly<RpcDriverEvent>) => boolean;
      fromIndex?: number;
      timeoutMs?: number;
    }>,
  ) => Promise<RpcDriverEvent>;
  waitForStatus: (
    options: Readonly<{
      predicate: (text: string | undefined) => boolean;
      fromIndex?: number;
      timeoutMs?: number;
    }>,
  ) => Promise<string | undefined>;
  /** Resolves with all stderr once `text` appears `count` (default 1) times. */
  waitForStderr: (
    options: Readonly<{ text: string; count?: number; timeoutMs?: number }>,
  ) => Promise<string>;
  getEvents: () => RpcDriverEvent[];
  getStatusHistory: () => Array<string | undefined>;
  getAllStdoutLines: () => string[];
  getStderr: () => string;
  isAlive: () => boolean;
  close: () => Promise<RpcExitResult>;
};

/** Supported endpoint keys on the fixture's fake Ollama server. */
export type EndpointKey = "tags" | "show" | "ps" | "generate" | "chat";

/** OpenAI-style usage token counts computed from a chat payload. */
export type ChatUsage = {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

/** Temporary directories and preload URL created for a fixture instance. */
export type FixtureWorkspace = {
  root: string;
  project: string;
  home: string;
  birdHome: string;
  preloadHref: string;
};

/** Serialized configuration encoded into the preload `--import` query. */
export type PreloadConfig = {
  logPath: string;
  role: "wrapper" | "child";
  preloadHref: string;
  ollamaPort: number | undefined;
  sinkPort: number;
  availableMemoryMode: "bytes" | "undefined";
  availableMemoryBytes: number | undefined;
  failMagpieReloadMarkerPath?: string;
  finalVerifyBarrier?: FinalVerifyBarrier;
};

/** Mutable per-run request and resident state for the fake Ollama server. */
export type MutableServerState = {
  isLoaded: boolean;
  expiresAtMs: number;
  replyText: string;
  handlers: Readonly<CliServerHandlers>;
  requests: CliHttpRequest[];
  chatRequests: CliHttpRequest[];
  unexpectedRequests: CliHttpRequest[];
  callCounts: Record<EndpointKey, number>;
};

/** Options for spawning one Node child process with bounded timeout. */
export type SpawnProcessOptions = {
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  input: string | undefined;
  timeoutMs: number;
};

/** Normalized process exit and stdio output for one child execution. */
export type SpawnProcessOutcome = {
  code: number | undefined;
  signal: NodeJS.Signals | undefined;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  pty?: CliPtyTelemetry;
};

/** Internal runtime state bound to a live `CliFixture` instance. */
export type FixtureRuntime = {
  root: string;
  project: string;
  home: string;
  birdHome: string;
  preloadHref: string;
  defaultInitialResident: "warm" | "cold";
  defaultHandlers: Readonly<CliServerHandlers>;
  ollamaPort: number;
  sinkPort: number;
  sinkUrl: string;
  state: MutableServerState;
  getSinkHits: () => number;
  resetSinkHits: () => void;
  nextRunId: () => number;
};

/** Parameters for handling one incoming HTTP request on the fake server. */
export type OllamaRequestOptions = {
  request: IncomingMessage;
  response: ServerResponse;
  state: MutableServerState;
  sinkUrl: string;
};

/** Parameters for attaching a POSIX process-group timeout timer. */
export type ArmProcessTimeoutOptions = {
  child: ChildProcess;
  isDetached: boolean;
  timeoutMs: number;
  onTimeout: () => void;
};

/** Pending predicate waiter inside the RPC driver. */
export type RpcWaiter<TValue> = {
  predicate: (value: TValue) => boolean;
  resolve: (value: TValue) => void;
};

/** Internal mutable state for one managed Magpie RPC child process. */
export type RpcDriverState = {
  child: ChildProcess;
  isDetached: boolean;
  stdoutLines: string[];
  events: RpcDriverEvent[];
  statusHistory: Array<string | undefined>;
  responses: Map<string, RpcDriverEvent>;
  responseWaiters: Map<string, (response: RpcDriverEvent) => void>;
  eventWaiters: Array<RpcWaiter<RpcDriverEvent>>;
  statusWaiters: Array<RpcWaiter<string | undefined>>;
  stderrWaiters: Array<RpcWaiter<string>>;
  stderr: string;
  exited: boolean;
  exitCode: number | undefined;
  exitPromise: Promise<RpcExitResult>;
};
