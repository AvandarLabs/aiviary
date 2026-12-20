import { spawn } from "node:child_process";
import { isAbsolute, join, relative, sep } from "node:path";
import { INNER_EVAL_NAME } from "../fixtures/fixtures.ts";
import { SNAPSHOT_DIR_NAME } from "../innerGrade/innerGrade.ts";
import {
  assertCanonicalDirectory,
  pathExistsNoFollow,
} from "../shared/fsNoFollow.ts";
import {
  ensureProcessGroupExited,
  signalProcessGroup,
} from "../shared/processGroup.ts";
import {
  buildDefaultHostToolPath,
  getDockerHostFromEnv,
  getUvPythonInstallDirFromEnv,
} from "../supervisor/docker.ts";
import {
  CONTROL_RUNS_ENV,
  CONTROL_SOCKET_ENV,
  CONTROL_TOKEN_ENV,
  DEFAULT_CLI_TIMEOUT_MS,
  DEFAULT_GRADER_NAME,
  GRADER_IMAGE_ENV,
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

/** Default native process runner spawning `uvx` directly without a shell. */
export function spawnNativeProcess(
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
      detached: process.platform !== "win32",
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
      void ensureProcessGroupExited(child, { forceImmediateKill: true }).then(
        () => {
          reject(error);
        },
      );
    });
    child.once("close", (code) => {
      cleanup();
      void ensureProcessGroupExited(child, {
        graceMs: ABORT_KILL_GRACE_MS,
      }).then(() => {
        resolvePromise({ exitCode: code, stdout, stderr });
      });
    });
  });
}

/** Runs one native process with teardown registration before side effects. */
export async function runTrackedNativeProcess(options: {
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
