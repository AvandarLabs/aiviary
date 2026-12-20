import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath, rm } from "node:fs/promises";
import { basename, dirname, isAbsolute } from "node:path";
import { promisify } from "node:util";
import { INNER_FIXTURE_IDS } from "../../fixtures/fixtures.ts";
import { getErrorCode, readRegularNoFollow } from "../../shared/fsNoFollow.ts";
import {
  getCanonicalDockerMountTempRootFromEnv,
  getDockerMountTempRootFromEnv,
} from "../../supervisor/docker.ts";
import { CONTAINER_ID_RE } from "../innerGradeTypes.ts";

const execFileAsync = promisify(execFile);
const DOCKER_RM_TIMEOUT_MS = 10_000 as const;
const DOCKER_INSPECT_TIMEOUT_MS = 5_000 as const;
const DOCKER_NO_SUCH_CONTAINER_RE = /no such (?:object|container)/i;
const STAGING_DIR_LEAF_RE = /^magpie-grade-[a-z0-9-]+-[A-Za-z0-9._-]+$/;

/** Validates host bind path syntax (absolute, no colons or traversal). */
export function assertSafeDockerBindPath(
  hostPath: string,
  label: string,
): void {
  if (
    hostPath === "" ||
    hostPath.includes("\0") ||
    hostPath.includes(":") ||
    !isAbsolute(hostPath) ||
    hostPath.split(/[/\\]/).includes("..")
  ) {
    throw new Error(
      `${label} must be an absolute path without colons or traversal segments.`,
    );
  }
}

/** Extracts combined stderr/message text from a failed `execFile` error. */
function _readExecErrorOutput(error: unknown): string {
  if (typeof error !== "object" || error === null) {
    return "";
  }
  const record = error as { stderr?: unknown; message?: unknown };
  const stderr = typeof record.stderr === "string" ? record.stderr : "";
  const message = typeof record.message === "string" ? record.message : "";
  return `${stderr}\n${message}`;
}

