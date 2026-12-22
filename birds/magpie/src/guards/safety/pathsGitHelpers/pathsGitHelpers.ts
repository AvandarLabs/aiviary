import { execFile } from "node:child_process";
import {
  access,
  constants as fsConstants,
  lstat,
  realpath,
} from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { WorkspaceGitInfo } from "../safety.types.ts";
import {
  decodeStrictUtf8Bytes,
  getErrnoCodeFromError,
  makePrefixesFromNormalizedPath,
} from "./fsProbeHelpers.ts";

const _execFileAsync = promisify(execFile);

const _GIT_TIMEOUT_MS = 5_000;
const _GIT_MAX_BUFFER_BYTES = 64 * 1024;
const _GIT_ALLOWED_ENV_KEYS = ["PATH", "TZ"] as const;

/** Result of bounded read-only Git administration root inspection. */
export type GitAdminDirStatus =
  | { status: "inside"; gitDir: string; gitCommonDir: string }
  | { status: "outside" }
  | { status: "indeterminate"; reason: string };

/** Result of bounded read-only Git worktree root discovery. */
export type GitWorktreeRootResult =
  | { status: "worktree"; topLevel: string; gitDir: string }
  | { status: "none" }
  | { status: "indeterminate"; reason: string };

/** Builds a clean read-only environment for bounded Git discovery commands. */
function _buildSanitizedGitEnv(
  baseEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const sourceEnv = baseEnv ?? process.env;
  const inheritedEntries = _GIT_ALLOWED_ENV_KEYS.flatMap((key) => {
    const value = sourceEnv[key];
    return value !== undefined ? [[key, value] as const] : [];
  });
  return {
    LC_ALL: "C",
    LANG: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
    ...Object.fromEntries(inheritedEntries),
  };
}

/** Reads stderr text from an `execFile` rejection if available. */
function _readStderr(error: unknown): string {
  if (typeof error === "object" && error !== null && "stderr" in error) {
    if (typeof error.stderr === "string") {
      return error.stderr;
    }
    if (error.stderr instanceof Uint8Array) {
      return Buffer.from(error.stderr).toString("utf8");
    }
  }
  return "";
}

/** Splits exact raw lines from git stdout, preserving pathname bytes. */
function _parseExactGitStdoutLines(
  options: Readonly<{ stdout: string; expectedCount: number }>,
): string[] | undefined {
  const { stdout, expectedCount } = options;
  if (!stdout.endsWith("\n")) {
    return undefined;
  }
  const isWindows = process.platform === "win32";
  const withoutFinalNewline =
    isWindows && stdout.endsWith("\r\n")
      ? stdout.slice(0, -2)
      : stdout.slice(0, -1);
  const lines = isWindows
    ? withoutFinalNewline.split(/\r?\n/)
    : withoutFinalNewline.split("\n");
  const hasEmptyLine = lines.some((line) => {
    return line.length === 0;
  });
  return lines.length === expectedCount && !hasEmptyLine ? lines : undefined;
}

/** Runs bounded `git rev-parse` in buffer mode and parses exact raw lines. */
async function _runGitRevParseLines(
  options: Readonly<{
    dir: string;
    args: readonly string[];
    env: Readonly<Record<string, string>>;
    expectedLines: number;
  }>,
): Promise<string[] | undefined> {
  const result = await _execFileAsync(
    "git",
    [
      "--no-optional-locks",
      "-c",
      "core.fsmonitor=false",
      "rev-parse",
      ...options.args,
    ],
    {
      cwd: options.dir,
      env: options.env,
      timeout: _GIT_TIMEOUT_MS,
      maxBuffer: _GIT_MAX_BUFFER_BYTES,
      encoding: "buffer",
    },
  );
  const stdoutText = decodeStrictUtf8Bytes(result.stdout);
  return _parseExactGitStdoutLines({
    stdout: stdoutText,
    expectedCount: options.expectedLines,
  });
}

/** Discovers Git admin dirs when `dir` sits inside a `.git` or bare repo. */
async function _discoverBareOrGitDir(
  options: Readonly<{ dir: string; env: Readonly<Record<string, string>> }>,
): Promise<WorkspaceGitInfo> {
  try {
    const lines = await _runGitRevParseLines({
      dir: options.dir,
      args: ["--is-inside-git-dir", "--git-dir", "--git-common-dir"],
      env: options.env,
      expectedLines: 3,
    });
    if (lines === undefined || lines[0] !== "true") {
      return { status: "error", reason: "Unexpected git rev-parse output." };
    }
    const gitDir = await realpath(resolve(options.dir, lines[1] ?? ""));
    const gitCommonDir = await realpath(resolve(options.dir, lines[2] ?? ""));
    return { status: "repo", topLevel: gitDir, gitDir, gitCommonDir };
  } catch {
    return { status: "error", reason: "Git repository inspection failed." };
  }
}

