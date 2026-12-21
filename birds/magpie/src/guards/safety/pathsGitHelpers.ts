import { execFile } from "node:child_process";
import {
  access,
  constants as fsConstants,
  lstat,
  opendir,
  readlink,
  realpath,
} from "node:fs/promises";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  resolve,
  sep,
} from "node:path";
import { promisify } from "node:util";
import type { FileIdentity, WorkspaceGitInfo } from "./safety.types.ts";

const _execFileAsync = promisify(execFile);

const _GIT_TIMEOUT_MS = 5_000;
const _GIT_MAX_BUFFER_BYTES = 64 * 1024;
const _MAX_CASE_PROBE_ENTRIES = 16;

const _DARWIN_SYSTEM_LINKS: Readonly<Record<string, string>> = {
  "/var": "private/var",
  "/tmp": "private/tmp",
  "/etc": "private/etc",
};

const _GIT_ALLOWED_ENV_KEYS: readonly string[] = ["PATH", "TZ"];
const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/** Strictly decodes raw UTF-8 path bytes, throwing on invalid sequences. */
export function decodeStrictUtf8Bytes(rawBytes: Readonly<Uint8Array>): string {
  try {
    return _STRICT_UTF8_DECODER.decode(rawBytes);
  } catch (error: unknown) {
    throw new Error("Encountered invalid UTF-8 path encoding.", {
      cause: error,
    });
  }
}

