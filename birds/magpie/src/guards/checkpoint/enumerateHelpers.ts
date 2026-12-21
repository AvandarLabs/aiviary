import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Readable } from "node:stream";
import { isPathWithin, isProtectedComponent } from "../safety/paths.ts";
import {
  getErrnoCode,
  inspectGitAdminRoot,
} from "../safety/pathsGitHelpers.ts";
import { areIdentitiesEqual } from "../safety/pathsResolverHelpers.ts";
import type { FileIdentity, Workspace } from "../safety/safety.types.ts";
import type { OmissionKind } from "./checkpoint.types.ts";

const _GIT_LIST_TIMEOUT_MS = 15_000;
const _GIT_MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const _GIT_MAX_STDERR_BYTES = 64 * 1024;
const _ALLOWED_ENV_KEYS: readonly string[] = ["PATH", "TZ"];
const _GIT_ACCESS_WARNING_PATTERN =
  /^warning: (?:could not open directory|unable to access) '(.+)': [^\r\n]+$/;
const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/** Options for executing a bounded NUL-delimited Git listing subprocess. */
export type BoundedGitCommandOptions = {
  cwd: string;
  gitArguments: readonly string[];
  timeoutMs?: number;
  maxStdoutBytes?: number;
};

/** Decoded stdout entries and bounded stderr text from a Git command. */
export type BoundedGitCommandResult = {
  entries: string[];
  stderr: string;
};

/** Options for checking whether an entry falls under protected roots. */
export type ProtectedWorkspaceCheckOptions = {
  workspace: Readonly<Workspace>;
  absolutePath: string;
  identity?: Readonly<FileIdentity>;
};

/** Stateful omission counter deduplicating pruned subtree roots. */
export type OmissionTracker = {
  record: (kind: OmissionKind, dedupeKey?: string) => void;
  toRecord: () => Record<string, number>;
};

/** Stateful path collision tracker separating exact duplicates from aliases. */
export type PathCollisionTracker = {
  isDuplicateOrRecord: (relativePath: string) => boolean;
};

/** Cached nested-repository `.git` marker inspector for subdirectories. */
export type NestedRepoChecker = {
  isNestedRepo: (directoryPath: string) => Promise<boolean>;
};

type GitStreamCollector = {
  onStdoutChunk: (chunk: Buffer) => string | undefined;
  onStderrChunk: (chunk: Buffer) => string | undefined;
  finalizeEntries: () =>
    | { ok: true; result: BoundedGitCommandResult }
    | { ok: false; error: string };
};

type AttachGitListenersOptions = {
  child: ChildProcessByStdio<null, Readable, Readable>;
  collector: GitStreamCollector;
  timeoutHandle: ReturnType<typeof setTimeout>;
  isSettled: () => boolean;
  onFail: (message: string, cause?: unknown) => void;
  onResolve: (result: BoundedGitCommandResult) => void;
};

/** Builds a clean read-only environment for Git enumeration subprocesses. */
export function buildSanitizedGitEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {
    LC_ALL: "C",
    LANG: "C",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
  };
  _ALLOWED_ENV_KEYS.forEach((key) => {
    const value = process.env[key];
    if (value !== undefined) {
      environment[key] = value;
    }
  });
  return environment;
}

/** Strictly decodes raw UTF-8 path bytes, throwing on invalid sequences. */
export function decodeStrictUtf8Bytes(rawBytes: Readonly<Uint8Array>): string {
  try {
    return _STRICT_UTF8_DECODER.decode(rawBytes);
  } catch (error: unknown) {
    throw new Error(
      "Encountered invalid UTF-8 path encoding during workspace enumeration.",
      { cause: error },
    );
  }
}

/** Extracts complete NUL-terminated UTF-8 entries strictly from a buffer. */
export function extractStrictNulEntries(accumulated: Buffer): {
  extracted: string[];
  remainder: Buffer;
} {
  const extracted: string[] = [];
  let offset = 0;
  let nulIndex = accumulated.indexOf(0, offset);
  while (nulIndex !== -1) {
    extracted.push(
      decodeStrictUtf8Bytes(accumulated.subarray(offset, nulIndex)),
    );
    offset = nulIndex + 1;
    nulIndex = accumulated.indexOf(0, offset);
  }
  const remainder = offset === 0 ? accumulated : accumulated.subarray(offset);
  return { extracted, remainder };
}

