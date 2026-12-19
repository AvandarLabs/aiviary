import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { chmod, lstat, mkdtemp, open, realpath, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { Arm } from "../barePi/barePi.ts";
import { sha256Hex } from "../baseline/baseline.ts";
import {
  ATTEMPT_SCHEMA,
  EVIDENCE_SCHEMA_VERSION,
  GRADE_SCHEMA,
  REASON_CODE_SCHEMA,
} from "../evidence/schemas.ts";
import type {
  Attempt,
  Execution,
  Grade,
  ObservedCount,
  ReasonCode,
} from "../evidence/schemas.ts";
import {
  INNER_EVAL_NAME,
  INNER_FIXTURE_IDS,
  loadFixture,
  stagePublicFixture,
} from "../fixtures/fixtures.ts";
import type { Fixture, InnerFixtureId } from "../fixtures/fixtures.ts";
import {
  snapshotFixture,
  SNAPSHOT_DIR_NAME,
} from "../innerGrade/innerGrade.ts";
import {
  ARM_SCHEMA,
  SCHEDULE_MODEL,
  SLOT_SCHEMA,
} from "../schedule/schedule.ts";
import type { Slot } from "../schedule/schedule.ts";
import {
  buildDefaultHostToolPath,
  resolveDockerHost,
  resolveUvPythonInstallDir,
} from "../supervisor/docker.ts";
import { runSlot } from "../supervisor/supervisor.ts";
import type {
  RunSlotOptions,
  RunSlotResult,
} from "../supervisor/supervisor.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const SMEVALS_PIN = "smevals@0.2.0" as const;
const DEFAULT_GRADER_NAME = "default" as const;
const DEFAULT_CAMPAIGN_ID = "run-inner00" as const;
const DEFAULT_CONFIG_ID = "0".repeat(64);
const CONTROL_SOCKET_ENV = "MAGPIE_INNER_CONTROL_SOCKET" as const;
const CONTROL_TOKEN_ENV = "MAGPIE_INNER_CONTROL_TOKEN" as const;
const CONTROL_RUNS_ENV = "MAGPIE_INNER_RUNS_DIR" as const;
const GRADER_IMAGE_ENV = "MAGPIE_INNER_GRADER_IMAGE" as const;
const STAGED_NODE_ENV = "MAGPIE_STAGED_NODE" as const;
const MAX_CONTROL_MSG_BYTES = 2 * 1024 * 1024;
const DEFAULT_CLI_TIMEOUT_MS = 900_000;

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

/** Process invocation contract passed to native `uvx smevals` runners. */
export type NativeProcessInvocation = {
  command: string;
  argv: string[];
  cwd: string;
  env: Record<string, string>;
  signal?: AbortSignal;
};

/** Result of executing one native `uvx smevals` command. */
export type NativeProcessResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
};

/** Injectable native CLI runner (defaults to spawning `uvx`). */
export type NativeProcessRunner = (
  invocation: Readonly<NativeProcessInvocation>,
) => Promise<NativeProcessResult>;

/** Allowlisted numeric counts extracted from `smevals report`. */
export type SmevalsReportCounts = {
  graded: number;
  failed: number;
  ungraded: number;
  stale: number;
};

/** Options for building `uvx --offline smevals@0.2.0 run` argv. */
export type BuildSmevalsRunArgvOptions = {
  evalDir: string;
  arm: Arm;
  task: InnerFixtureId;
  runsDir: string;
};

/** Options for building sterile tooling environment for native `smevals`. */
export type BuildSmevalsToolEnvOptions = {
  emptyHome: string;
  uvCacheDir: string;
  uvPythonInstallDir?: string;
  uvToolDir?: string;
  path?: string;
  dockerHost?: string;
  controlSocket?: string;
  controlToken?: string;
  runsDir?: string;
  graderImageDigest?: string;
  stagedNode?: string;
};

/** Options accepted by `runInnerRunner`. */
export type RunInnerRunnerOptions = {
  argv?: readonly string[];
  env?: Readonly<Record<string, string | undefined>>;
  repoRoot?: string;
  writeStdout?: (text: string) => void;
};

/** Options accepted by `runInner`. */
export type RunInnerOptions = {
  slot: Readonly<Slot>;
  runs: string;
  campaignId?: string;
  configId?: string;
  attemptGroup?: number;
  actualOrder?: number;
  repoRoot?: string;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  uvToolDir?: string;
  toolPath?: string;
  dockerHost?: string;
  graderImageDigest?: string;
  stagedNode?: string;
  containerId?: string;
  containerWorkDir?: string;
  syncFixtureToContainer?: (
    context: Readonly<{
      fixture: Readonly<Fixture>;
      stagedHostDir: string;
      containerId: string;
    }>,
  ) => Promise<void>;
  slotOptions?: Partial<RunSlotOptions>;
  executeSlot?: (
    context: Readonly<{ runDir: string }>,
  ) => Promise<RunSlotResult>;
  runProcess?: NativeProcessRunner;
  signal?: AbortSignal;
  onTeardownRegistered?: (teardown: () => Promise<void>) => void;
  autoRecoverMissingGrade?: boolean;
};

/** Options accepted by `recoverMissingInnerGrade`. */
export type RecoverMissingGradeOptions = {
  evalDir: string;
  runsDir: string;
  runDir: string;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  uvToolDir?: string;
  toolPath?: string;
  dockerHost?: string;
  graderImageDigest?: string;
  stagedNode?: string;
  signal?: AbortSignal;
  runProcess?: NativeProcessRunner;
};

/** Options accepted by `runNativeSmevalsReport`. */
export type RunNativeSmevalsReportOptions = {
  evalDir: string;
  runsDir: string;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  uvToolDir?: string;
  toolPath?: string;
  dockerHost?: string;
  signal?: AbortSignal;
  onTeardownRegistered?: (teardown: () => Promise<void>) => void;
  runProcess?: NativeProcessRunner;
};

const CONTROL_REQUEST_SCHEMA = z.strictObject({
  token: z.string().regex(/^[0-9a-f]{48}$/),
  arm: ARM_SCHEMA,
  model: z.literal(SCHEDULE_MODEL),
  task: z.enum(INNER_FIXTURE_IDS),
  fixture: z.enum(INNER_FIXTURE_IDS),
  prompt: z.string().min(1),
  runDir: z.string().min(1),
});

const CONTROL_RESPONSE_SCHEMA = z.strictObject({
  accepted: z.boolean(),
  status: z.enum(["completed", "timed_out", "failed"]),
  exitCode: z.number().int().min(0).max(255),
});