/** Extracts an errno code from an unknown filesystem or process error. */
export function getErrnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Builds a clean read-only environment for bounded Git discovery commands. */
function _buildSanitizedGitEnv(): Record<string, string> {
  const env: Record<string, string> = {
    LC_ALL: "C",
    LANG: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  _GIT_ALLOWED_ENV_KEYS.forEach((key) => {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  });
  return env;
}

/** Returns ancestor prefixes from root down to `normalizedPath`, inclusive. */
export function buildPrefixesFromRoot(normalizedPath: string): string[] {
  const { root } = parse(normalizedPath);
  const remainder = normalizedPath.slice(root.length);
  const parts = remainder.split(sep).filter((part) => {
    return part.length > 0;
  });
  return parts.reduce<string[]>(
    (prefixes, part) => {
      const previous = prefixes[prefixes.length - 1] ?? root;
      return [...prefixes, join(previous, part)];
    },
    [root],
  );
}

/** Checks whether `prefix` is a verified macOS root-owned system symlink. */
async function _isVerifiedDarwinSystemLink(prefix: string): Promise<boolean> {
  if (process.platform !== "darwin") {
    return false;
  }
  const expectedTarget = _DARWIN_SYSTEM_LINKS[prefix];
  if (expectedTarget === undefined) {
    return false;
  }
  try {
    const [stats, target] = await Promise.all([
      lstat(prefix),
      readlink(prefix),
    ]);
    return (
      stats.isSymbolicLink() && stats.uid === 0 && target === expectedTarget
    );
  } catch {
    return false;
  }
}

/** Maps a verified macOS `/var`, `/tmp`, or `/etc` prefix to `/private/...`. */
export async function normalizeDarwinAliasPrefix(
  cleanPath: string,
): Promise<string> {
  if (process.platform !== "darwin") {
    return cleanPath;
  }
  const match = Object.keys(_DARWIN_SYSTEM_LINKS).find((prefix) => {
    return cleanPath === prefix || cleanPath.startsWith(`${prefix}/`);
  });
  if (match === undefined || !(await _isVerifiedDarwinSystemLink(match))) {
    return cleanPath;
  }
  const target = _DARWIN_SYSTEM_LINKS[match];
  return target === undefined
    ? cleanPath
    : join("/", target, cleanPath.slice(match.length));
}

/** Validates an absolute non-root path with no NUL bytes or `..` segments. */
function _assertCleanAbsolutePath(inputPath: string, label: string): string {
  if (inputPath === "" || inputPath.includes("\0") || !isAbsolute(inputPath)) {
    throw new Error(`${label} must be a clean absolute path.`);
  }
  if (inputPath.split(/[/\\]/).includes("..")) {
    throw new Error(`${label} must not contain parent traversal segments.`);
  }
  const normalized = normalize(inputPath);
  const { root } = parse(normalized);
  if (normalized === root) {
    throw new Error(`${label} must not be the filesystem root.`);
  }
  return normalized.endsWith(sep)
    ? normalized.slice(0, -sep.length)
    : normalized;
}

/** Validates one existing directory segment without crossing user symlinks. */
async function _validateDirectorySegment(
  options: Readonly<{
    prefix: string;
    parentCanonical: string;
    label: string;
  }>,
): Promise<string> {
  const { prefix, parentCanonical, label } = options;
  const stats = await lstat(prefix);
  if (stats.isSymbolicLink()) {
    const darwinTarget = _DARWIN_SYSTEM_LINKS[prefix];
    if (
      darwinTarget !== undefined &&
      (await _isVerifiedDarwinSystemLink(prefix))
    ) {
      return join("/", darwinTarget);
    }
    throw new Error(`${label} must not traverse a symlink: ${prefix}`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`${label} contains a non-directory segment: ${prefix}`);
  }
  return join(parentCanonical, basename(prefix));
}

/**
 * Validates that every component of an existing directory path is free of
 * symlinks (except verified macOS root-owned system links) and returns its
 * canonical path.
 */
export async function resolveSafeRealDirectory(
  options: Readonly<{ path: string; label: string }>,
): Promise<string> {
  const normalized = _assertCleanAbsolutePath(options.path, options.label);
  const { root } = parse(normalized);
  const prefixes = buildPrefixesFromRoot(normalized);
  const expectedCanonical = await prefixes
    .slice(1)
    .reduce<Promise<string>>(async (previous, prefix) => {
      const parentCanonical = await previous;
      return _validateDirectorySegment({
        prefix,
        parentCanonical,
        label: options.label,
      });
    }, Promise.resolve(root));
  const actualCanonical = await realpath(normalized);
  if (actualCanonical !== expectedCanonical) {
    throw new Error(`${options.label} canonical path drifted during check.`);
  }
  return actualCanonical;
}

/** Toggles ASCII letter case in a single path component for FS probing. */
function _toggleAsciiCase(name: string): string {
  return [...name]
    .map((character) => {
      if (character >= "a" && character <= "z") {
        return character.toUpperCase();
      }
      if (character >= "A" && character <= "Z") {
        return character.toLowerCase();
      }
      return character;
    })
    .join("");
}

/** Tests whether toggling ASCII case on `targetPath` hits the same inode. */
async function _sameInodeWithToggledCase(
  targetPath: string,
  expectedIdentity: Readonly<FileIdentity>,
): Promise<boolean> {
  const name = basename(targetPath);
  const toggled = _toggleAsciiCase(name);
  if (toggled === name) {
    return false;
  }
  try {
    const toggledStats = await lstat(join(dirname(targetPath), toggled), {
      bigint: true,
    });
    return (
      toggledStats.dev === expectedIdentity.dev &&
      toggledStats.ino === expectedIdentity.ino
    );
  } catch {
    return false;
  }
}

/** Finds an existing same-mount entry inside `dirPath` with ASCII letters. */
async function _findAlphaChildInDir(
  dirPath: string,
  targetDev: bigint,
): Promise<{ path: string; identity: FileIdentity } | undefined> {
  try {
    const dir = await opendir(dirPath);
    let checked = 0;
    try {
      while (checked < _MAX_CASE_PROBE_ENTRIES) {
        const entry = await dir.read();
        if (entry === null) {
          return undefined;
        }
        checked += 1;
        if (!/[A-Za-z]/.test(entry.name)) {
          continue;
        }
        const candidatePath = join(dirPath, entry.name);
        try {
          const childStats = await lstat(candidatePath, { bigint: true });
          if (childStats.dev === targetDev) {
            return {
              path: candidatePath,
              identity: { dev: childStats.dev, ino: childStats.ino },
            };
          }
        } catch {
          continue;
        }
      }
    } finally {
      await dir.close();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Determines whether the filesystem containing existing `dirPath` is
 * case-insensitive using read-only inode comparison without writing files.
 */
export async function detectCaseInsensitive(dirPath: string): Promise<boolean> {
  const dirStats = await lstat(dirPath, { bigint: true });
  const targetDev = dirStats.dev;
  const prefixes = buildPrefixesFromRoot(dirPath).slice(1).reverse();

  const ancestorMatch = await prefixes.reduce<
    Promise<{ found: boolean; isCaseInsensitive: boolean }>
  >(
    async (previous, candidate) => {
      const state = await previous;
      if (state.found || !/[A-Za-z]/.test(basename(candidate))) {
        return state;
      }
      try {
        const stats = await lstat(candidate, { bigint: true });
        if (stats.dev !== targetDev) {
          return state;
        }
        const insensitive = await _sameInodeWithToggledCase(candidate, {
          dev: stats.dev,
          ino: stats.ino,
        });
        return { found: true, isCaseInsensitive: insensitive };
      } catch {
        return state;
      }
    },
    Promise.resolve({ found: false, isCaseInsensitive: false }),
  );
  if (ancestorMatch.found) {
    return ancestorMatch.isCaseInsensitive;
  }
  const child = await _findAlphaChildInDir(dirPath, targetDev);
  if (child === undefined) {
    return false;
  }
  return _sameInodeWithToggledCase(child.path, child.identity);
}

/** Reads stderr text from an `execFile` rejection if available. */
function _readStderr(error: unknown): string {
  if (typeof error === "object" && error !== null && "stderr" in error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === "string") {
      return stderr;
    }
    if (stderr instanceof Uint8Array) {
      return Buffer.from(stderr).toString("utf8");
    }
  }
  return "";
}

/** Splits exact raw lines from git stdout, preserving pathname bytes. */
function _parseExactGitStdoutLines(
  stdout: string,
  expectedCount: number,
): string[] | undefined {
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
    ["--no-optional-locks", "rev-parse", ...options.args],
    {
      cwd: options.dir,
      env: options.env,
      timeout: _GIT_TIMEOUT_MS,
      maxBuffer: _GIT_MAX_BUFFER_BYTES,
      encoding: "buffer",
    },
  );
  const stdoutText = decodeStrictUtf8Bytes(result.stdout);
  return _parseExactGitStdoutLines(stdoutText, options.expectedLines);
}

/** Discovers Git admin dirs when `dir` sits inside a `.git` or bare repo. */
async function _discoverBareOrGitDir(
  dir: string,
  env: Readonly<Record<string, string>>,
): Promise<WorkspaceGitInfo> {
  try {
    const lines = await _runGitRevParseLines({
      dir,
      args: ["--is-inside-git-dir", "--git-dir", "--git-common-dir"],
      env,
      expectedLines: 3,
    });
    if (lines === undefined || lines[0] !== "true") {
      return { status: "error", reason: "Unexpected git rev-parse output." };
    }
    const gitDir = await realpath(resolve(dir, lines[1] ?? ""));
    const gitCommonDir = await realpath(resolve(dir, lines[2] ?? ""));
    return { status: "repo", topLevel: gitDir, gitDir, gitCommonDir };
  } catch {
    return { status: "error", reason: "Git repository inspection failed." };
  }
}

/**
 * Runs bounded read-only Git discovery from `dir`, distinguishing confirmed
 * non-repositories from malformed or failing Git environments.
 */
export async function discoverGitRoots(dir: string): Promise<WorkspaceGitInfo> {
  const env = _buildSanitizedGitEnv();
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
      return _discoverBareOrGitDir(dir, env);
    }
    return { status: "error", reason: "Git repository inspection failed." };
  }
}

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

