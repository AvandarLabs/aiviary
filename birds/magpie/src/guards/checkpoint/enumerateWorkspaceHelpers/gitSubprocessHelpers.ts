import { spawn } from "node:child_process";
import type { ChildProcessByStdio } from "node:child_process";
import type { Readable } from "node:stream";
import { decodeStrictUtf8Bytes } from "../../safety/pathsGitHelpers/fsProbeHelpers.ts";

const _GIT_LIST_TIMEOUT_MS = 15_000;
const _GIT_MAX_STDOUT_BYTES = 32 * 1024 * 1024;
const _GIT_MAX_STDERR_BYTES = 64 * 1024;
const _ALLOWED_ENV_KEYS = ["PATH", "TZ"] as const;

export { decodeStrictUtf8Bytes };

/** Options for executing a bounded NUL-delimited Git listing subprocess. */
export type BoundedGitCommandOptions = {
  cwd: string;
  gitArguments: readonly string[];
  timeoutMs?: number;
  maxStdoutBytes?: number;
  baseEnv?: Record<string, string>;
  /** Replaces the clean environment, for a read with the person's settings. */
  exactEnv?: Readonly<Record<string, string>>;
};

/** Decoded stdout entries and bounded stderr text from a Git command. */
export type BoundedGitCommandResult = {
  entries: string[];
  stderr: string;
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

/**
 * Builds a clean read-only environment for Git enumeration subprocesses.
 *
 * Called by `runBoundedGitNulCommand` to isolate `git ls-files` from user
 * Git configuration while preserving `PATH` and `TZ`.
 */
export function makeSanitizedGitEnvironment(
  baseEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const sourceEnv = baseEnv ?? process.env;
  const inheritedEntries = _ALLOWED_ENV_KEYS.flatMap((key) => {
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

/**
 * Extracts complete NUL-terminated UTF-8 entries strictly from a buffer.
 *
 * Called by `runBoundedGitNulCommand` while streaming `git ls-files -z`.
 */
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
  options: Readonly<{
    pendingStdout: Buffer;
    chunk: Buffer;
    entries: string[];
  }>,
): { ok: true; remainder: Buffer } | { ok: false; error: string } {
  const combined =
    options.pendingStdout.length === 0
      ? options.chunk
      : Buffer.concat([options.pendingStdout, options.chunk]);
  try {
    const { extracted, remainder } = extractStrictNulEntries(combined);
    extracted.forEach((entry) => {
      options.entries.push(entry);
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
  options: Readonly<{
    pendingStdout: Buffer;
    entries: string[];
    stderrChunks: readonly Buffer[];
  }>,
):
  | { ok: true; result: BoundedGitCommandResult }
  | { ok: false; error: string } {
  if (options.pendingStdout.length > 0) {
    return {
      ok: false,
      error: "Git enumeration produced truncated NUL output.",
    };
  }
  try {
    const stderr = decodeStrictUtf8Bytes(Buffer.concat(options.stderrChunks));
    return { ok: true, result: { entries: options.entries, stderr } };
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
      const appended = _appendStdoutNulChunk({
        pendingStdout,
        chunk,
        entries,
      });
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
      return _finalizeGitStreamBuffers({
        pendingStdout,
        entries,
        stderrChunks,
      });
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
    collectChunk: (chunk: Buffer) => string | undefined,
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

/**
 * Runs a bounded read-only `git --no-optional-locks` command and returns
 * decoded NUL-terminated stdout entries and bounded stderr text.
 *
 * Called by `enumerateGitWorkspace` to list tracked and untracked files.
 */
export function runBoundedGitNulCommand(
  options: Readonly<BoundedGitCommandOptions>,
): Promise<BoundedGitCommandResult> {
  const {
    cwd,
    gitArguments,
    timeoutMs = _GIT_LIST_TIMEOUT_MS,
    maxStdoutBytes = _GIT_MAX_STDOUT_BYTES,
    baseEnv,
    exactEnv,
  } = options;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(
      "git",
      ["--no-optional-locks", "-c", "core.fsmonitor=false", ...gitArguments],
      {
        cwd,
        env: exactEnv ?? makeSanitizedGitEnvironment(baseEnv),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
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