/**
 * Runs bounded read-only Git discovery from `dir`, distinguishing confirmed
 * non-repositories from malformed or failing Git environments.
 *
 * Called by `createWorkspace`, `enumerateDetailed`, and `gitActionClassifyHelpers`.
 */
export async function discoverGitRoots(
  dir: string,
  baseEnv?: Readonly<Record<string, string>>,
): Promise<WorkspaceGitInfo> {
  const env = _buildSanitizedGitEnv(baseEnv);
  try {
    const lines = await _runGitRevParseLines({
      dir,
      args: ["--show-toplevel", "--git-dir", "--git-common-dir"],
      env,
      expectedLines: 3,
    });
    if (lines === undefined) {
      return {
        status: "error",
        reason: "Incomplete or ambiguous git rev-parse output.",
      };
    }
    const [topLevel, gitDir, gitCommonDir] = await Promise.all([
      realpath(resolve(dir, lines[0] ?? "")),
      realpath(resolve(dir, lines[1] ?? "")),
      realpath(resolve(dir, lines[2] ?? "")),
    ]);
    return { status: "repo", topLevel, gitDir, gitCommonDir };
  } catch (error: unknown) {
    const stderr = _readStderr(error);
    if (stderr.includes("not a git repository (or any of the parent")) {
      return { status: "none" };
    }
    if (stderr.includes("must be run in a work tree")) {
      return _discoverBareOrGitDir({ dir, env });
    }
    return { status: "error", reason: "Git repository inspection failed." };
  }
}

/** Checks whether an `execFile` error confirms `dir` is outside any Git repo. */
function _isConfirmedNotGitRepoError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const code = "code" in error ? error.code : undefined;
  const killed = "killed" in error ? error.killed : false;
  const stderr = _readStderr(error);
  return (
    code === 128 &&
    killed !== true &&
    stderr.includes("not a git repository (or any of the parent")
  );
}

/** Checks whether a path entry exists, is missing, or failed inspection. */
async function _probePathEntryState(
  entryPath: string,
): Promise<"present" | "missing" | "error"> {
  try {
    await lstat(entryPath);
    return "present";
  } catch (error: unknown) {
    const code = getErrnoCodeFromError(error);
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "error";
  }
}

/** Checks whether `dir` has Git administration markers (`HEAD` + store). */
async function _checkGitAdminCandidate(
  dir: string,
): Promise<"candidate" | "outside" | "indeterminate"> {
  const headPath = join(dir, "HEAD");
  const headState = await _probePathEntryState(headPath);
  if (headState !== "present") {
    return headState === "missing" ? "outside" : "indeterminate";
  }
  const [objectsState, commondirState] = await Promise.all([
    _probePathEntryState(join(dir, "objects")),
    _probePathEntryState(join(dir, "commondir")),
  ]);
  if (objectsState === "error" || commondirState === "error") {
    return "indeterminate";
  }
  if (objectsState === "missing" && commondirState === "missing") {
    return "outside";
  }
  try {
    await access(headPath, fsConstants.R_OK);
  } catch (error: unknown) {
    const code = getErrnoCodeFromError(error);
    if (code === "EACCES" || code === "EPERM") {
      return "indeterminate";
    }
  }
  return "candidate";
}

/** Builds a sanitized Git environment with an optional ceiling directory. */
function _buildBoundedGitAdminEnv(
  options: Readonly<{ dir: string; baseEnv?: Record<string, string> }>,
): Record<string, string> {
  const parent = dirname(options.dir);
  return {
    ..._buildSanitizedGitEnv(options.baseEnv),
    ...(parent !== options.dir && !parent.includes(":")
      ? { GIT_CEILING_DIRECTORIES: parent }
      : {}),
  };
}