/** Reads numeric exit code and killed flag from an `execFile` rejection. */
function _isConfirmedNotGitRepoError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const code = "code" in error ? (error as { code?: unknown }).code : undefined;
  const killed =
    "killed" in error ? (error as { killed?: unknown }).killed : false;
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
    const code = getErrnoCode(error);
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
    const code = getErrnoCode(error);
    if (code === "EACCES" || code === "EPERM") {
      return "indeterminate";
    }
  }
  return "candidate";
}

/** Builds a sanitized Git environment with an optional ceiling directory. */
function _buildBoundedGitAdminEnv(dir: string): Record<string, string> {
  const env = _buildSanitizedGitEnv();
  const parent = dirname(dir);
  if (parent !== dir && !parent.includes(":")) {
    env["GIT_CEILING_DIRECTORIES"] = parent;
  }
  return env;
}

/** Runs bounded `git rev-parse` for a marker-positive Git admin candidate. */
async function _runGitAdminRevParse(dir: string): Promise<GitAdminDirStatus> {
  try {
    const lines = await _runGitRevParseLines({
      dir,
      args: ["--is-inside-git-dir", "--git-dir", "--git-common-dir"],
      env: _buildBoundedGitAdminEnv(dir),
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
      realpath(resolve(dir, lines[1] ?? "")),
      realpath(resolve(dir, lines[2] ?? "")),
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
 */
export async function inspectGitAdminRoot(
  dir: string,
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
  return _runGitAdminRevParse(dir);
}

/**
 * Checks whether an existing directory sits at or inside any Git
 * administration root (including nested or external bare repositories),
 * carrying inspection failures as `indeterminate`.
 */
export async function inspectDirectoryGitAdminStatus(
  dir: string,
): Promise<GitAdminDirStatus> {
  const candidates = buildPrefixesFromRoot(dir).reverse();
  for (const candidate of candidates) {
    const outcome = await inspectGitAdminRoot(candidate);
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
  const prefixes = buildPrefixesFromRoot(targetDir).reverse();
  return prefixes.reduce<Promise<boolean>>(async (previous, candidate) => {
    if (await previous) {
      return true;
    }
    try {
      const stats = await lstat(candidate, { bigint: true });
      return stats.dev === ancestorStats.dev && stats.ino === ancestorStats.ino;
    } catch {
      return false;
    }
  }, Promise.resolve(false));
}

/**
 * Discovers the effective Git worktree root for `dir`, distinguishing a real
 * worktree from a non-repository, bare/git-dir context, or Git error.
 */
export async function discoverGitWorktreeRoot(
  dir: string,
): Promise<GitWorktreeRootResult> {
  try {
    const lines = await _runGitRevParseLines({
      dir,
      args: ["--is-inside-work-tree", "--show-toplevel", "--git-dir"],
      env: _buildSanitizedGitEnv(),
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
    if (!isContained) {
      return {
        status: "indeterminate",
        reason: "Resolved Git worktree root does not contain target directory.",
      };
    }
    return { status: "worktree", topLevel, gitDir };
  } catch (error: unknown) {
    if (_isConfirmedNotGitRepoError(error)) {
      return { status: "none" };
    }
    return {
      status: "indeterminate",
      reason: "Git worktree root inspection failed.",
    };
  }
}