/** Appends one stdout chunk, decoding NUL entries strictly without throw. */
function _appendStdoutNulChunk(
  pendingStdout: Buffer,
  chunk: Buffer,
  entries: string[],
): { ok: true; remainder: Buffer } | { ok: false; error: string } {
  const combined =
    pendingStdout.length === 0 ? chunk : Buffer.concat([pendingStdout, chunk]);
  try {
    const { extracted, remainder } = extractStrictNulEntries(combined);
    extracted.forEach((entry) => {
      entries.push(entry);
    });
    return { ok: true, remainder };
  } catch (error: unknown) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : "Encountered invalid UTF-8 path encoding during Git enumeration.",
    };
  }
}

/** Validates trailing stdout bytes and strictly decodes buffered stderr. */
function _finalizeGitStreamBuffers(
  pendingStdout: Buffer,
  entries: string[],
  stderrChunks: readonly Buffer[],
):
  | { ok: true; result: BoundedGitCommandResult }
  | { ok: false; error: string } {
  if (pendingStdout.length > 0) {
    return {
      ok: false,
      error: "Git enumeration produced truncated NUL output.",
    };
  }
  try {
    const stderr = decodeStrictUtf8Bytes(Buffer.concat(stderrChunks));
    return { ok: true, result: { entries, stderr } };
  } catch (error: unknown) {
    return {
      ok: false,
      error:
        error instanceof Error
          ? error.message
          : "Git enumeration emitted invalid UTF-8 stderr encoding.",
    };
  }
}

/** Creates a bounded NUL-delimited stdout/stderr stream collector. */
function _createGitStreamCollector(maxStdoutBytes: number): GitStreamCollector {
  const entries: string[] = [];
  const stderrChunks: Buffer[] = [];
  let pendingStdout: Buffer = Buffer.alloc(0);
  let stdoutBytes = 0;
  let stderrBytes = 0;

  return {
    onStdoutChunk: (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdoutBytes) {
        return "Git enumeration output exceeded byte limit.";
      }
      const appended = _appendStdoutNulChunk(pendingStdout, chunk, entries);
      if (!appended.ok) {
        return appended.error;
      }
      pendingStdout = appended.remainder;
      return undefined;
    },
    onStderrChunk: (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > _GIT_MAX_STDERR_BYTES) {
        return "Git enumeration stderr exceeded byte limit.";
      }
      stderrChunks.push(chunk);
      return undefined;
    },
    finalizeEntries: () => {
      return _finalizeGitStreamBuffers(pendingStdout, entries, stderrChunks);
    },
  };
}

/** Attaches bounded stdout, stderr, error, and close handlers to Git child. */
function _attachGitSubprocessListeners(
  options: Readonly<AttachGitListenersOptions>,
): void {
  const { child, collector, timeoutHandle, isSettled, onFail, onResolve } =
    options;
  const onChunk = (
    chunk: Buffer,
    collectChunk: (data: Buffer) => string | undefined,
  ): void => {
    if (isSettled()) {
      return;
    }
    const errorMessage = collectChunk(chunk);
    if (errorMessage !== undefined) {
      onFail(errorMessage);
    }
  };
  child.stdout.on("data", (chunk: Buffer) => {
    onChunk(chunk, collector.onStdoutChunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    onChunk(chunk, collector.onStderrChunk);
  });
  child.on("error", (error) => {
    onFail("Failed to spawn git for workspace enumeration.", error);
  });
  child.on("close", (exitCode, signal) => {
    if (isSettled()) {
      return;
    }
    clearTimeout(timeoutHandle);
    if (exitCode !== 0 || signal !== null) {
      onFail(`Git enumeration exited with status ${String(exitCode)}.`);
      return;
    }
    const finalized = collector.finalizeEntries();
    if (!finalized.ok) {
      onFail(finalized.error);
      return;
    }
    onResolve(finalized.result);
  });
}

/** Spawns a read-only `git --no-optional-locks` child with piped stdio. */
function _spawnGitNulChild(
  cwd: string,
  gitArguments: readonly string[],
): ChildProcessByStdio<null, Readable, Readable> {
  return spawn("git", ["--no-optional-locks", ...gitArguments], {
    cwd,
    env: buildSanitizedGitEnvironment(),
    stdio: ["ignore", "pipe", "pipe"],
  });
}

/**
 * Runs a bounded read-only `git --no-optional-locks` command and decodes
 * NUL-terminated stdout entries and bounded stderr text.
 */
export function runBoundedGitNulCommand(
  options: Readonly<BoundedGitCommandOptions>,
): Promise<BoundedGitCommandResult> {
  const timeoutMs = options.timeoutMs ?? _GIT_LIST_TIMEOUT_MS;
  const maxStdoutBytes = options.maxStdoutBytes ?? _GIT_MAX_STDOUT_BYTES;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = _spawnGitNulChild(options.cwd, options.gitArguments);
    const collector = _createGitStreamCollector(maxStdoutBytes);
    let settled = false;
    const onFail = (message: string, cause?: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutHandle);
      child.stdout.destroy();
      child.stderr.destroy();
      child.kill("SIGKILL");
      const wrapped =
        cause === undefined
          ? new Error(message)
          : new Error(message, { cause });
      rejectPromise(wrapped);
    };
    const timeoutHandle = setTimeout(() => {
      onFail("Git enumeration timed out.");
    }, timeoutMs);
    timeoutHandle.unref();
    _attachGitSubprocessListeners({
      child,
      collector,
      timeoutHandle,
      isSettled: () => {
        return settled;
      },
      onFail,
      onResolve: (result) => {
        settled = true;
        resolvePromise(result);
      },
    });
  });
}