/** Runs bounded `git rev-parse` for a marker-positive Git admin candidate. */
async function _runGitAdminRevParse(
  options: Readonly<{ dir: string; baseEnv?: Record<string, string> }>,
): Promise<GitAdminDirStatus> {
  try {
    const lines = await _runGitRevParseLines({
      dir: options.dir,
      args: ["--is-inside-git-dir", "--git-dir", "--git-common-dir"],
      env: _buildBoundedGitAdminEnv(options),
      expectedLines: 3,
    });
    if (lines === undefined || lines[0] !== "true") {
      return {
        status: "indeterminate",
        reason:
          "Git administration inspection was inconclusive for marker-positive directory.",
      };
    }
    const [gitDir, gitCommonDir] = await Promise.all([
      realpath(resolve(options.dir, lines[1] ?? "")),
      realpath(resolve(options.dir, lines[2] ?? "")),
    ]);
    return { status: "inside", gitDir, gitCommonDir };
  } catch {
    return {
      status: "indeterminate",
      reason: "Git administration inspection failed or was inconclusive.",
    };
  }
}

/**
 * Determines via bounded read-only markers and `git rev-parse` whether `dir`
 * itself is a Git administration root (bare repository, `.git` directory,
 * separate gitdir, or linked worktree admin directory).
 *
 * Called by `inspectDirectoryGitAdminStatus`, `descendantScanHelpers`, and
 * `createNestedRepoChecker`.
 */
export async function inspectGitAdminRoot(
  dir: string,
  baseEnv?: Readonly<Record<string, string>>,
): Promise<GitAdminDirStatus> {
  const candidate = await _checkGitAdminCandidate(dir);
  if (candidate === "outside") {
    return { status: "outside" };
  }
  if (candidate === "indeterminate") {
    return {
      status: "indeterminate",
      reason: "Failed to inspect directory for Git administration metadata.",
    };
  }
  return _runGitAdminRevParse({ dir, baseEnv });
}

/**
 * Checks whether an existing directory sits at or inside any Git
 * administration root, carrying inspection failures as `indeterminate`.
 *
 * Called by `classifyMutationTarget` before admitting writes or edits.
 */
export async function inspectDirectoryGitAdminStatus(
  dir: string,
  baseEnv?: Readonly<Record<string, string>>,
): Promise<GitAdminDirStatus> {
  const candidates = makePrefixesFromNormalizedPath(dir).reverse();
  for (const candidate of candidates) {
    const outcome = await inspectGitAdminRoot(candidate, baseEnv);
    if (outcome.status !== "outside") {
      return outcome;
    }
  }
  return { status: "outside" };
}

/** Checks whether `ancestorDir` equals `targetDir` or an ancestor of it. */
async function _isSameOrAncestorDir(
  options: Readonly<{ ancestorDir: string; targetDir: string }>,
): Promise<boolean> {
  const { ancestorDir, targetDir } = options;
  const prefix = ancestorDir.endsWith(sep)
    ? ancestorDir
    : `${ancestorDir}${sep}`;
  if (targetDir === ancestorDir || targetDir.startsWith(prefix)) {
    return true;
  }
  const ancestorStats = await lstat(ancestorDir, { bigint: true });
  const prefixes = makePrefixesFromNormalizedPath(targetDir).reverse();
  for (const candidate of prefixes) {
    try {
      const stats = await lstat(candidate, { bigint: true });
      if (stats.dev === ancestorStats.dev && stats.ino === ancestorStats.ino) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}

/**
 * Discovers the effective Git worktree root for `dir`, distinguishing a real
 * worktree from a non-repository, bare/git-dir context, or Git error.
 *
 * Called by `gitActionClassifyHelpers` when authorizing `git reset --hard`.
 */
export async function discoverGitWorktreeRoot(
  dir: string,
  baseEnv?: Readonly<Record<string, string>>,
): Promise<GitWorktreeRootResult> {
  try {
    const lines = await _runGitRevParseLines({
      dir,
      args: ["--is-inside-work-tree", "--show-toplevel", "--git-dir"],
      env: _buildSanitizedGitEnv(baseEnv),
      expectedLines: 3,
    });
    if (lines === undefined || lines[0] !== "true") {
      return {
        status: "indeterminate",
        reason: "Target directory is not inside a Git worktree.",
      };
    }
    const [realDir, topLevel, gitDir] = await Promise.all([
      realpath(dir),
      realpath(resolve(dir, lines[1] ?? "")),
      realpath(resolve(dir, lines[2] ?? "")),
    ]);
    const isContained = await _isSameOrAncestorDir({
      ancestorDir: topLevel,
      targetDir: realDir,
    });
    return isContained
      ? { status: "worktree", topLevel, gitDir }
      : {
          status: "indeterminate",
          reason:
            "Resolved Git worktree root does not contain target directory.",
        };
  } catch (error: unknown) {
    return _isConfirmedNotGitRepoError(error)
      ? { status: "none" }
      : {
          status: "indeterminate",
          reason: "Git worktree root inspection failed.",
        };
  }
}
