import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createOmissionTracker } from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { validateGitListingStderr } from "../../guards/checkpoint/enumerateWorkspaceHelpers/gitStderrHelpers.ts";
import {
  decodeStrictUtf8Bytes,
  makeSanitizedGitEnvironment,
  runBoundedGitNulCommand,
} from "../../guards/checkpoint/enumerateWorkspaceHelpers/gitSubprocessHelpers.ts";
import { getErrnoCodeFromError } from "../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { createPersonGitEnvironment } from "./createPersonGitEnvironment/createPersonGitEnvironment.ts";

const _execFileAsync = promisify(execFile);

const _TEXT_TIMEOUT_MS = 5_000;
const _TEXT_MAX_BUFFER_BYTES = 64 * 1024;

const _ACCESS_WARNING_PATTERN =
  /^warning: (?:could not open directory|unable to access) '/;

/**
 * A line `<path>: <message>`. The path can hold a colon, the message cannot.
 */
const _PATH_MESSAGE_PATTERN = /^(?<path>.+): (?<message>.+)$/;

/**
 * What macOS and Linux (glibc, musl) say if a file that may exist cannot be
 * looked up. Git runs with `LC_ALL=C`, so they are never translated.
 */
const _FAILED_LOOKUP_MESSAGES: ReadonlySet<string> = new Set([
  "Permission denied",
  "Operation not permitted",
  "Input/output error",
  "I/O error",
  "Too many levels of symbolic links",
  "Symbolic link loop",
  "File name too long",
  "Filename too long",
  "Stale NFS file handle",
  "Stale file handle",
  "Operation timed out",
  "Connection timed out",
  "Resource deadlock avoided",
  "Resource deadlock would occur",
  "Device not configured",
  "No such device or address",
  "Operation not supported by device",
  "No such device",
  "Socket is not connected",
  "Transport endpoint is not connected",
  "Host is down",
  "No route to host",
]);

/** Codes of a path that does not exist, or never could. */
const _MISSING_PATH_CODES: ReadonlySet<string | undefined> = new Set([
  "ENOENT",
  "ENOTDIR",
  "ENAMETOOLONG",
]);

/** The repository that a Git command reads. */
export type GitReadOptions = {
  scope: WorkspaceScope;
  /** Root of the repository, which can lie above the workspace. */
  topLevel: string;
  gitEnv?: Record<string, string>;
  /**
   * The person's own environment. With it, Git uses their settings instead of
   * none, for example to know which files they ignore.
   */
  personEnv?: Readonly<Record<string, string | undefined>>;
};

/** Tells Git's quiet "no such value" answer apart from a real failure. */
function _isMissingValueError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === 1 &&
    "stderr" in error &&
    String(error.stderr) === ""
  );
}

/**
 * Runs one bounded command that prints a short text, without its last newline.
 *
 * Returns `undefined` if Git says quietly that it has no such ref or setting.
 */
export async function readGitText(
  options: Readonly<
    Omit<GitReadOptions, "scope"> & {
      gitArguments: readonly string[];
      timeoutMs?: number;
    }
  >,
): Promise<string | undefined> {
  const { topLevel, gitEnv, personEnv, gitArguments } = options;
  const { timeoutMs = _TEXT_TIMEOUT_MS } = options;
  try {
    const { stdout } = await _execFileAsync(
      "git",
      ["--no-optional-locks", ...gitArguments],
      {
        cwd: topLevel,
        env:
          personEnv === undefined
            ? makeSanitizedGitEnvironment(gitEnv)
            : createPersonGitEnvironment(personEnv),
        timeout: timeoutMs,
        maxBuffer: _TEXT_MAX_BUFFER_BYTES,
        encoding: "buffer",
      },
    );
    return decodeStrictUtf8Bytes(stdout).replace(/\n$/, "");
  } catch (error: unknown) {
    if (_isMissingValueError(error)) {
      return undefined;
    }
    throw error;
  }
}

/** Tells whether a lookup failed because nothing is at that path. */
export function isMissingPathError(error: unknown): boolean {
  return _MISSING_PATH_CODES.has(getErrnoCodeFromError(error));
}

/** Creates the error for a repository that Git cannot read completely. */
export function createIncompleteListingError(
  options: Readonly<{ topLevel: string; warningLine: string; cause: unknown }>,
): Error & { fix: string } {
  const { topLevel, warningLine, cause } = options;
  const reason = warningLine.replace(/^warning: /, "");
  return Object.assign(
    new Error(
      `Git could not read everything in the repository ${topLevel}: ${reason}`,
      { cause },
    ),
    {
      fix: "Magpie lists the uncommitted files of the whole repository, also outside the workspace. Make this path readable, or add it to .gitignore if Git does not track it.",
    },
  );
}

/**
 * Tells whether a line means that Git could not read a folder or file.
 *
 * `git status` leaves out a tracked file that it cannot look up, unless the
 * file is just missing, and prints `<path>: <system message>`. A clean filter
 * can print lines of that form too. A line therefore counts if the message is a
 * known one, or if the same path cannot be looked up here either.
 */
async function _isFailedRead(
  options: Readonly<{ topLevel: string; line: string }>,
): Promise<boolean> {
  const { topLevel, line } = options;
  if (_ACCESS_WARNING_PATTERN.test(line)) {
    return true;
  }
  const { path, message } = _PATH_MESSAGE_PATTERN.exec(line)?.groups ?? {};
  if (path === undefined || message === undefined) {
    return false;
  }
  if (_FAILED_LOOKUP_MESSAGES.has(message)) {
    return true;
  }
  try {
    await lstat(join(topLevel, path));
    return false;
  } catch (error: unknown) {
    return !isMissingPathError(error);
  }
}

/**
 * Refuses a listing that skipped anything except paths that no scan covers.
 *
 * Other messages leave the listing complete, so they are ignored. `git status`
 * also warns about `.gitattributes`, and passes on what a clean filter prints.
 * Each line is checked alone, so that the error quotes the one that matters.
 */
async function _assertCompleteListing(
  options: Readonly<GitReadOptions & { stderr: string }>,
): Promise<void> {
  const { scope, topLevel, stderr } = options;
  for (const line of stderr.split(/\r?\n/)) {
    if (await _isFailedRead({ topLevel, line })) {
      try {
        await validateGitListingStderr({
          workspace: scope,
          stderrText: line,
          omissionTracker: createOmissionTracker(),
        });
      } catch (error: unknown) {
        throw createIncompleteListingError({
          topLevel,
          warningLine: line,
          cause: error,
        });
      }
    }
  }
}

/** Runs one listing over the whole repository and refuses an incomplete one. */
export async function listGitEntries(
  options: Readonly<GitReadOptions & { gitArguments: readonly string[] }>,
): Promise<string[]> {
  const { topLevel, gitArguments, gitEnv, personEnv } = options;
  const { entries, stderr } = await runBoundedGitNulCommand({
    cwd: topLevel,
    gitArguments,
    baseEnv: gitEnv,
    exactEnv:
      personEnv === undefined
        ? undefined
        : createPersonGitEnvironment(personEnv),
  });
  await _assertCompleteListing({ ...options, stderr });
  return entries;
}