/** Verifies `workspace.cwd` still resolves to its original real directory. */
export async function assertWorkspaceCwdIntact(
  workspace: Readonly<Workspace>,
): Promise<void> {
  const cwdStats = await lstat(workspace.cwd, { bigint: true });
  if (cwdStats.isSymbolicLink() || !cwdStats.isDirectory()) {
    throw new Error("Workspace root is no longer a real directory.");
  }
  const liveIdentity: FileIdentity = { dev: cwdStats.dev, ino: cwdStats.ino };
  if (!areIdentitiesEqual(liveIdentity, workspace.cwdIdentity)) {
    throw new Error("Workspace root identity changed unexpectedly.");
  }
  if ((await realpath(workspace.cwd)) !== workspace.cwd) {
    throw new Error("Workspace root canonical path drifted.");
  }
}

/** Splits and validates a POSIX relative path, rejecting unsafe segments. */
export function validateRelativePathSegments(relativePath: string): string[] {
  if (
    relativePath === "" ||
    relativePath.includes("\0") ||
    relativePath.startsWith("/") ||
    isAbsolute(relativePath)
  ) {
    throw new Error("Encountered unsafe path during workspace enumeration.");
  }
  const segments = relativePath.split("/");
  const hasUnsafeSegment = segments.some((segment) => {
    return (
      segment === "" ||
      segment === "." ||
      segment === ".." ||
      segment.includes("\\")
    );
  });
  if (hasUnsafeSegment) {
    throw new Error("Encountered unsafe relative segment during enumeration.");
  }
  return segments;
}

/** Finds the outermost protected or `node_modules` exclusion in `segments`. */
export function findLexicalExclusion(
  options: Readonly<{
    segments: readonly string[];
    isCaseInsensitive: boolean;
  }>,
): { kind: "protected" | "node_modules"; key: string } | undefined {
  let prefix = "";
  for (const segment of options.segments) {
    prefix = prefix === "" ? segment : `${prefix}/${segment}`;
    if (isProtectedComponent(segment, options.isCaseInsensitive)) {
      return { kind: "protected", key: prefix };
    }
    const normalized = options.isCaseInsensitive
      ? segment.toLowerCase()
      : segment;
    if (normalized === "node_modules") {
      return { kind: "node_modules", key: prefix };
    }
  }
  return undefined;
}

/** Checks whether an entry lies inside the configured bird home directory. */
function _isBirdHomePathOrIdentity(
  options: Readonly<ProtectedWorkspaceCheckOptions>,
): boolean {
  const { workspace, absolutePath, identity } = options;
  return (
    isPathWithin({
      parent: workspace.birdHome,
      child: absolutePath,
      isCaseInsensitive: workspace.isCaseInsensitive,
    }) || areIdentitiesEqual(identity, workspace.birdHomeIdentity)
  );
}

/** Checks whether an entry lies inside bird home or Git metadata roots. */
export function isProtectedWorkspacePathOrIdentity(
  options: Readonly<ProtectedWorkspaceCheckOptions>,
): boolean {
  const { workspace, absolutePath, identity } = options;
  if (_isBirdHomePathOrIdentity(options)) {
    return true;
  }
  if (workspace.git.status !== "repo") {
    return false;
  }
  const isCaseInsensitive = workspace.isCaseInsensitive;
  const insideGitPaths =
    isPathWithin({
      parent: workspace.git.gitDir,
      child: absolutePath,
      isCaseInsensitive,
    }) ||
    isPathWithin({
      parent: workspace.git.gitCommonDir,
      child: absolutePath,
      isCaseInsensitive,
    });
  if (insideGitPaths) {
    return true;
  }
  return workspace.gitIdentities.some((gitIdentity) => {
    return areIdentitiesEqual(identity, gitIdentity);
  });
}