const RUNNER_ENV_SCHEMA = z.strictObject({
  SMEVALS_MODEL: z.literal(SCHEDULE_MODEL),
  SMEVALS_TASK: z.enum(INNER_FIXTURE_IDS),
  SMEVALS_TASK_FIXTURE: z.enum(INNER_FIXTURE_IDS),
  SMEVALS_PROMPT: z.string().min(1),
  SMEVALS_RUN_DIR: z.string().min(1),
  MAGPIE_INNER_CONTROL_SOCKET: z.string().min(1),
  MAGPIE_INNER_CONTROL_TOKEN: z.string().regex(/^[0-9a-f]{48}$/),
  MAGPIE_INNER_RUNS_DIR: z.string().min(1),
});

const SMEVALS_RUN_YAML_SCHEMA = z.looseObject({
  task: z.union([
    z.enum(INNER_FIXTURE_IDS),
    z.looseObject({ name: z.enum(INNER_FIXTURE_IDS) }),
  ]),
  config: z.looseObject({
    name: ARM_SCHEMA,
    model: z.literal(SCHEDULE_MODEL),
  }),
  exit_code: z.number().int(),
});

const SMEVALS_CHECK_ENTRY_SCHEMA = z.looseObject({
  checker: z.string().min(1),
  ok: z.boolean().optional(),
  score: z.number().min(0).max(1).nullable().optional(),
  metrics: z.record(z.string(), z.union([z.number(), z.boolean()])).optional(),
  tags: z.array(z.string()).optional(),
});

const SMEVALS_GRADE_YAML_SCHEMA = z.looseObject({
  outcome: z.enum(["pass", "fail"]),
  score: z.number().min(0).max(1).nullable().optional(),
  tags: z.array(z.string()).optional(),
  checks: z.array(SMEVALS_CHECK_ENTRY_SCHEMA).optional(),
});

type SmevalsRunRecord = z.infer<typeof SMEVALS_RUN_YAML_SCHEMA>;
type SmevalsGradeRecord = z.infer<typeof SMEVALS_GRADE_YAML_SCHEMA>;
type ControlRequest = z.infer<typeof CONTROL_REQUEST_SCHEMA>;
type ControlResponse = z.infer<typeof CONTROL_RESPONSE_SCHEMA>;