/** Confirms via `docker inspect` that `containerName` no longer exists. */
async function _isDockerContainerAbsent(
  containerName: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<boolean> {
  if (!CONTAINER_ID_RE.test(containerName)) {
    return false;
  }
  try {
    await execFileAsync(
      "docker",
      ["inspect", "--format", "{{.State.Running}}", containerName],
      { env, timeout: DOCKER_INSPECT_TIMEOUT_MS },
    );
    return false;
  } catch (error: unknown) {
    return DOCKER_NO_SUCH_CONTAINER_RE.test(_readExecErrorOutput(error));
  }
}

/**
 * Forces removal of a grading container and confirms it is no longer present.
 * Called during timeout/abort cleanup in `dockerGrader` and post-exit cleanup
 * verification in `nativeProcessRunnerHelpers`.
 *
 * @param options Validated container name and optional Docker environment map.
 * @returns `true` only when removal succeeds and container absence is verified.
 */
export async function removeAndConfirmDockerContainer(
  options: Readonly<{
    containerName: string;
    env?: Readonly<Record<string, string | undefined>>;
  }>,
): Promise<boolean> {
  const { containerName, env = process.env } = options;
  if (!CONTAINER_ID_RE.test(containerName)) {
    return false;
  }
  // Issue `docker rm -f` (treating already-removed as accepted), then verify
  // absence with `docker inspect` so cleanup fails closed if it lingers.
  const rmAccepted = await (async () => {
    try {
      await execFileAsync("docker", ["rm", "-f", containerName], {
        env,
        timeout: DOCKER_RM_TIMEOUT_MS,
      });
      return true;
    } catch (error: unknown) {
      return DOCKER_NO_SUCH_CONTAINER_RE.test(_readExecErrorOutput(error));
    }
  })();
  const absent = await _isDockerContainerAbsent(containerName, env);
  return rmAccepted && absent;
}

/** Validates an outer-owned tracking file path without traversal. */
function _assertSafeTrackingFilePath(filePath: string, label: string): void {
  if (
    filePath === "" ||
    filePath.includes("\0") ||
    !isAbsolute(filePath) ||
    filePath.split(/[/\\]/).includes("..")
  ) {
    throw new Error(
      `${label} path must be an absolute path without traversal.`,
    );
  }
}

/** Checks whether `leaf` matches an inner grading staging directory name. */
function _isValidGradingStagingDirLeaf(leaf: string): boolean {
  return (
    STAGING_DIR_LEAF_RE.test(leaf) &&
    INNER_FIXTURE_IDS.some((id) => {
      return leaf.startsWith(`magpie-grade-${id}-`);
    })
  );
}

/** Appends one validated line to a private outer-owned tracking file. */
async function _appendTrackingLine(
  filePath: string,
  line: string,
  label: string,
): Promise<void> {
  _assertSafeTrackingFilePath(filePath, label);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_APPEND |
    fsConstants.O_CREAT |
    fsConstants.O_NOFOLLOW;
  const handle = await open(filePath, flags, 0o600);
  try {
    await handle.write(`${line}\n`, undefined, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Records a grading container name in the outer-owned tracking file before
 * launching Docker so parent cleanup can reap it if the child is killed.
 *
 * @param options Tracking file path and validated grading container name.
 */
export async function recordGradingContainerName(
  options: Readonly<{ containersFile: string; containerName: string }>,
): Promise<void> {
  if (!CONTAINER_ID_RE.test(options.containerName)) {
    throw new Error(`Invalid grading container name: ${options.containerName}`);
  }
  await _appendTrackingLine(
    options.containersFile,
    options.containerName,
    "Grader containers file",
  );
}

/**
 * Records a host grading staging directory right after creation so outer
 * cleanup can delete leftovers if the grading child is killed mid-run.
 *
 * @param options Tracking file path and canonical host staging directory path.
 */
export async function recordGradingStagingDir(
  options: Readonly<{ stagingDirsFile: string; stageRoot: string }>,
): Promise<void> {
  const { stagingDirsFile, stageRoot } = options;
  if (
    stageRoot === "" ||
    stageRoot.includes("\0") ||
    stageRoot.includes("\n") ||
    !isAbsolute(stageRoot) ||
    stageRoot.split(/[/\\]/).includes("..") ||
    !_isValidGradingStagingDirLeaf(basename(stageRoot))
  ) {
    throw new Error("Invalid grading staging directory path.");
  }
  await _appendTrackingLine(
    stagingDirsFile,
    stageRoot,
    "Grader staging dirs file",
  );
}

/** Parses unique non-empty lines from a recorded tracking-file buffer. */
function _parseRecordedLines(rawBytes: Buffer): string[] {
  return [
    ...new Set(
      rawBytes
        .toString("utf8")
        .split("\n")
        .map((line) => {
          return line.trim();
        })
        .filter((line) => {
          return line !== "";
        }),
    ),
  ];
}

/**
 * Ensures every grading container logged in `containersFile` is gone after a
 * native inner grading process exits. Called by `nativeProcessRunnerHelpers`
 * during post-exit cleanup confirmation.
 *
 * @param options Outer-owned containers tracking file and optional env map.
 * @returns `true` when absent/empty or all recorded containers are gone.
 */
export async function ensureRecordedGradingContainersRemoved(
  options: Readonly<{
    containersFile: string;
    env?: Readonly<Record<string, string | undefined>>;
  }>,
): Promise<boolean> {
  const { containersFile, env } = options;
  _assertSafeTrackingFilePath(containersFile, "Grader containers file");
  let rawBytes: Buffer;
  try {
    rawBytes = await readRegularNoFollow(
      containersFile,
      "grader containers file",
    );
  } catch (error: unknown) {
    return getErrorCode(error) === "ENOENT";
  }
  const names = _parseRecordedLines(rawBytes);
  if (names.length === 0) {
    return true;
  }
  if (
    names.some((name) => {
      return !CONTAINER_ID_RE.test(name);
    })
  ) {
    return false;
  }
  const results = await Promise.all(
    names.map(async (containerName) => {
      if (await _isDockerContainerAbsent(containerName, env)) {
        return true;
      }
      return removeAndConfirmDockerContainer({ containerName, env });
    }),
  );
  return results.every(Boolean);
}

/** Gets one canonical non-symlink staging mount root for verification. */
async function _getExpectedStagingParent(
  explicitRoot?: string,
): Promise<string | undefined> {
  if (explicitRoot !== undefined) {
    try {
      assertSafeDockerBindPath(explicitRoot, "stagingMountRoot");
    } catch {
      return undefined;
    }
    try {
      const stats = await lstat(explicitRoot);
      if (stats.isSymbolicLink() || !stats.isDirectory()) {
        return undefined;
      }
      const canonical = await realpath(explicitRoot);
      return canonical === explicitRoot ? canonical : undefined;
    } catch (error: unknown) {
      if (getErrorCode(error) !== "ENOENT" || process.platform !== "darwin") {
        return undefined;
      }
      try {
        const defaultDarwinRoot = getCanonicalDockerMountTempRootFromEnv();
        return explicitRoot === defaultDarwinRoot ? explicitRoot : undefined;
      } catch {
        return undefined;
      }
    }
  }
  const lexicalBase = getDockerMountTempRootFromEnv();
  const canonicalBase = await realpath(lexicalBase).catch((error: unknown) => {
    return getErrorCode(error) === "ENOENT" ? undefined : Promise.reject(error);
  });
  return canonicalBase ?? lexicalBase;
}

/** Validates, removes, and confirms absence of one host grading staging dir. */
async function _removeAndConfirmStagingDir(
  stageRoot: string,
  expectedParent: string,
): Promise<boolean> {
  if (
    stageRoot === "" ||
    stageRoot.includes("\0") ||
    !isAbsolute(stageRoot) ||
    stageRoot.split(/[/\\]/).includes("..") ||
    !_isValidGradingStagingDirLeaf(basename(stageRoot))
  ) {
    return false;
  }
  if (dirname(stageRoot) !== expectedParent) {
    return false;
  }
  let stats;
  try {
    stats = await lstat(stageRoot);
  } catch (error: unknown) {
    return getErrorCode(error) === "ENOENT";
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    return false;
  }
  try {
    await rm(stageRoot, { recursive: true, force: true });
  } catch {
    return false;
  }
  try {
    await lstat(stageRoot);
    return false;
  } catch (error: unknown) {
    return getErrorCode(error) === "ENOENT";
  }
}

/**
 * Ensures every host grading staging directory recorded in `stagingDirsFile`
 * has been removed after grading containers exit. Called by
 * `nativeProcessRunnerHelpers` during outer cleanup verification.
 *
 * @param options Tracking file path and optional canonical staging mount root.
 * @returns `true` when absent/empty or every recorded staging dir is gone.
 */
export async function ensureRecordedGradingStagingDirsRemoved(
  options: Readonly<{
    stagingDirsFile: string;
    stagingMountRoot?: string;
  }>,
): Promise<boolean> {
  const { stagingDirsFile, stagingMountRoot } = options;
  _assertSafeTrackingFilePath(stagingDirsFile, "Grader staging dirs file");
  let rawBytes: Buffer;
  try {
    rawBytes = await readRegularNoFollow(
      stagingDirsFile,
      "grader staging dirs file",
    );
  } catch (error: unknown) {
    return getErrorCode(error) === "ENOENT";
  }
  const dirs = _parseRecordedLines(rawBytes);
  if (dirs.length === 0) {
    return true;
  }
  // Reject recorded paths outside the trusted canonical mount root.
  const expectedParent = await _getExpectedStagingParent(stagingMountRoot);
  if (expectedParent === undefined) {
    return false;
  }
  const results = await Promise.all(
    dirs.map((stageRoot) => {
      return _removeAndConfirmStagingDir(stageRoot, expectedParent);
    }),
  );
  return results.every(Boolean);
}