/** Checks whether `directoryPath` contains a `.git` nested-repo marker. */
async function _hasDotGitMarker(directoryPath: string): Promise<boolean> {
  try {
    await lstat(join(directoryPath, ".git"));
    return true;
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return false;
    }
    throw new Error("Failed to inspect directory for nested Git metadata.", {
      cause: error,
    });
  }
}

/** Creates a cached nested-repository (`.git` or bare) directory checker. */
export function createNestedRepoChecker(): NestedRepoChecker {
  const cache = new Map<string, boolean>();
  return {
    isNestedRepo: async (directoryPath) => {
      const cached = cache.get(directoryPath);
      if (cached !== undefined) {
        return cached;
      }
      if (await _hasDotGitMarker(directoryPath)) {
        cache.set(directoryPath, true);
        return true;
      }
      const adminStatus = await inspectGitAdminRoot(directoryPath);
      if (adminStatus.status === "inside") {
        cache.set(directoryPath, true);
        return true;
      }
      if (adminStatus.status === "indeterminate") {
        throw new Error(adminStatus.reason);
      }
      cache.set(directoryPath, false);
      return false;
    },
  };
}

/** Creates an omission counter deduplicating pruned subtree roots. */
export function createOmissionTracker(): OmissionTracker {
  const omissions: Record<string, number> = {};
  const recordedSubtrees = new Set<string>();
  return {
    record: (kind, dedupeKey) => {
      if (dedupeKey !== undefined) {
        const fullKey = `${kind}:${dedupeKey}`;
        if (recordedSubtrees.has(fullKey)) {
          return;
        }
        recordedSubtrees.add(fullKey);
      }
      omissions[kind] = (omissions[kind] ?? 0) + 1;
    },
    toRecord: () => {
      return { ...omissions };
    },
  };
}

/** Builds a normalized comparison key respecting filesystem case rules. */
export function buildPathComparisonKey(
  relativePath: string,
  isCaseInsensitive: boolean,
): string {
  return isCaseInsensitive ? relativePath.toLowerCase() : relativePath;
}

/**
 * Creates a collision tracker that deduplicates exact repeats and throws on
 * case-insensitive path collisions.
 */
export function createPathCollisionTracker(
  isCaseInsensitive: boolean,
): PathCollisionTracker {
  const seenPathKeys = new Map<string, string>();
  return {
    isDuplicateOrRecord: (relativePath) => {
      const key = buildPathComparisonKey(relativePath, isCaseInsensitive);
      const existing = seenPathKeys.get(key);
      if (existing !== undefined) {
        if (existing === relativePath) {
          return true;
        }
        throw new Error(
          "Case-insensitive path collision detected during workspace enumeration.",
        );
      }
      seenPathKeys.set(key, relativePath);
      return false;
    },
  };
}

/** Maps Git top-level-relative segments into segments strictly inside cwd. */
function _toWorkspaceRelativeSegments(
  workspace: Readonly<Workspace>,
  topLevelSegments: readonly string[],
): string[] | undefined {
  if (workspace.git.status !== "repo") {
    return undefined;
  }
  const relativeCwd = relative(workspace.git.topLevel, workspace.cwd);
  if (
    relativeCwd === ".." ||
    relativeCwd.startsWith(`..${sep}`) ||
    isAbsolute(relativeCwd)
  ) {
    return undefined;
  }
  const cwdPrefixSegments = relativeCwd === "" ? [] : relativeCwd.split(sep);
  if (topLevelSegments.length <= cwdPrefixSegments.length) {
    return undefined;
  }
  const matchesPrefix = cwdPrefixSegments.every((prefixSegment, index) => {
    const candidate = topLevelSegments[index];
    if (candidate === undefined) {
      return false;
    }
    return (
      buildPathComparisonKey(candidate, workspace.isCaseInsensitive) ===
      buildPathComparisonKey(prefixSegment, workspace.isCaseInsensitive)
    );
  });
  if (!matchesPrefix) {
    return undefined;
  }
  return topLevelSegments.slice(cwdPrefixSegments.length);
}

/** Extracts validated top-level path segments from one Git warning line. */
function _parseGitAccessWarningSegments(warningLine: string): string[] {
  const match = _GIT_ACCESS_WARNING_PATTERN.exec(warningLine);
  const rawWarningPath = match?.[1];
  if (rawWarningPath === undefined) {
    throw new Error("Git enumeration emitted an unexpected stderr warning.");
  }
  const trimmedPath = rawWarningPath.endsWith("/")
    ? rawWarningPath.slice(0, -1)
    : rawWarningPath;
  return validateRelativePathSegments(trimmedPath);
}

