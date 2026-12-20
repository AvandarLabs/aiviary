import { resolve } from "node:path";

/** Observed filesystem event captured from the wrapper or child process. */
export type FsEvent = {
  kind: "read" | "write";
  op: string;
  path: string;
  isLock: boolean;
  pid: number;
  role: "wrapper" | "child";
};

/** Observed child-process spawn event with caller-supplied argv and env. */
export type SpawnEvent = {
  kind: "spawn";
  op: string;
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  pid: number;
  role: "wrapper" | "child";
};

/** Observed network or fetch attempt (allowed to fake server or blocked). */
export type ConnectionEvent = {
  kind: "connection";
  op: string;
  url: string;
  target: string;
  blocked: boolean;
  redirectedToFake: boolean;
  pid: number;
  role: "wrapper" | "child";
};

/** Captured HTTP request delivered to the loopback fake Ollama server. */
export type CapturedRequest = {
  method: string;
  url: string;
  rawBody: string;
  body: unknown;
};

/** Integrity snapshot of a single filesystem entry (symlink-safe). */
export type TreeEntry =
  | { kind: "dir"; mode: number }
  | { kind: "file"; mode: number; sha256: string }
  | { kind: "symlink"; mode: number; target: string };

/** Sorted map of relative path to snapshot entry for a protected root. */
export type TreeInventory = Record<string, TreeEntry>;

/** Options for probing a launch with the test-only Node preload observer. */
export type ProbeLaunchOptions = {
  entry: string;
  args: readonly string[];
  cwd: string;
  env?: Readonly<Record<string, string | undefined>>;
  input?: string;
  pty?: boolean;
  signal?: NodeJS.Signals;
  signalAfterMs?: number;
  signalWhenChildReady?: boolean;
  signalReadyChildSuffix?: string;
  protectedRoots?: readonly string[];
  birdHome?: string;
  home?: string;
  allowedPaths?: readonly string[];
  fakeOllama?: boolean;
  fakeChatReply?: string;
  fakeModelAvailable?: boolean;
  rpcCommands?: readonly string[];
  closeStdinImmediately?: boolean;
  timeoutMs?: number;
};

/** In-memory telemetry and integrity report returned by `probeLaunch`. */
export type Probe = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  signalDelivered: boolean;
  stdout: string;
  stderr: string;
  reads: FsEvent[];
  writes: FsEvent[];
  locks: FsEvent[];
  spawns: SpawnEvent[];
  connections: ConnectionEvent[];
  blockedConnections: ConnectionEvent[];
  protectedOperations: FsEvent[];
  wrapperArgv: string[];
  childArgv: string[];
  childEnv: Record<string, string>;
  promptSections: string[];
  tools: string[];
  requests: CapturedRequest[];
  wireText: string;
  before: Record<string, TreeInventory>;
  after: Record<string, TreeInventory>;
  rpcResponses: Array<Record<string, unknown>>;
};

/** Seeded hostile workspace used to exercise ambient isolation end to end. */
export type HostileFixture = {
  root: string;
  home: string;
  birdHome: string;
  cwdSessionDir: string;
  ancestor: string;
  project: string;
  sentinel: string;
  protectedRoots: string[];
  env: Record<string, string>;
};

/** Internal handle for an ephemeral loopback fake Ollama server. */
export type FakeOllamaServer = {
  port: number;
  requests: CapturedRequest[];
  close: () => Promise<void>;
};

/** Internal path-prefix context for filtering protected filesystem events. */
export type FilterContext = {
  protectedPrefixes: readonly string[];
  allowedPrefixes: readonly string[];
  birdHomePrefixes: readonly string[];
  homePrefixes: readonly string[];
  sessionDirPrefixes: readonly string[];
  cwdPrefixes: readonly string[];
  allowCwdGitStat: boolean;
};

/** Internal summary parsed from the JSONL telemetry log. */
export type TelemetryLogSummary = {
  reads: FsEvent[];
  writes: FsEvent[];
  locks: FsEvent[];
  spawns: SpawnEvent[];
  connections: ConnectionEvent[];
  wrapperArgv: string[];
};

/** Internal options for spawning an observed child process. */
export type RunChildOptions = {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string | undefined>>;
  input?: string;
  rpcCommands?: readonly string[];
  closeStdinImmediately?: boolean;
  signal?: NodeJS.Signals;
  signalAfterMs?: number;
  signalWhenChildReady?: boolean;
  signalReadyChildSuffix?: string;
  logPath?: string;
  readyPath?: string;
  ptySignalAckPath?: string;
  timeoutMs: number;
  teardownTimeoutMs?: number;
};

/** Internal result returned by `runObservedChild`. */
export type RunChildResult = {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  signalDelivered: boolean;
  stdout: string;
  stderr: string;
  rpcResponses: Array<Record<string, unknown>>;
};

/** Encodes `cwd` using pi 1.8.0's session directory naming convention. */
export function encodePiSessionCwd(cwd: string): string {
  const resolved = resolve(cwd);
  return `--${resolved.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}
