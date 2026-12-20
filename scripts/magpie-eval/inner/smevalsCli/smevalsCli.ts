import { isAbsolute, join, relative, sep } from "node:path";
import { INNER_EVAL_NAME } from "../../fixtures/fixtures.ts";
import { SNAPSHOT_DIR_NAME } from "../../innerGrade/innerGrade.ts";
import {
  assertCanonicalDirectory,
  pathExistsNoFollow,
} from "../../shared/fsNoFollow.ts";
import {
  buildDefaultHostToolPath,
  getCanonicalDockerMountTempRootFromEnv,
  getDockerHostFromEnv,
  getUvPythonInstallDirFromEnv,
} from "../../supervisor/docker.ts";
import {
  CONTROL_RUNS_ENV,
  CONTROL_SOCKET_ENV,
  CONTROL_TOKEN_ENV,
  DEFAULT_GRADER_NAME,
  GRADER_CONTAINERS_FILE_ENV,
  GRADER_IMAGE_ENV,
  GRADER_STAGING_DIRS_FILE_ENV,
  GRADER_STAGING_ROOT_ENV,
  SMEVALS_PIN,
  STAGED_NODE_ENV,
} from "../innerTypes.ts";
import type {
  BuildSmevalsRunArgvOptions,
  BuildSmevalsToolEnvOptions,
  NativeProcessRunner,
} from "../innerTypes.ts";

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
  const graderStagingRoot =
    options.graderStagingRoot ??
    getCanonicalDockerMountTempRootFromEnv(options.dockerMountTempRootOptions);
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
