import { spawn } from "node:child_process";
import { lstatSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { INNER_EVAL_NAME } from "../fixtures/fixtures.ts";
import {
  ensureRecordedGradingContainersRemoved,
  ensureRecordedGradingStagingDirsRemoved,
} from "../innerGrade/dockerGrader.ts";
import { SNAPSHOT_DIR_NAME } from "../innerGrade/innerGrade.ts";
import {
  assertCanonicalDirectory,
  getErrorCode,
  pathExistsNoFollow,
} from "../shared/fsNoFollow.ts";
import {
  ensureProcessGroupExited,
  signalProcessGroup,
} from "../shared/processGroup.ts";
import {
  buildDefaultHostToolPath,
  getDockerHostFromEnv,
  getDockerMountTempRootFromEnv,
  getUvPythonInstallDirFromEnv,
  resolveCanonicalDockerMountTempRoot,
} from "../supervisor/docker.ts";
import type { ResolveDockerMountTempRootOptions } from "../supervisor/docker.ts";
import {
  CONTROL_RUNS_ENV,
  CONTROL_SOCKET_ENV,
  CONTROL_TOKEN_ENV,
  DEFAULT_CLI_TIMEOUT_MS,
  DEFAULT_GRADER_NAME,
  GRADER_CONTAINERS_FILE_ENV,
  GRADER_IMAGE_ENV,
  GRADER_STAGING_DIRS_FILE_ENV,
  GRADER_STAGING_ROOT_ENV,
  SMEVALS_PIN,
  STAGED_NODE_ENV,
} from "./innerTypes.ts";
import type {
  BuildSmevalsRunArgvOptions,
  BuildSmevalsToolEnvOptions,
  NativeProcessInvocation,
  NativeProcessResult,
  NativeProcessRunner,
} from "./innerTypes.ts";

const ABORT_KILL_GRACE_MS = 2_000 as const;

/** Asserts `dirPath` is an existing absolute canonical non-symlink dir. */
export async function assertAbsoluteCanonicalDir(
  dirPath: string,
  label: string,
): Promise<string> {
  if (dirPath === "" || dirPath.includes("\0") || !isAbsolute(dirPath)) {
    throw new Error(`${label} must be a non-empty absolute path.`);
  }
  if (dirPath.split(/[/\\]/).includes("..")) {
    throw new Error(`${label} must not contain traversal segments.`);
  }
  return assertCanonicalDirectory(dirPath, label);
}

/** Asserts `runDir` lies in `<runs>/magpie-m2-inner` with no prior state. */
export async function assertFreshRunDirInNamespace(
  runDir: string,
  runsDir: string,
): Promise<string> {
  const canonicalRuns = await assertAbsoluteCanonicalDir(
    runsDir,
    "runs directory",
  );
  const canonicalRun = await assertAbsoluteCanonicalDir(
    runDir,
    "SMEVALS_RUN_DIR",
  );
  const expectedRoot = join(canonicalRuns, INNER_EVAL_NAME);
  const relativePath = relative(expectedRoot, canonicalRun);
  if (
    relativePath === "" ||
    relativePath === ".." ||
    relativePath.startsWith(`..${sep}`) ||
    isAbsolute(relativePath)
  ) {
    throw new Error("SMEVALS_RUN_DIR escapes the magpie-m2-inner namespace.");
  }
  const [hasRunYaml, hasGrades, hasSnapshot] = await Promise.all([
    pathExistsNoFollow(join(canonicalRun, "run.yaml")),
    pathExistsNoFollow(join(canonicalRun, "grades")),
    pathExistsNoFollow(join(canonicalRun, SNAPSHOT_DIR_NAME)),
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
 * Builds validated argv matching `uvx --offline smevals@0.2.0 grade` (never
 * `--regrade`).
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

/** Resolves default staging root, rejecting a symlinked macOS cache leaf. */
function _resolveDefaultGraderStagingRoot(
  rootOptions?: Readonly<ResolveDockerMountTempRootOptions>,
): string {
  const platform = rootOptions?.platform ?? process.platform;
  if (platform === "darwin") {
    const lexicalDarwinRoot = getDockerMountTempRootFromEnv({
      ...rootOptions,
      platform,
    });
    let stats;
    try {
      stats = lstatSync(lexicalDarwinRoot);
    } catch (error: unknown) {
      if (getErrorCode(error) !== "ENOENT") {
        throw error;
      }
    }
    if (
      stats !== undefined &&
      (stats.isSymbolicLink() || !stats.isDirectory())
    ) {
      throw new Error(
        `Dedicated macOS grading staging root must be a regular non-symlink directory: ${lexicalDarwinRoot}`,
      );
    }
  }
  return resolveCanonicalDockerMountTempRoot(rootOptions);
}

/**
 * Builds a sterile offline tooling environment for `uvx --offline
 * smevals@0.2.0` with an empty HOME, offline uv cache, controlled PATH, and
 * zero credentials.
 *
 * @param options Empty HOME, offline uv cache, optional PATH/control channel.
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
  const graderStagingRoot =
    options.graderStagingRoot ??
    _resolveDefaultGraderStagingRoot(options.dockerMountTempRootOptions);
  const optionalPairs: ReadonlyArray<readonly [string, string | undefined]> = [
    ["DOCKER_HOST", options.dockerHost],
    ["UV_PYTHON_INSTALL_DIR", options.uvPythonInstallDir],
    ["UV_TOOL_DIR", options.uvToolDir],
    [CONTROL_SOCKET_ENV, options.controlSocket],
    [CONTROL_TOKEN_ENV, options.controlToken],
    [CONTROL_RUNS_ENV, options.runsDir],
    [GRADER_IMAGE_ENV, options.graderImageDigest],
    [GRADER_CONTAINERS_FILE_ENV, options.graderContainersFile],
    [GRADER_STAGING_DIRS_FILE_ENV, options.graderStagingDirsFile],
    [GRADER_STAGING_ROOT_ENV, graderStagingRoot],
    [STAGED_NODE_ENV, options.stagedNode],
  ];
  optionalPairs.forEach(([key, value]) => {
    if (value !== undefined) {
      env[key] = value;
    }
  });
  return env;
}

/** Wires timeout and `AbortSignal` termination timers onto a native child. */
function _bindNativeChildTimers(
  child: ReturnType<typeof spawn>,
  signal?: AbortSignal,
): () => void {
  let abortKillTimer: NodeJS.Timeout | undefined;
  const onAbort = (): void => {
    signalProcessGroup(child, "SIGTERM");
    abortKillTimer = setTimeout(() => {
      signalProcessGroup(child, "SIGKILL");
    }, ABORT_KILL_GRACE_MS);
    abortKillTimer.unref();
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => {
    signalProcessGroup(child, "SIGKILL");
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

/** Verifies recorded grading containers and staging directories are removed. */
async function _verifyRecordedGradingResources(
  invocation: Readonly<NativeProcessInvocation>,
): Promise<{ containersRemoved: boolean; stagingDirsRemoved: boolean }> {
  const containersFile = invocation.env[GRADER_CONTAINERS_FILE_ENV];
  const containersRemoved =
    containersFile === undefined
      ? true
      : await ensureRecordedGradingContainersRemoved(
          containersFile,
          invocation.env,
        );
  const stagingDirsFile = invocation.env[GRADER_STAGING_DIRS_FILE_ENV];
  const stagingMountRoot = invocation.env[GRADER_STAGING_ROOT_ENV];
  const stagingDirsRemoved =
    stagingDirsFile === undefined || !containersRemoved
      ? containersRemoved
      : await ensureRecordedGradingStagingDirsRemoved(stagingDirsFile, {
          stagingMountRoot,
        });
  return { containersRemoved, stagingDirsRemoved };
}

/** Throws if recorded grading container or staging dir removal failed. */
function _assertRecordedGradingResourcesRemoved(
  resources: Readonly<{
    containersRemoved: boolean;
    stagingDirsRemoved: boolean;
  }>,
): void {
  if (!resources.containersRemoved) {
    throw new Error(
      "Nested grading container removal could not be confirmed after native process exit.",
    );
  }
  if (!resources.stagingDirsRemoved) {
    throw new Error(
      "Host grading staging directory removal could not be confirmed after grading container exit.",
    );
  }
}

/** Confirms group exit, grading container removal, and staging dir cleanup. */
async function _confirmNativeCleanup(
  child: ReturnType<typeof spawn>,
  invocation: Readonly<NativeProcessInvocation>,
  forceImmediateKill: boolean,
): Promise<void> {
  const groupExited = await ensureProcessGroupExited(child, {
    forceImmediateKill,
    graceMs: invocation.cleanupGraceMs ?? ABORT_KILL_GRACE_MS,
    killConfirmMs: invocation.cleanupKillConfirmMs,
  });
  const resources = await _verifyRecordedGradingResources(invocation);
  if (!groupExited) {
    throw new Error(
      `Native process group ${child.pid ?? "unknown"} remained alive after SIGKILL cleanup.`,
    );
  }
  _assertRecordedGradingResourcesRemoved(resources);
}

/** Wraps an error or rejects with a cleanup-confirmation failure. */
function _toNativeCleanupError(
  cleanupError: unknown,
  primaryError?: Error,
): Error {
  const detail =
    cleanupError instanceof Error
      ? cleanupError.message
      : "cleanup confirmation failed";
  if (primaryError !== undefined) {
    return new Error(`${primaryError.message}; ${detail}`, {
      cause: primaryError,
    });
  }
  return cleanupError instanceof Error
    ? cleanupError
    : new Error("Native process cleanup confirmation failed.");
}

/** Captures UTF-8 stdout and stderr chunks from a spawned native child. */
function _captureNativeOutput(child: ReturnType<typeof spawn>): {
  getOutput: () => { stdout: string; stderr: string };
} {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  return {
    getOutput: () => {
      return { stdout, stderr };
    },
  };
}

const CONFIRMED_CLEANUP_PRIMARY_ERRORS = new WeakSet<object>();

/** Marks a primary spawn error whose process/resource cleanup succeeded. */
function _markConfirmedCleanupPrimaryError(error: unknown): void {
  if (typeof error === "object" && error !== null) {
    CONFIRMED_CLEANUP_PRIMARY_ERRORS.add(error);
  }
}

/** Returns true iff `error` is a primary spawn error with confirmed cleanup. */
function _isConfirmedCleanupPrimaryError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    CONFIRMED_CLEANUP_PRIMARY_ERRORS.has(error)
  );
}

/** Invokes `runner`, converting any synchronous throw into a rejected promise. */
function _invokeNativeRunner(
  runner: NativeProcessRunner,
  invocation: Readonly<NativeProcessInvocation>,
): Promise<NativeProcessResult> {
  try {
    return runner(invocation);
  } catch (error: unknown) {
    return Promise.reject(error);
  }
}

/** Confirms cleanup after child error/close and settles the run promise. */
function _finalizeNativeChildExit(options: {
  child: ReturnType<typeof spawn>;
  invocation: Readonly<NativeProcessInvocation>;
  forceImmediateKill: boolean;
  onConfirmed: () => void;
  primaryError?: Error;
  reject: (reason: unknown) => void;
}): void {
  void _confirmNativeCleanup(
    options.child,
    options.invocation,
    options.forceImmediateKill,
  ).then(
    () => {
      options.onConfirmed();
    },
    (cleanupError: unknown) => {
      options.reject(_toNativeCleanupError(cleanupError, options.primaryError));
    },
  );
}

type NativeChildSettlementOptions = {
  child: ReturnType<typeof spawn>;
  invocation: Readonly<NativeProcessInvocation>;
  capture: Readonly<{ getOutput: () => { stdout: string; stderr: string } }>;
  cleanupTimers: () => void;
  resolvePromise: (result: NativeProcessResult) => void;
  reject: (reason: unknown) => void;
};

/** Wires `error` and `close` cleanup confirmation handlers onto `child`. */
function _attachNativeChildSettlement(
  options: Readonly<NativeChildSettlementOptions>,
): void {
  let settled = false;
  const settleOnce = (
    forceImmediateKill: boolean,
    onConfirmed: () => void,
    primaryError?: Error,
  ): void => {
    if (settled) {
      return;
    }
    settled = true;
    options.cleanupTimers();
    _finalizeNativeChildExit({
      child: options.child,
      invocation: options.invocation,
      forceImmediateKill,
      primaryError,
      reject: options.reject,
      onConfirmed,
    });
  };
  options.child.once("error", (error) => {
    settleOnce(
      true,
      () => {
        _markConfirmedCleanupPrimaryError(error);
        options.reject(error);
      },
      error,
    );
  });
  options.child.once("close", (code) => {
    settleOnce(false, () => {
      options.resolvePromise({
        exitCode: code,
        ...options.capture.getOutput(),
      });
    });
  });
}

/** Confirms recorded resources after a synchronous no-child `spawn` error. */
function _finalizeNoChildSpawnError(
  invocation: Readonly<NativeProcessInvocation>,
  spawnError: unknown,
  reject: (reason: unknown) => void,
): void {
  const primaryError = spawnError instanceof Error ? spawnError : undefined;
  void _verifyRecordedGradingResources(invocation)
    .then((resources) => {
      _assertRecordedGradingResourcesRemoved(resources);
    })
    .then(
      () => {
        _markConfirmedCleanupPrimaryError(spawnError);
        reject(spawnError);
      },
      (cleanupError: unknown) => {
        reject(_toNativeCleanupError(cleanupError, primaryError));
      },
    );
}

/** Default native process runner spawning `uvx` directly without a shell. */
export function spawnNativeProcess(
  invocation: Readonly<NativeProcessInvocation>,
): Promise<NativeProcessResult> {
  if (invocation.signal?.aborted === true) {
    return Promise.resolve({ exitCode: null, stdout: "", stderr: "" });
  }
  return new Promise((resolvePromise, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(invocation.command, invocation.argv, {
        cwd: invocation.cwd,
        env: invocation.env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (spawnError: unknown) {
      _finalizeNoChildSpawnError(invocation, spawnError, reject);
      return;
    }
    _attachNativeChildSettlement({
      child,
      invocation,
      capture: _captureNativeOutput(child),
      cleanupTimers: _bindNativeChildTimers(child, invocation.signal),
      resolvePromise,
      reject,
    });
  });
}

/** Runs one native process with teardown registration before side effects. */
export async function runTrackedNativeProcess(options: {
  runner: NativeProcessRunner;
  invocation: Readonly<NativeProcessInvocation>;
  abortLabel: string;
  onTeardownRegistered?: (
    teardown: () => Promise<void>,
  ) => void | Promise<void>;
}): Promise<NativeProcessResult> {
  let cleanupError: unknown;
  let hasCleanupError = false;
  let processSettled: Promise<void> = Promise.resolve();
  await options.onTeardownRegistered?.(async () => {
    await processSettled;
    if (hasCleanupError) {
      throw cleanupError;
    }
  });
  if (options.invocation.signal?.aborted === true) {
    throw new Error(`${options.abortLabel} aborted before launch.`);
  }
  const runPromise = _invokeNativeRunner(options.runner, options.invocation);
  processSettled = runPromise.then(
    () => {},
    (error: unknown) => {
      if (!_isConfirmedCleanupPrimaryError(error)) {
        cleanupError = error;
        hasCleanupError = true;
      }
    },
  );
  return runPromise;
}

/** Gets optional host `DOCKER_HOST` for inner offline `smevals` runs. */
function _getInnerDockerHost(
  options: Readonly<{ dockerHost?: string; runProcess?: NativeProcessRunner }>,
): Promise<string | undefined> {
  if (options.dockerHost !== undefined) {
    return getDockerHostFromEnv({ explicit: options.dockerHost });
  }
  return options.runProcess === undefined
    ? getDockerHostFromEnv()
    : Promise.resolve(undefined);
}

/** Gets optional `UV_PYTHON_INSTALL_DIR` for offline `uvx smevals`. */
function _getInnerUvPythonInstallDir(
  options: Readonly<{
    uvPythonInstallDir?: string;
    runProcess?: NativeProcessRunner;
  }>,
): Promise<string | undefined> {
  if (options.uvPythonInstallDir !== undefined) {
    return getUvPythonInstallDirFromEnv({
      explicit: options.uvPythonInstallDir,
    });
  }
  return options.runProcess === undefined
    ? getUvPythonInstallDirFromEnv()
    : Promise.resolve(undefined);
}

/** Resolves optional `dockerHost` and `uvPythonInstallDir` for inner runs. */
export async function getInnerToolingPaths(
  options: Readonly<{
    dockerHost?: string;
    uvPythonInstallDir?: string;
    runProcess?: NativeProcessRunner;
  }>,
): Promise<{ dockerHost?: string; uvPythonInstallDir?: string }> {
  const [dockerHost, uvPythonInstallDir] = await Promise.all([
    _getInnerDockerHost(options),
    _getInnerUvPythonInstallDir(options),
  ]);
  return { dockerHost, uvPythonInstallDir };
}
