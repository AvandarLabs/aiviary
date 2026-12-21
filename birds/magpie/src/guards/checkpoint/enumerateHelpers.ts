import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Readable } from "node:stream";
import { isPathWithin, isProtectedComponent } from "../safety/paths.ts";
import { getErrnoCode } from "../safety/pathsGitHelpers.ts";
import { areIdentitiesEqual } from "../safety/pathsResolverHelpers.ts";
import type { FileIdentity, Workspace } from "../safety/safety.types.ts";
import type { OmissionKind } from "./checkpoint.types.ts";

const _GIT_LIST_TIMEOUT_MS = 15_000;
const _GIT_MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const _GIT_MAX_STDERR_BYTES = 64 * 1024;
const _ALLOWED_ENV_KEYS: readonly string[] = ["PATH", "TZ"];

/** Options for executing a bounded NUL-delimited Git listing subprocess. */
export type BoundedGitCommandOptions = {
  cwd: string;
  gitArguments: readonly string[];
  timeoutMs?: number;
  maxStdoutBytes?: number;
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
    | { ok: true; entries: string[] }
    | { ok: false; error: string };
};

type AttachGitListenersOptions = {
  child: ChildProcessByStdio<null, Readable, Readable>;
  collector: GitStreamCollector;
  timeoutHandle: ReturnType<typeof setTimeout>;
  isSettled: () => boolean;
  onFail: (message: string, cause?: unknown) => void;
  onResolve: (entries: string[]) => void;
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

/** Extracts complete NUL-terminated UTF-8 entries from a rolling buffer. */
function _extractNulEntries(accumulated: Buffer): {
  extracted: string[];
  remainder: Buffer;
} {
  const extracted: string[] = [];
  let offset = 0;
  let nulIndex = accumulated.indexOf(0, offset);
  while (nulIndex !== -1) {
    extracted.push(accumulated.subarray(offset, nulIndex).toString("utf8"));
    offset = nulIndex + 1;
    nulIndex = accumulated.indexOf(0, offset);
  }
  const remainder = offset === 0 ? accumulated : accumulated.subarray(offset);
  return { extracted, remainder };
}

/** Creates a bounded NUL-delimited stdout/stderr stream collector. */
function _createGitStreamCollector(maxStdoutBytes: number): GitStreamCollector {
  const entries: string[] = [];
  let pendingStdout: Buffer = Buffer.alloc(0);
  let stdoutBytes = 0;
  let stderrBytes = 0;

  return {
    onStdoutChunk: (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxStdoutBytes) {
        return "Git enumeration output exceeded byte limit.";
      }
      const combined =
        pendingStdout.length === 0
          ? chunk
          : Buffer.concat([pendingStdout, chunk]);
      const { extracted, remainder } = _extractNulEntries(combined);
      extracted.forEach((entry) => {
        entries.push(entry);
      });
      pendingStdout = remainder;
      return undefined;
    },
    onStderrChunk: (chunk) => {
      stderrBytes += chunk.length;
      return stderrBytes > _GIT_MAX_STDERR_BYTES
        ? "Git enumeration stderr exceeded byte limit."
        : undefined;
    },
    finalizeEntries: () => {
      if (pendingStdout.length > 0) {
        return {
          ok: false,
          error: "Git enumeration produced truncated NUL output.",
        };
      }
      return { ok: true, entries };
    },
  };
}

/** Attaches bounded stdout, stderr, error, and close handlers to Git child. */
function _attachGitSubprocessListeners(
  options: Readonly<AttachGitListenersOptions>,
): void {
  const { child, collector, timeoutHandle, isSettled, onFail, onResolve } =
    options;
  child.stdout.on("data", (chunk: Buffer) => {
    const errorMessage = collector.onStdoutChunk(chunk);
    if (errorMessage !== undefined) {
      onFail(errorMessage);
    }
  });
  child.stderr.on("data", (chunk: Buffer) => {
    const errorMessage = collector.onStderrChunk(chunk);
    if (errorMessage !== undefined) {
      onFail(errorMessage);
    }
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
    onResolve(finalized.entries);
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
 * NUL-terminated stdout entries, aborting on timeout, overflow, or errors.
 */
export function runBoundedGitNulCommand(
  options: Readonly<BoundedGitCommandOptions>,
): Promise<string[]> {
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
      onResolve: (entries) => {
        settled = true;
        resolvePromise(entries);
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

/** Checks whether an entry lies inside bird home or Git metadata roots. */
export function isProtectedWorkspacePathOrIdentity(
  options: Readonly<ProtectedWorkspaceCheckOptions>,
): boolean {
  const { workspace, absolutePath, identity } = options;
  const isCaseInsensitive = workspace.isCaseInsensitive;
  if (
    isPathWithin({
      parent: workspace.birdHome,
      child: absolutePath,
      isCaseInsensitive,
    }) ||
    areIdentitiesEqual(identity, workspace.birdHomeIdentity)
  ) {
    return true;
  }
  if (workspace.git.status !== "repo") {
    return false;
  }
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

/** Creates a cached subdirectory `.git` nested-repository marker checker. */
export function createNestedRepoChecker(): NestedRepoChecker {
  const cache = new Map<string, boolean>();
  return {
    isNestedRepo: async (directoryPath) => {
      const cached = cache.get(directoryPath);
      if (cached !== undefined) {
        return cached;
      }
      try {
        await lstat(join(directoryPath, ".git"));
        cache.set(directoryPath, true);
        return true;
      } catch (error: unknown) {
        const code = getErrnoCode(error);
        if (code === "ENOENT" || code === "ENOTDIR") {
          cache.set(directoryPath, false);
          return false;
        }
        throw new Error(
          "Failed to inspect directory for nested Git metadata.",
          { cause: error },
        );
      }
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