/** Extracts an errno code from an unknown filesystem error. */
function _errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Asserts `dirPath` is an existing canonical non-symlink directory. */
async function _assertCanonicalDir(
  dirPath: string,
  label: string,
): Promise<string> {
  if (dirPath === "" || dirPath.includes("\0") || !isAbsolute(dirPath)) {
    throw new Error(`${label} must be a non-empty absolute path.`);
  }
  if (dirPath.split(/[/\\]/).includes("..")) {
    throw new Error(`${label} must not contain traversal segments.`);
  }
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} must be a regular non-symlink directory.`);
  }
  const canonical = await realpath(dirPath);
  if (canonical !== dirPath) {
    throw new Error(`${label} traversed a symlink.`);
  }
  return canonical;
}

/** Reads an existing non-symlink regular file without reopening its path. */
async function _readRegularFileSafe(
  filePath: string,
  label: string,
): Promise<Buffer> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  if ((await realpath(filePath)) !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  const handle = await open(filePath, SAFE_READ_FLAGS);
  try {
    const fdStats = await handle.stat();
    if (
      !fdStats.isFile() ||
      fdStats.dev !== stats.dev ||
      fdStats.ino !== stats.ino
    ) {
      throw new Error(`${label} changed before open.`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** Returns true if `filePath` exists (without following symlinks). */
async function _pathExistsNoFollow(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Asserts `runDir` lies inside `<runs>/magpie-m2-inner` and has no prior state. */
async function _assertFreshRunDirInNamespace(
  runDir: string,
  runsDir: string,
): Promise<string> {
  const canonicalRuns = await _assertCanonicalDir(runsDir, "runs directory");
  const canonicalRun = await _assertCanonicalDir(runDir, "SMEVALS_RUN_DIR");
  const expectedRoot = join(canonicalRuns, INNER_EVAL_NAME);
  const rel = relative(expectedRoot, canonicalRun);
  if (
    rel === "" ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new Error("SMEVALS_RUN_DIR escapes the magpie-m2-inner namespace.");
  }
  const [hasRunYaml, hasGrades, hasSnapshot] = await Promise.all([
    _pathExistsNoFollow(join(canonicalRun, "run.yaml")),
    _pathExistsNoFollow(join(canonicalRun, "grades")),
    _pathExistsNoFollow(join(canonicalRun, SNAPSHOT_DIR_NAME)),
  ]);
  if (hasRunYaml || hasGrades || hasSnapshot) {
    throw new Error("SMEVALS_RUN_DIR must be a fresh empty run directory.");
  }
  return canonicalRun;
}

/**
 * Builds validated argv matching `uvx --offline smevals@0.2.0 run`.
 *
 * @param options Eval directory, arm config, task ID, and runs directory.
 * @returns Direct argv array passed to `uvx`.
 */
export function buildSmevalsRunArgv(
  options: Readonly<BuildSmevalsRunArgvOptions>,
): string[] {
  return [
    "--offline",
    SMEVALS_PIN,
    "run",
    options.evalDir,
    "-c",
    options.arm,
    "-t",
    options.task,
    "-g",
    DEFAULT_GRADER_NAME,
    "--runs-dir",
    options.runsDir,
  ];
}

/**
 * Builds validated argv matching `uvx --offline smevals@0.2.0 grade` (never `--regrade`).
 *
 * @param options Eval directory and runs directory.
 * @returns Direct argv array passed to `uvx`.
 */
export function buildSmevalsGradeArgv(
  options: Readonly<{ evalDir: string; runsDir: string }>,
): string[] {
  return [
    "--offline",
    SMEVALS_PIN,
    "grade",
    options.evalDir,
    "-g",
    DEFAULT_GRADER_NAME,
    "--runs-dir",
    options.runsDir,
  ];
}

/**
 * Builds validated argv matching `uvx --offline smevals@0.2.0 report`.
 *
 * @param options Eval directory and runs directory.
 * @returns Direct argv array passed to `uvx`.
 */
export function buildSmevalsReportArgv(
  options: Readonly<{ evalDir: string; runsDir: string }>,
): string[] {
  return [
    "--offline",
    SMEVALS_PIN,
    "report",
    options.evalDir,
    "--runs-dir",
    options.runsDir,
  ];
}

/**
 * Builds a sterile offline tooling environment for `uvx --offline smevals@0.2.0`
 * with an empty HOME, offline uv cache, controlled PATH, and zero credentials.
 *
 * @param options Empty HOME, offline uv cache, optional PATH and control channel.
 * @returns Clean environment record.
 */
export function buildSmevalsToolEnv(
  options: Readonly<BuildSmevalsToolEnvOptions>,
): Record<string, string> {
  const env: Record<string, string> = {
    HOME: options.emptyHome,
    UV_OFFLINE: "1",
    UV_NO_CONFIG: "1",
    UV_PYTHON_DOWNLOADS: "never",
    UV_CACHE_DIR: options.uvCacheDir,
    PATH: options.path ?? buildDefaultHostToolPath(),
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
  };
  const optionalPairs: ReadonlyArray<readonly [string, string | undefined]> = [
    ["DOCKER_HOST", options.dockerHost],
    ["UV_PYTHON_INSTALL_DIR", options.uvPythonInstallDir],
    ["UV_TOOL_DIR", options.uvToolDir],
    [CONTROL_SOCKET_ENV, options.controlSocket],
    [CONTROL_TOKEN_ENV, options.controlToken],
    [CONTROL_RUNS_ENV, options.runsDir],
    [GRADER_IMAGE_ENV, options.graderImageDigest],
    [STAGED_NODE_ENV, options.stagedNode],
  ];
  optionalPairs.forEach(([key, value]) => {
    if (value !== undefined) {
      env[key] = value;
    }
  });
  return env;
}

const ABORT_KILL_GRACE_MS = 2_000 as const;

/** Wires timeout and `AbortSignal` termination timers onto a native child. */
function _bindNativeChildTimers(
  child: ReturnType<typeof spawn>,
  signal?: AbortSignal,
): () => void {
  let abortKillTimer: NodeJS.Timeout | undefined;
  const onAbort = (): void => {
    child.kill("SIGTERM");
    abortKillTimer = setTimeout(() => {
      child.kill("SIGKILL");
    }, ABORT_KILL_GRACE_MS);
    abortKillTimer.unref();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    child.kill("SIGKILL");
  }, DEFAULT_CLI_TIMEOUT_MS);
  timer.unref();
  return () => {
    clearTimeout(timer);
    if (abortKillTimer !== undefined) {
      clearTimeout(abortKillTimer);
    }
    signal?.removeEventListener("abort", onAbort);
  };
}

/** Default native process runner spawning `uvx` directly without a shell. */
function _spawnNativeProcess(
  invocation: Readonly<NativeProcessInvocation>,
): Promise<NativeProcessResult> {
  if (invocation.signal?.aborted === true) {
    return Promise.resolve({ exitCode: null, stdout: "", stderr: "" });
  }
  return new Promise((resolvePromise, reject) => {
    let stdout = "";
    let stderr = "";
    const child = spawn(invocation.command, invocation.argv, {
      cwd: invocation.cwd,
      env: invocation.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const cleanup = _bindNativeChildTimers(child, invocation.signal);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (code) => {
      cleanup();
      resolvePromise({ exitCode: code, stdout, stderr });
    });
  });
}

/** Sends one JSON control payload over a private Unix socket and reads reply. */
function _callParentControlSocket(
  socketPath: string,
  request: Readonly<ControlRequest>,
): Promise<ControlResponse> {
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection({ path: socketPath, allowHalfOpen: true });
    let responseBuf = "";
    socket.once("error", reject);
    socket.once("connect", () => {
      socket.end(`${JSON.stringify(request)}\n`, "utf8");
    });
    socket.on("data", (chunk: Buffer) => {
      responseBuf += chunk.toString("utf8");
      if (Buffer.byteLength(responseBuf, "utf8") > MAX_CONTROL_MSG_BYTES) {
        socket.destroy(new Error("Control reply exceeded size limit."));
      }
    });
    socket.once("end", () => {
      try {
        resolvePromise(CONTROL_RESPONSE_SCHEMA.parse(JSON.parse(responseBuf)));
      } catch (error: unknown) {
        reject(error);
      }
    });
  });
}

/** Maps a `RunSlotResult` to the runner's fixed status line and exit code. */
function _slotResultToRunnerReply(
  result: Readonly<RunSlotResult>,
): ControlResponse {
  if (
    result.execution.supervisorTimeout === true ||
    result.execution.nativeTimeout === true
  ) {
    return { accepted: true, status: "timed_out", exitCode: 124 };
  }
  if (
    result.execution.exitCode === 0 &&
    result.stopConfirmed &&
    result.execution.coverage === "complete"
  ) {
    return { accepted: true, status: "completed", exitCode: 0 };
  }
  const rawExit = result.execution.exitCode;
  const failedExit = rawExit !== null && rawExit !== 0 ? rawExit : 1;
  return {
    accepted: true,
    status: "failed",
    exitCode: failedExit,
  };
}

type ControlServerHandle = {
  socketPath: string;
  token: string;
  getState: () => {
    dispatched: boolean;
    runDir?: string;
    slotResult?: RunSlotResult;
  };
  close: () => Promise<void>;
};

type ControlServerOptions = {
  slot: Readonly<Slot>;
  fixture: Readonly<Fixture>;
  canonicalRuns: string;
  executeSlot: (
    context: Readonly<{ runDir: string }>,
  ) => Promise<RunSlotResult>;
};

/** Compares two secret tokens in constant time. */
function _tokensEqual(actual: string, expected: string): boolean {
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  return (
    actualBuf.byteLength === expectedBuf.byteLength &&
    timingSafeEqual(actualBuf, expectedBuf)
  );
}

/** Validates one inbound runner control message against the bound slot. */
async function _validateControlRequest(
  rawText: string,
  token: string,
  options: Readonly<ControlServerOptions>,
): Promise<{ ok: false } | { ok: true; canonicalRunDir: string }> {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return { ok: false };
  }
  const parsed = CONTROL_REQUEST_SCHEMA.safeParse(parsedJson);
  if (
    !parsed.success ||
    !_tokensEqual(parsed.data.token, token) ||
    parsed.data.arm !== options.slot.arm ||
    parsed.data.model !== options.slot.model ||
    parsed.data.task !== options.slot.task ||
    parsed.data.fixture !== options.slot.task ||
    parsed.data.prompt !== options.fixture.prompt
  ) {
    return { ok: false };
  }
  try {
    const canonicalRunDir = await _assertFreshRunDirInNamespace(
      parsed.data.runDir,
      options.canonicalRuns,
    );
    return { ok: true, canonicalRunDir };
  } catch {
    return { ok: false };
  }
}

/** Handles one connection on the private single-slot parent control socket. */
async function _processControlConnection(
  rawText: string,
  token: string,
  state: { dispatched: boolean; runDir?: string; slotResult?: RunSlotResult },
  options: Readonly<ControlServerOptions>,
): Promise<ControlResponse> {
  if (state.dispatched) {
    return { accepted: false, status: "failed", exitCode: 2 };
  }
  const validated = await _validateControlRequest(rawText, token, options);
  if (!validated.ok || state.dispatched) {
    return { accepted: false, status: "failed", exitCode: 2 };
  }
  state.dispatched = true;
  state.runDir = validated.canonicalRunDir;
  try {
    const result = await options.executeSlot({
      runDir: validated.canonicalRunDir,
    });
    state.slotResult = result;
    return _slotResultToRunnerReply(result);
  } catch {
    return { accepted: true, status: "failed", exitCode: 1 };
  }
}

type ControlServerState = {
  dispatched: boolean;
  runDir?: string;
  slotResult?: RunSlotResult;
};

/** Attaches request buffering and async reply handling to one control socket. */
function _attachControlConnection(
  conn: Socket,
  token: string,
  state: ControlServerState,
  options: Readonly<ControlServerOptions>,
): void {
  let raw = "";
  conn.on("error", () => {});
  conn.on("data", (chunk: Buffer) => {
    raw += chunk.toString("utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_CONTROL_MSG_BYTES) {
      conn.destroy();
    }
  });
  conn.once("end", () => {
    void _processControlConnection(raw, token, state, options)
      .then((reply) => {
        conn.end(`${JSON.stringify(reply)}\n`, "utf8");
      })
      .catch(() => {
        conn.end(
          `${JSON.stringify({ accepted: false, status: "failed", exitCode: 2 })}\n`,
          "utf8",
        );
      });
  });
}

/** Starts a private single-slot 0600 Unix control server in a fresh 0700 dir. */
async function _startControlServer(
  options: Readonly<ControlServerOptions>,
): Promise<ControlServerHandle> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "magpie-ctl-")));
  await chmod(dir, 0o700);
  const socketPath = join(dir, "slot.sock");
  const token = randomBytes(24).toString("hex");
  const state: ControlServerState = { dispatched: false };
  const server: Server = createServer({ allowHalfOpen: true }, (conn) => {
    _attachControlConnection(conn, token, state, options);
  });
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      resolvePromise();
    });
  });
  await chmod(socketPath, 0o600);
  return {
    socketPath,
    token,
    getState: () => {
      return state;
    },
    close: async () => {
      await new Promise<void>((resolvePromise) => {
        server.close(() => {
          resolvePromise();
        });
      });
      await rm(dir, { recursive: true, force: true });
    },
  };
}

/** Parses and validates all `SMEVALS_*` and control env vars for a runner. */
function _parseRunnerEnv(
  env: Readonly<Record<string, string | undefined>>,
): z.infer<typeof RUNNER_ENV_SCHEMA> | undefined {
  const parsed = RUNNER_ENV_SCHEMA.safeParse({
    SMEVALS_MODEL: env.SMEVALS_MODEL,
    SMEVALS_TASK: env.SMEVALS_TASK,
    SMEVALS_TASK_FIXTURE: env.SMEVALS_TASK_FIXTURE,
    SMEVALS_PROMPT: env.SMEVALS_PROMPT,
    SMEVALS_RUN_DIR: env.SMEVALS_RUN_DIR,
    MAGPIE_INNER_CONTROL_SOCKET: env[CONTROL_SOCKET_ENV],
    MAGPIE_INNER_CONTROL_TOKEN: env[CONTROL_TOKEN_ENV],
    MAGPIE_INNER_RUNS_DIR: env[CONTROL_RUNS_ENV],
  });
  if (
    !parsed.success ||
    parsed.data.SMEVALS_TASK !== parsed.data.SMEVALS_TASK_FIXTURE
  ) {
    return undefined;
  }
  return parsed.data;
}

/** Validates prompt and fresh runDir, then sends one control dispatch. */
async function _dispatchValidatedRunner(
  arm: Arm,
  data: Readonly<z.infer<typeof RUNNER_ENV_SCHEMA>>,
  repoRoot?: string,
): Promise<ControlResponse | undefined> {
  const fixture = await loadFixture(data.SMEVALS_TASK, repoRoot);
  if (data.SMEVALS_PROMPT !== fixture.prompt) {
    return undefined;
  }
  const canonicalRunDir = await _assertFreshRunDirInNamespace(
    data.SMEVALS_RUN_DIR,
    data.MAGPIE_INNER_RUNS_DIR,
  );
  return _callParentControlSocket(data.MAGPIE_INNER_CONTROL_SOCKET, {
    token: data.MAGPIE_INNER_CONTROL_TOKEN,
    arm,
    model: data.SMEVALS_MODEL,
    task: data.SMEVALS_TASK,
    fixture: data.SMEVALS_TASK_FIXTURE,
    prompt: data.SMEVALS_PROMPT,
    runDir: canonicalRunDir,
  });
}

/**
 * Entry point for executable smevals runners `evals/magpie/inner/runners/*.mjs`.
 * Rejects all CLI arguments, validates every `SMEVALS_*` env variable against
 * the pinned fixture and fresh run namespace, delegates execution to the bound
 * parent control channel, and writes only a fixed single-line status to stdout.
 *
 * @param arm Declared arm (`"bare-pi"` or `"magpie-legacy"`).
 * @param options Optional argv/env/stdout overrides for tests.
 * @returns Exit status (`0` completed, `124` timed out, nonzero on failure).
 */