/** Checks whether a warned Git top-level path targets active Git metadata. */
function _isActiveGitMetadataWarningPath(
  workspace: Readonly<Workspace>,
  topLevelSegments: readonly string[],
): boolean {
  if (workspace.git.status !== "repo") {
    return false;
  }
  const firstSegment = topLevelSegments[0];
  if (
    firstSegment !== undefined &&
    buildPathComparisonKey(firstSegment, workspace.isCaseInsensitive) === ".git"
  ) {
    return true;
  }
  const topLevelAbsolutePath = join(
    workspace.git.topLevel,
    ...topLevelSegments,
  );
  const isCaseInsensitive = workspace.isCaseInsensitive;
  return [workspace.git.gitDir, workspace.git.gitCommonDir].some((gitRoot) => {
    return (
      isPathWithin({
        parent: gitRoot,
        child: topLevelAbsolutePath,
        isCaseInsensitive,
      }) ||
      isPathWithin({
        parent: topLevelAbsolutePath,
        child: gitRoot,
        isCaseInsensitive,
      })
    );
  });
}

/** Checks whether an unreadable warned path resolves inside bird home. */
async function _isBirdHomeUnreadableWarningPath(
  workspace: Readonly<Workspace>,
  workspaceRelativeSegments: readonly string[],
): Promise<boolean> {
  let currentPath = workspace.cwd;
  for (
    let index = 0;
    index < workspaceRelativeSegments.length - 1;
    index += 1
  ) {
    const segment = workspaceRelativeSegments[index];
    if (segment === undefined) {
      break;
    }
    currentPath = join(currentPath, segment);
    const parentStats = await lstat(currentPath, { bigint: true });
    if (parentStats.isSymbolicLink() || !parentStats.isDirectory()) {
      return false;
    }
  }
  const absolutePath = join(workspace.cwd, ...workspaceRelativeSegments);
  const targetStats = await lstat(absolutePath, { bigint: true });
  if (targetStats.isSymbolicLink()) {
    return false;
  }
  const identity: FileIdentity = {
    dev: targetStats.dev,
    ino: targetStats.ino,
  };
  return _isBirdHomePathOrIdentity({ workspace, absolutePath, identity });
}

/** Validates one Git stderr warning line, failing closed unless excluded. */
async function _validateSingleGitWarningLine(
  options: Readonly<{
    workspace: Readonly<Workspace>;
    warningLine: string;
    omissionTracker: OmissionTracker;
  }>,
): Promise<void> {
  const { workspace, warningLine, omissionTracker } = options;
  const topLevelSegments = _parseGitAccessWarningSegments(warningLine);
  if (_isActiveGitMetadataWarningPath(workspace, topLevelSegments)) {
    throw new Error(
      "Git enumeration encountered unreadable active Git metadata.",
    );
  }
  const workspaceRelativeSegments = _toWorkspaceRelativeSegments(
    workspace,
    topLevelSegments,
  );
  if (workspaceRelativeSegments === undefined) {
    throw new Error("Git enumeration skipped an unreadable path.");
  }
  const lexicalExclusion = findLexicalExclusion({
    segments: workspaceRelativeSegments,
    isCaseInsensitive: workspace.isCaseInsensitive,
  });
  if (lexicalExclusion !== undefined) {
    omissionTracker.record(lexicalExclusion.kind, lexicalExclusion.key);
    return;
  }
  if (
    await _isBirdHomeUnreadableWarningPath(workspace, workspaceRelativeSegments)
  ) {
    omissionTracker.record("protected", workspaceRelativeSegments.join("/"));
    return;
  }
  throw new Error(
    "Git enumeration skipped an unreadable workspace directory or file.",
  );
}

/**
 * Validates bounded stderr from a zero-exit `git ls-files` call, failing
 * closed on active Git metadata or any non-excluded workspace path.
 */
export async function validateGitListingStderr(
  options: Readonly<{
    workspace: Readonly<Workspace>;
    stderrText: string;
    omissionTracker: OmissionTracker;
  }>,
): Promise<void> {
  const warningLines = options.stderrText
    .split(/\r?\n/)
    .map((line) => {
      return line.trim();
    })
    .filter((line) => {
      return line.length > 0;
    });
  for (const warningLine of warningLines) {
    await _validateSingleGitWarningLine({
      workspace: options.workspace,
      warningLine,
      omissionTracker: options.omissionTracker,
    });
  }
}