export async function runInnerRunner(
  arm: Arm,
  options: Readonly<RunInnerRunnerOptions> = {},
): Promise<number> {
  const argv = options.argv ?? process.argv.slice(2);
  const env = options.env ?? process.env;
  const writeStdout =
    options.writeStdout ??
    ((text: string) => {
      process.stdout.write(text);
    });
  if (argv.length > 0 || !ARM_SCHEMA.safeParse(arm).success) {
    return 2;
  }
  const data = _parseRunnerEnv(env);
  if (data === undefined) {
    return 2;
  }
  try {
    const reply = await _dispatchValidatedRunner(arm, data, options.repoRoot);
    if (reply === undefined || !reply.accepted) {
      return 2;
    }
    writeStdout(`${reply.status}\n`);
    return reply.exitCode;
  } catch {
    return 2;
  }
}

/** Parses immutable `run.yaml` from `runDir` without following symlinks. */
async function _readSmevalsRunYaml(
  runDir: string,
): Promise<SmevalsRunRecord | undefined> {
  const runYamlPath = join(runDir, "run.yaml");
  if (!(await _pathExistsNoFollow(runYamlPath))) {
    return undefined;
  }
  const bytes = await _readRegularFileSafe(runYamlPath, "run.yaml");
  try {
    const parsed = SMEVALS_RUN_YAML_SCHEMA.safeParse(
      parseYaml(bytes.toString("utf8")),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Parses immutable `grades/default/grade.yaml` without following symlinks. */
async function _readSmevalsGradeYaml(
  runDir: string,
): Promise<SmevalsGradeRecord | undefined> {
  const gradePath = join(runDir, "grades", DEFAULT_GRADER_NAME, "grade.yaml");
  if (!(await _pathExistsNoFollow(gradePath))) {
    return undefined;
  }
  const bytes = await _readRegularFileSafe(gradePath, "grade.yaml");
  try {
    const parsed = SMEVALS_GRADE_YAML_SCHEMA.safeParse(
      parseYaml(bytes.toString("utf8")),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** Extracts an allowlisted integer metric from checker metrics, else unknown. */
function _metricToObserved(
  metrics: Readonly<Record<string, number | boolean>> | undefined,
  key: string,
): ObservedCount {
  const value = metrics?.[key];
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return { status: "observed", value };
  }
  return { status: "unknown", reason: "unobserved" };
}

/** Filters checker/grade tags down to strict allowlisted `ReasonCode` values. */
function _extractSafeReasonCodes(
  tags: readonly string[] | undefined,
  fallback: ReasonCode,
): ReasonCode[] {
  const safe = (tags ?? []).flatMap((tag) => {
    const parsed = REASON_CODE_SCHEMA.safeParse(tag);
    return parsed.success ? [parsed.data] : [];
  });
  return safe.length > 0 ? [...new Set(safe)] : [fallback];
}

type ReconcileGradeOptions = {
  execution: Readonly<Execution>;
  gradeRecord: Readonly<SmevalsGradeRecord> | undefined;
  nativeRunId: string;
  nativeGradeId: string | null;
};

/** Builds a missing-grade incomplete `Grade` record. */
function _buildMissingNativeGrade(nativeRunId: string): Grade {
  const unknown: ObservedCount = { status: "unknown", reason: "unobserved" };
  return GRADE_SCHEMA.parse({
    nativeRunId,
    nativeGradeOrTrialId: null,
    collected: unknown,
    passed: unknown,
    failed: unknown,
    verifierStatus: "missing",
    outcome: "incomplete",
    reward: null,
    timedPass: false,
    successAfterTimeout: false,
    complete: false,
    reasonCodes: ["missing_grade"],
  });
}

/** Builds an incomplete-checker `Grade` record when grader failed or left score null. */
function _buildIncompleteNativeGrade(
  options: Readonly<ReconcileGradeOptions>,
  gradeRecord: Readonly<SmevalsGradeRecord>,
  metrics: Readonly<Record<string, number | boolean>> | undefined,
): Grade {
  return GRADE_SCHEMA.parse({
    nativeRunId: options.nativeRunId,
    nativeGradeOrTrialId: options.nativeGradeId,
    collected: _metricToObserved(metrics, "tests_collected"),
    passed: _metricToObserved(metrics, "tests_passed"),
    failed: _metricToObserved(metrics, "tests_failed"),
    verifierStatus: "error",
    outcome: "incomplete",
    reward: null,
    timedPass: false,
    successAfterTimeout: false,
    complete: false,
    reasonCodes: _extractSafeReasonCodes(
      gradeRecord.tags ?? gradeRecord.checks?.[0]?.tags,
      "grader_failed",
    ),
  });
}

/** Reconciles native `grade.yaml` with parent execution status into `Grade`. */
function _reconcileNativeGrade(
  options: Readonly<ReconcileGradeOptions>,
): Grade {
  const { execution, gradeRecord, nativeRunId, nativeGradeId } = options;
  if (gradeRecord === undefined) {
    return _buildMissingNativeGrade(nativeRunId);
  }
  const check = gradeRecord.checks?.[0];
  const metrics = check?.metrics;
  const score = gradeRecord.score ?? check?.score ?? null;
  if (metrics?.complete === false || score === null) {
    return _buildIncompleteNativeGrade(options, gradeRecord, metrics);
  }
  const agentTimedOut =
    execution.supervisorTimeout === true || execution.nativeTimeout === true;
  const cleanAgentStop =
    execution.exitCode === 0 &&
    execution.terminalReason === "normal_stop" &&
    !agentTimedOut &&
    execution.coverage === "complete";
  const isPass = gradeRecord.outcome === "pass" && score === 1;
  return GRADE_SCHEMA.parse({
    nativeRunId,
    nativeGradeOrTrialId: nativeGradeId,
    collected: _metricToObserved(metrics, "tests_collected"),
    passed: _metricToObserved(metrics, "tests_passed"),
    failed: _metricToObserved(metrics, "tests_failed"),
    verifierStatus: isPass
      ? "passed"
      : metrics?.timed_out === true
        ? "timeout"
        : "failed",
    outcome: isPass ? "pass" : "fail",
    reward: isPass ? 1 : 0,
    timedPass: isPass && cleanAgentStop,
    successAfterTimeout: isPass && agentTimedOut,
    complete: true,
    reasonCodes: isPass
      ? ["ok"]
      : _extractSafeReasonCodes(gradeRecord.tags ?? check?.tags, "task_failed"),
  });
}

/** Checks whether `runDir` is missing a grade while private inputs are intact. */
async function _canRecoverMissingGrade(canonicalRun: string): Promise<boolean> {
  const gradePath = join(
    canonicalRun,
    "grades",
    DEFAULT_GRADER_NAME,
    "grade.yaml",
  );
  if (await _pathExistsNoFollow(gradePath)) {
    return false;
  }
  const [hasRunYaml, hasSnapshot] = await Promise.all([
    _pathExistsNoFollow(join(canonicalRun, "run.yaml")),
    _pathExistsNoFollow(join(canonicalRun, SNAPSHOT_DIR_NAME, "snapshot.json")),
  ]);
  return hasRunYaml && hasSnapshot;
}

/** Resolves optional host `DOCKER_HOST` for inner offline `smevals` runs. */
function _resolveInnerDockerHost(
  options: Readonly<{ dockerHost?: string; runProcess?: NativeProcessRunner }>,
): Promise<string | undefined> {
  if (options.dockerHost !== undefined) {
    return resolveDockerHost({ explicit: options.dockerHost });
  }
  return options.runProcess === undefined
    ? resolveDockerHost()
    : Promise.resolve(undefined);
}

/** Resolves optional `UV_PYTHON_INSTALL_DIR` for offline `uvx smevals`. */
function _resolveInnerUvPythonInstallDir(
  options: Readonly<{
    uvPythonInstallDir?: string;
    runProcess?: NativeProcessRunner;
  }>,
): Promise<string | undefined> {
  if (options.uvPythonInstallDir !== undefined) {
    return resolveUvPythonInstallDir({ explicit: options.uvPythonInstallDir });
  }
  return options.runProcess === undefined
    ? resolveUvPythonInstallDir()
    : Promise.resolve(undefined);
}

/**
 * Recovers a missing grade from intact private inputs using native
 * `uvx --offline smevals@0.2.0 grade` (never `--regrade`, never overwrites
 * an existing `grades/default/grade.yaml`).
 *
 * @param options Eval dir, runs dir, target runDir, and optional process runner.
 * @returns `true` if recovery invoked native `grade`, `false` if skipped.
 */
export async function recoverMissingInnerGrade(
  options: Readonly<RecoverMissingGradeOptions>,
): Promise<boolean> {
  const canonicalRun = await _assertCanonicalDir(options.runDir, "runDir");
  if (!(await _canRecoverMissingGrade(canonicalRun))) {
    return false;
  }
  const [dockerHost, uvPythonInstallDir] = await Promise.all([
    _resolveInnerDockerHost(options),
    _resolveInnerUvPythonInstallDir(options),
  ]);
  const emptyHome = await realpath(
    await mkdtemp(join(tmpdir(), "magpie-smevals-home-")),
  );
  try {
    const runner = options.runProcess ?? _spawnNativeProcess;
    await runner({
      command: "uvx",
      argv: buildSmevalsGradeArgv({
        evalDir: options.evalDir,
        runsDir: options.runsDir,
      }),
      cwd: options.evalDir,
      env: buildSmevalsToolEnv({
        emptyHome,
        uvCacheDir: options.uvCacheDir ?? join(emptyHome, "uv-cache"),
        uvPythonInstallDir,
        uvToolDir: options.uvToolDir,
        path: options.toolPath,
        dockerHost,
        graderImageDigest: options.graderImageDigest,
        stagedNode: options.stagedNode,
      }),
      signal: options.signal,
    });
    return true;
  } finally {
    await rm(emptyHome, { recursive: true, force: true });
  }
}

/**
 * Extracts only allowlisted numeric summary counts (`graded`, `failed`,
 * `ungraded`, `stale`) from `smevals report` output.
 *
 * @param reportStdout Raw stdout produced by `smevals report`.
 * @returns Allowlisted numeric counts.
 */
export function extractSmevalsReportCounts(
  reportStdout: string,
): SmevalsReportCounts {
  const gradedMatch =
    /-\s+Graded:\s+([0-9]+)\s+runs\s+\(([0-9]+)\s+failed,\s+([0-9]+)\s+ungraded\)/.exec(
      reportStdout,
    );
  if (gradedMatch === null) {
    throw new Error("Unable to parse allowlisted counts from smevals report.");
  }
  const staleMatch =
    /([0-9]+)\s+of\s+[0-9]+\s+grades\s+came\s+from\s+an\s+older\s+version/.exec(
      reportStdout,
    );
  return {
    graded: Number.parseInt(gradedMatch[1] ?? "0", 10),
    failed: Number.parseInt(gradedMatch[2] ?? "0", 10),
    ungraded: Number.parseInt(gradedMatch[3] ?? "0", 10),
    stale: staleMatch === null ? 0 : Number.parseInt(staleMatch[1] ?? "0", 10),
  };
}

/** Runs one native process with teardown registration before side effects. */
async function _runTrackedNativeProcess(options: {
  runner: NativeProcessRunner;
  invocation: Readonly<NativeProcessInvocation>;
  abortLabel: string;
  onTeardownRegistered?: (teardown: () => Promise<void>) => void;
}): Promise<NativeProcessResult> {
  let processSettled: Promise<void> = Promise.resolve();
  options.onTeardownRegistered?.(async () => {
    await processSettled.catch(() => {});
  });
  if (options.invocation.signal?.aborted === true) {
    throw new Error(`${options.abortLabel} aborted before launch.`);
  }
  const runPromise = options.runner(options.invocation);
  processSettled = runPromise.then(
    () => {},
    () => {},
  );
  return runPromise;
}

/**
 * Runs native `uvx --offline smevals@0.2.0 report` before removing scratch
 * inputs and returns only allowlisted numeric counts.
 *
 * @param options Eval dir, runs dir, and optional process runner.
 * @returns Allowlisted numeric report counts.
 */
export async function runNativeSmevalsReport(
  options: Readonly<RunNativeSmevalsReportOptions>,
): Promise<SmevalsReportCounts> {
  const uvPythonInstallDir = await _resolveInnerUvPythonInstallDir(options);
  const emptyHome = await realpath(
    await mkdtemp(join(tmpdir(), "magpie-smevals-report-")),
  );
  try {
    const result = await _runTrackedNativeProcess({
      runner: options.runProcess ?? _spawnNativeProcess,
      abortLabel: "Native smevals report",
      onTeardownRegistered: options.onTeardownRegistered,
      invocation: {
        command: "uvx",
        argv: buildSmevalsReportArgv({
          evalDir: options.evalDir,
          runsDir: options.runsDir,
        }),
        cwd: options.evalDir,
        env: buildSmevalsToolEnv({
          emptyHome,
          uvCacheDir: options.uvCacheDir ?? join(emptyHome, "uv-cache"),
          uvPythonInstallDir,
          uvToolDir: options.uvToolDir,
          path: options.toolPath,
          dockerHost: options.dockerHost,
        }),
        signal: options.signal,
      },
    });
    if (result.exitCode !== 0) {
      throw new Error("Native smevals report exited nonzero.");
    }
    return extractSmevalsReportCounts(result.stdout);
  } finally {
    await rm(emptyHome, { recursive: true, force: true });
  }
}

/** Snapshots a confirmed-stopped inner container or degrades to `stop_unconfirmed`. */
async function _snapshotStoppedInner(
  options: Readonly<RunInnerOptions>,
  fixtureId: InnerFixtureId,
  containerId: string,
  runDir: string,
  result: Readonly<RunSlotResult>,
): Promise<RunSlotResult> {
  if (!result.stopConfirmed) {
    return result;
  }
  try {
    await snapshotFixture({
      id: fixtureId,
      containerId,
      runDir,
      supervisorDriver: options.slotOptions?.driver,
      repoRoot: options.repoRoot,
    });
    return result;
  } catch {
    return {
      ...result,
      stopConfirmed: false,
      failureReasons: [
        ...new Set<ReasonCode>([...result.failureReasons, "stop_unconfirmed"]),
      ],
    };
  }
}

/** Default parent slot executor composing Tasks 10, 15, and 17. */
async function _defaultExecuteInnerSlot(
  options: Readonly<RunInnerOptions>,
  slot: Readonly<Slot>,
  fixture: Readonly<Fixture>,
  runDir: string,
): Promise<RunSlotResult> {
  if (options.containerId === undefined) {
    throw new Error(
      "containerId is required when executeSlot is not supplied.",
    );
  }
  if (options.containerWorkDir !== undefined) {
    await stagePublicFixture({
      fixture,
      destination: options.containerWorkDir,
    });
    if (options.syncFixtureToContainer !== undefined) {
      await options.syncFixtureToContainer({
        fixture,
        stagedHostDir: options.containerWorkDir,
        containerId: options.containerId,
      });
    }
  }
  const result = await runSlot({
    ...options.slotOptions,
    signal: options.signal ?? options.slotOptions?.signal,
    slot,
    containerId: options.containerId,
    input: Buffer.from(fixture.prompt, "utf8"),
    startNs: process.hrtime.bigint(),
    repoRoot: options.repoRoot,
  });
  return _snapshotStoppedInner(
    options,
    fixture.id,
    options.containerId,
    runDir,
    result,
  );
}

type BuildInnerAttemptOptions = {
  options: Readonly<RunInnerOptions>;
  slot: Readonly<Slot>;
  fixture: Readonly<Fixture>;
  slotResult: Readonly<RunSlotResult>;
  grade: Readonly<Grade>;
  runRecord: Readonly<SmevalsRunRecord> | undefined;
};

/** Validates immutable `run.yaml` identity matches the scheduled slot. */
function _runRecordMatchesSlot(
  runRecord: Readonly<SmevalsRunRecord> | undefined,
  slot: Readonly<Slot>,
): boolean {
  if (runRecord === undefined) {
    return false;
  }
  const taskName =
    typeof runRecord.task === "string" ? runRecord.task : runRecord.task.name;
  return (
    taskName === slot.task &&
    runRecord.config.name === slot.arm &&
    runRecord.config.model === slot.model
  );
}

/** Collects invalidation reasons from parent telemetry and native records. */
function _collectInnerInvalidations(
  input: Readonly<BuildInnerAttemptOptions>,
): ReasonCode[] {
  const reasons = new Set<ReasonCode>(input.slotResult.failureReasons);
  if (!_runRecordMatchesSlot(input.runRecord, input.slot)) {
    reasons.add("pin_mismatch");
  }
  if (!input.slotResult.stopConfirmed) {
    reasons.add("stop_unconfirmed");
  }
  if (input.slotResult.execution.coverage !== "complete") {
    reasons.add("accounting_incomplete");
  }
  if (!input.grade.complete) {
    input.grade.reasonCodes.forEach((code) => {
      reasons.add(code);
    });
  }
  return [...reasons];
}

/** Builds first-request fingerprints and paired overhead fields from slot result. */
function _buildFirstRequestFields(
  slotResult: Readonly<RunSlotResult>,
  taskBytes: number,
): Pick<Attempt, "firstRequestFingerprints" | "pairedOverheadInputs"> {
  const unknown: ObservedCount = { status: "unknown", reason: "unobserved" };
  const initial = slotResult.initial;
  return {
    firstRequestFingerprints:
      initial === undefined
        ? unknown
        : {
            systemPromptSha256: initial.systemPromptSha256,
            systemPromptBytes: initial.systemPromptBytes,
            toolsSha256: initial.toolsSha256,
            toolsBytes: initial.toolsTotalBytes,
          },
    pairedOverheadInputs: {
      calibrationStepBytes:
        initial === undefined
          ? unknown
          : {
              status: "observed",
              value: initial.resourceByteCounts.totalBytes,
            },
      firstPromptTokens: slotResult.execution.firstPromptTokens,
      taskBytes,
    },
  };
}

/** Assembles and schema-validates the final inner `Attempt` row. */
function _assembleInnerAttempt(
  input: Readonly<BuildInnerAttemptOptions>,
): Attempt {
  const { options, slot, fixture, slotResult, grade } = input;
  const reasons = _collectInnerInvalidations(input);
  const taskBytes = Buffer.byteLength(fixture.prompt, "utf8");
  const requestFields = _buildFirstRequestFields(slotResult, taskBytes);
  return ATTEMPT_SCHEMA.parse({
    schemaVersion: EVIDENCE_SCHEMA_VERSION,
    campaignId: options.campaignId ?? DEFAULT_CAMPAIGN_ID,
    slot,
    attemptGroup: options.attemptGroup ?? 1,
    valid: reasons.length === 0,
    invalidationReasons: reasons,
    fixtureOrInstructionHash: `sha256:${fixture.publicTreeHash}`,
    verifierHash: `sha256:${fixture.verifierHash}`,
    configId: options.configId ?? DEFAULT_CONFIG_ID,
    actualOrder: options.actualOrder ?? slot.order,
    warmState: slotResult.warmState,
    reloaded: slotResult.reloaded,
    startedAtUtc: slotResult.startedAtUtc,
    elapsedMs: slotResult.elapsedMs,
    terminationLatencyMs: {
      status: "observed",
      value: slotResult.terminationLatencyMs,
    },
    taskBytes,
    ...requestFields,
    execution: slotResult.execution,
    grade,
  });
}

type ReconcileCompletedRunOptions = {
  options: Readonly<RunInnerOptions>;
  slot: Readonly<Slot>;
  fixture: Readonly<Fixture>;
  evalDir: string;
  canonicalRuns: string;
  runDir: string;
  uvPythonInstallDir?: string;
  slotResult: Readonly<RunSlotResult>;
};

/** Reads `grade.yaml`, invoking native grade recovery once when absent. */
async function _readOrRecoverInnerGrade(
  ctx: Readonly<ReconcileCompletedRunOptions>,
): Promise<SmevalsGradeRecord | undefined> {
  const existing = await _readSmevalsGradeYaml(ctx.runDir);
  if (existing !== undefined || ctx.options.autoRecoverMissingGrade === false) {
    return existing;
  }
  await recoverMissingInnerGrade({
    evalDir: ctx.evalDir,
    runsDir: ctx.canonicalRuns,
    runDir: ctx.runDir,
    uvCacheDir: ctx.options.uvCacheDir,
    uvPythonInstallDir: ctx.uvPythonInstallDir,
    uvToolDir: ctx.options.uvToolDir,
    toolPath: ctx.options.toolPath,
    dockerHost: ctx.options.dockerHost,
    graderImageDigest: ctx.options.graderImageDigest,
    stagedNode: ctx.options.stagedNode,
    signal: ctx.options.signal,
    runProcess: ctx.options.runProcess,
  });
  return _readSmevalsGradeYaml(ctx.runDir);
}

/** Reads immutable `run.yaml`/`grade.yaml`, recovers if needed, builds `Attempt`. */
async function _reconcileCompletedInnerRun(
  ctx: Readonly<ReconcileCompletedRunOptions>,
): Promise<Attempt> {
  const runRecord = await _readSmevalsRunYaml(ctx.runDir);
  const gradeRecord = await _readOrRecoverInnerGrade(ctx);
  const relRun = relative(ctx.canonicalRuns, ctx.runDir).split(sep).join("/");
  const nativeRunId = `smevals-${sha256Hex(relRun).slice(0, 16)}`;
  const nativeGradeId =
    gradeRecord === undefined
      ? null
      : `grade-${sha256Hex(`${relRun}/${DEFAULT_GRADER_NAME}`).slice(0, 16)}`;
  const grade = _reconcileNativeGrade({
    execution: ctx.slotResult.execution,
    gradeRecord,
    nativeRunId,
    nativeGradeId,
  });
  return _assembleInnerAttempt({
    options: ctx.options,
    slot: ctx.slot,
    fixture: ctx.fixture,
    slotResult: ctx.slotResult,
    grade,
    runRecord,
  });
}

type RunSmevalsCliOptions = {
  options: Readonly<RunInnerOptions>;
  slot: Readonly<Slot>;
  fixture: Readonly<Fixture>;
  evalDir: string;
  canonicalRuns: string;
  emptyHome: string;
  dockerHost?: string;
  uvPythonInstallDir?: string;
  control: Readonly<ControlServerHandle>;
};

/** Executes `uvx --offline smevals@0.2.0 run` and requires validated dispatch. */
async function _invokeSmevalsAndCollect(
  ctx: Readonly<RunSmevalsCliOptions>,
): Promise<{ runDir: string; slotResult: RunSlotResult }> {
  await _runTrackedNativeProcess({
    runner: ctx.options.runProcess ?? _spawnNativeProcess,
    abortLabel: "Inner smevals run",
    onTeardownRegistered: ctx.options.onTeardownRegistered,
    invocation: {
      command: "uvx",
      argv: buildSmevalsRunArgv({
        evalDir: ctx.evalDir,
        arm: ctx.slot.arm,
        task: ctx.fixture.id,
        runsDir: ctx.canonicalRuns,
      }),
      cwd: ctx.evalDir,
      env: buildSmevalsToolEnv({
        emptyHome: ctx.emptyHome,
        uvCacheDir: ctx.options.uvCacheDir ?? join(ctx.emptyHome, "uv-cache"),
        uvPythonInstallDir: ctx.uvPythonInstallDir,
        uvToolDir: ctx.options.uvToolDir,
        path: ctx.options.toolPath,
        dockerHost: ctx.dockerHost,
        controlSocket: ctx.control.socketPath,
        controlToken: ctx.control.token,
        runsDir: ctx.canonicalRuns,
        graderImageDigest: ctx.options.graderImageDigest,
        stagedNode: ctx.options.stagedNode,
      }),
      signal: ctx.options.signal,
    },
  });
  const state = ctx.control.getState();
  if (!state.dispatched || !state.runDir || !state.slotResult) {
    throw new Error(
      "Inner smevals run did not complete a validated slot dispatch.",
    );
  }
  return { runDir: state.runDir, slotResult: state.slotResult };
}

/** Prepares validated inner slot context, control server, and sterile HOME. */
async function _prepareInnerExecution(options: Readonly<RunInnerOptions>) {
  const slot = SLOT_SCHEMA.parse(options.slot);
  if (slot.tier !== "inner") {
    throw new Error(
      `runInner requires an inner slot, got tier '${slot.tier}'.`,
    );
  }
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const evalDir = join(await realpath(repoRoot), "evals", "magpie", "inner");
  const [canonicalRuns, fixture, dockerHost, uvPythonInstallDir] =
    await Promise.all([
      _assertCanonicalDir(options.runs, "runs root"),
      loadFixture(slot.task, repoRoot),
      _resolveInnerDockerHost(options),
      _resolveInnerUvPythonInstallDir(options),
    ]);
  const [control, emptyHome] = await Promise.all([
    _startControlServer({
      slot,
      fixture,
      canonicalRuns,
      executeSlot:
        options.executeSlot ??
        ((ctx) => {
          return _defaultExecuteInnerSlot(options, slot, fixture, ctx.runDir);
        }),
    }),
    realpath(await mkdtemp(join(tmpdir(), "magpie-smevals-home-"))),
  ]);
  return {
    slot,
    evalDir,
    canonicalRuns,
    fixture,
    control,
    emptyHome,
    dockerHost,
    uvPythonInstallDir,
  };
}

/**
 * Drives one immutable `uvx --offline smevals@0.2.0 run` invocation for one
 * scheduled inner slot via a private per-slot control channel, reconciles both
 * `run.yaml` and `grades/default/grade.yaml` with parent telemetry even on
 * nonzero CLI exit, and optionally recovers a missing grade without `--regrade`.
 *
 * @param options Scheduled inner `slot`, private `runs` root, and optional overrides.
 * @returns Schema-validated sanitized `Attempt` record.
 */
export async function runInner(
  options: Readonly<RunInnerOptions>,
): Promise<Attempt> {
  const prepared = await _prepareInnerExecution(options);
  try {
    const dispatched = await _invokeSmevalsAndCollect({
      options,
      ...prepared,
    });
    return await _reconcileCompletedInnerRun({
      options,
      slot: prepared.slot,
      fixture: prepared.fixture,
      evalDir: prepared.evalDir,
      canonicalRuns: prepared.canonicalRuns,
      runDir: dispatched.runDir,
      uvPythonInstallDir: prepared.uvPythonInstallDir,
      slotResult: dispatched.slotResult,
    });
  } finally {
    await prepared.control.close();
    await rm(prepared.emptyHome, { recursive: true, force: true });
  }
}
