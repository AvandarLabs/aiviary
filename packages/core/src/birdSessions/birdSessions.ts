import type { Dirent, Stats } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { homedir } from "node:os";
import {
  isAbsolute,
  join,
  normalize,
  parse,
  relative,
  resolve,
  sep,
} from "node:path";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import {
  resolveUserPath,
  tokenizeIsolatedArgs,
} from "../isolatedArgs/isolatedArgs.ts";
import type { CliToken } from "../isolatedArgs/isolatedArgs.ts";
import { SAFE_OPEN_FLAGS } from "../pinnedPi/pinnedPi.ts";
import {
  assertConfigDirAbsentInTree,
  normalizeDarwinSystemAlias,
  readPrivateConfigDir,
  resolveSafeDirectory,
} from "../privateLaunch/privateLaunch.ts";

/** Options for validating and rewriting session arguments for a bird launch. */
export type ResolveSessionArgsOptions = {
  home: string;
  cwd: string;
  args: readonly string[];
  packageDir?: string;
  userHome?: string;
};

/** Options for verifying a replacement session file stays inside `sessionDir`. */
export type AssertBirdSessionOptions = {
  sessionDir: string;
  target: string;
  packageDir?: string;
};

type ParsedSessionHeader = {
  id: string;
  cwd: unknown;
};

type SafeHomePaths = {
  sessionsRoot: string;
  cwdSessionDir: string;
  sessionsRootExists: boolean;
  cwdSessionDirExists: boolean;
};

const SESSION_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const SESSION_PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HEADER_CHUNK_BYTES = 4096;
const MAX_HEADER_SCAN_BYTES = 1024 * 1024;
const SESSION_IO_BATCH_SIZE = 64;

type SessionRecord = {
  path: string;
  mtimeMs: number;
  header: ParsedSessionHeader | undefined;
};

type ValidateContainedFileOptions = {
  rootDir: string;
  target: string;
  requireValidHeader: boolean;
  requireValidCwd: boolean;
  configDir?: string;
};

type ResolveSessionFlagOptions = {
  flag: string;
  value: string;
  cwd: string;
  userHome: string;
  paths: Readonly<SafeHomePaths>;
  records: readonly SessionRecord[];
  configDir?: string;
};

type ValidateSessionIdOptions = {
  value: string;
  paths: Readonly<SafeHomePaths>;
  records: readonly SessionRecord[];
  configDir?: string;
};

type ValidateEnumeratedOptions = {
  flags: ReadonlySet<string>;
  cwd: string;
  records: readonly SessionRecord[];
  configDir?: string;
};

type RewriteSessionTokensOptions = {
  tokens: readonly CliToken[];
  cwd: string;
  userHome: string;
  paths: Readonly<SafeHomePaths>;
  records: readonly SessionRecord[];
  configDir?: string;
};

const SESSION_HEADER_SCHEMA = z.looseObject({
  type: z.literal("session"),
  id: z.string(),
  cwd: z.unknown(),
});

/** Extracts an errno code from an unknown filesystem error. */
function _errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/** Rejects empty, NUL-containing, or `..`-traversing path strings. */
function _assertNoTraversal(input: string, label: string): void {
  if (input === "" || input.includes("\0")) {
    throw new Error(`${label} must be a non-empty path without NUL bytes.`);
  }
  if (input.split(/[/\\]/).includes("..")) {
    throw new Error(
      `${label} must not contain parent traversal segments (..).`,
    );
  }
}

/** Strips a single trailing path separator unless the path is a filesystem root. */
function _normalizeClean(input: string, label: string): string {
  _assertNoTraversal(input, label);
  if (!isAbsolute(input)) {
    throw new Error(`${label} must be an absolute path.`);
  }
  const normalized = normalize(input);
  const { root } = parse(normalized);
  if (normalized === root) {
    return normalized;
  }
  return normalized.endsWith(sep)
    ? normalized.slice(0, -sep.length)
    : normalized;
}

/** Returns true when `candidate` is strictly inside `root` without traversal. */
function _isStrictlyWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
}

/**
 * Encodes `cwd` into the exact session directory name produced by pi 1.8.0's
 * `dist/core/session-manager.js`: resolve, strip one leading slash/backslash,
 * replace every slash, backslash, and colon with `-`, and wrap in `--`.
 *
 * @param cwd Working directory path.
 * @returns Encoded single-component directory name.
 */
export function encodeSessionCwd(cwd: string): string {
  _assertNoTraversal(cwd, "cwd");
  const resolvedCwd = resolve(cwd);
  return `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
}

/** Maps `items` through `mapper` in bounded batches of `SESSION_IO_BATCH_SIZE`. */
async function _mapInBatches<T, R>(
  items: readonly T[],
  mapper: (item: T) => Promise<R>,
): Promise<R[]> {
  const batches: T[][] = [];
  items.forEach((item, index) => {
    const batchIndex = Math.floor(index / SESSION_IO_BATCH_SIZE);
    const batch = batches[batchIndex];
    if (batch === undefined) {
      batches.push([item]);
    } else {
      batch.push(item);
    }
  });
  return batches.reduce<Promise<R[]>>(async (previous, batch) => {
    const accumulated = await previous;
    const mapped = await Promise.all(batch.map(mapper));
    return [...accumulated, ...mapped];
  }, Promise.resolve([]));
}

/** Finds the highest index in `prefixes` that exists according to `lstat`. */
async function _findLastExistingPrefixIndex(
  prefixes: readonly string[],
  index = 1,
): Promise<number> {
  const prefix = prefixes[index];
  if (prefix === undefined) {
    return prefixes.length - 1;
  }
  try {
    await lstat(prefix);
    return _findLastExistingPrefixIndex(prefixes, index + 1);
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
      return index - 1;
    }
    throw error;
  }
}

/** Validates existing ancestors of `home` and returns its canonical path without creating it. */
async function _resolveHomeWithoutCreating(home: string): Promise<string> {
  const normalized = _normalizeClean(home, "home");
  const { root } = parse(normalized);
  if (normalized === root) {
    throw new Error("home must not be the filesystem root.");
  }
  const parts = normalized
    .slice(root.length)
    .split(sep)
    .filter((part) => {
      return part.length > 0;
    });
  const prefixes = parts.reduce<string[]>(
    (acc, part) => {
      return [...acc, join(acc[acc.length - 1] ?? root, part)];
    },
    [root],
  );
  const lastExistingIndex = await _findLastExistingPrefixIndex(prefixes);
  const existingPath = prefixes[lastExistingIndex] ?? root;
  const canonicalExisting =
    existingPath === root
      ? root
      : await resolveSafeDirectory({
          path: existingPath,
          label: "home",
          createMissing: false,
        });
  const remaining = parts.slice(lastExistingIndex);
  return remaining.length === 0
    ? canonicalExisting
    : join(canonicalExisting, ...remaining);
}

/** Checks a direct child directory under a verified real parent without following symlinks. */
async function _checkOptionalRealSubdir(
  parentReal: string,
  name: string,
  label: string,
): Promise<{ path: string; exists: boolean }> {
  const childPath = join(parentReal, name);
  try {
    const stats = await lstat(childPath);
    if (stats.isSymbolicLink()) {
      throw new Error(`${label} must not be a symlink: ${childPath}`);
    }
    if (!stats.isDirectory()) {
      throw new Error(`${label} must be a directory: ${childPath}`);
    }
    if ((await realpath(childPath)) !== childPath) {
      throw new Error(`${label} resolved to an unexpected alias: ${childPath}`);
    }
    return { path: childPath, exists: true };
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
      return { path: childPath, exists: false };
    }
    throw error;
  }
}

/** Builds a `SafeHomePaths` record when the sessions root does not yet exist. */
function _missingSessionsPaths(
  sessionsRoot: string,
  encoded: string,
): SafeHomePaths {
  return {
    sessionsRoot,
    cwdSessionDir: join(sessionsRoot, encoded),
    sessionsRootExists: false,
    cwdSessionDirExists: false,
  };
}

/** Validates `home/agent/sessions/<encoded-cwd>` without following symlinks or creating dirs. */
async function _inspectBirdSessionPaths(
  home: string,
  cwd: string,
): Promise<SafeHomePaths> {
  const canonicalHome = await _resolveHomeWithoutCreating(home);
  const encoded = encodeSessionCwd(cwd);
  const agent = await _checkOptionalRealSubdir(
    canonicalHome,
    "agent",
    "agent directory",
  );
  if (!agent.exists) {
    return _missingSessionsPaths(join(agent.path, "sessions"), encoded);
  }
  const sessions = await _checkOptionalRealSubdir(
    agent.path,
    "sessions",
    "sessions root",
  );
  if (!sessions.exists) {
    return _missingSessionsPaths(sessions.path, encoded);
  }
  const cwdDir = await _checkOptionalRealSubdir(
    sessions.path,
    encoded,
    "session directory",
  );
  return {
    sessionsRoot: sessions.path,
    cwdSessionDir: cwdDir.path,
    sessionsRootExists: true,
    cwdSessionDirExists: cwdDir.exists,
  };
}

/** Maps a target path to its relative path inside `realRoot` without following user symlinks. */
async function _relativeInsideRoot(
  realRoot: string,
  cleanTarget: string,
): Promise<string> {
  const mappedTarget = await normalizeDarwinSystemAlias(cleanTarget);
  if (_isStrictlyWithin(realRoot, mappedTarget)) {
    return relative(realRoot, mappedTarget);
  }
  throw new Error(
    `Session path escapes the allowed session directory: ${cleanTarget}`,
  );
}

/** Walks `segments` below `current` with `lstat`, returning the verified leaf stats. */
async function _walkConfinedSegments(
  segments: readonly string[],
  cleanTarget: string,
  index: number,
  current: string,
): Promise<Stats> {
  const segment = segments[index];
  if (segment === undefined) {
    throw new Error(`Session target must name a file: ${cleanTarget}`);
  }
  const nextPath = join(current, segment);
  const stats = await lstat(nextPath);
  if (stats.isSymbolicLink()) {
    throw new Error(`Session path must not traverse a symlink: ${nextPath}`);
  }
  if (index === segments.length - 1) {
    if (!stats.isFile()) {
      throw new Error(`Session target must be a regular file: ${nextPath}`);
    }
    return stats;
  }
  if (!stats.isDirectory()) {
    throw new Error(
      `Session directory segment is not a directory: ${nextPath}`,
    );
  }
  return _walkConfinedSegments(segments, cleanTarget, index + 1, nextPath);
}

/** Walks each segment under `realRoot` with `lstat`, rejecting any symlink or non-file leaf. */
async function _lstatConfinedFile(
  realRoot: string,
  target: string,
): Promise<{ canonicalPath: string; stats: Stats }> {
  const cleanTarget = _normalizeClean(target, "session target");
  if (!cleanTarget.endsWith(".jsonl")) {
    throw new Error(`Session target must be a .jsonl file: ${cleanTarget}`);
  }
  const rel = await _relativeInsideRoot(realRoot, cleanTarget);
  const segments = rel.split(sep).filter((segment) => {
    return segment.length > 0;
  });
  const stats = await _walkConfinedSegments(segments, cleanTarget, 0, realRoot);
  const expectedPath = join(realRoot, ...segments);
  const canonicalPath = await realpath(expectedPath);
  if (
    canonicalPath !== expectedPath ||
    !_isStrictlyWithin(realRoot, canonicalPath)
  ) {
    throw new Error(
      `Session target resolved outside the allowed directory: ${cleanTarget}`,
    );
  }
  return { canonicalPath, stats };
}

/** Parses one JSONL line while scanning for the first session header entry. */
function _parseHeaderLine(
  line: string,
): ParsedSessionHeader | null | undefined {
  if (line.trim() === "") {
    return undefined;
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!parsedJson) {
    return undefined;
  }
  const parsed = SESSION_HEADER_SCHEMA.safeParse(parsedJson);
  return parsed.success ? { id: parsed.data.id, cwd: parsed.data.cwd } : null;
}

/** Scans a session file handle up to `MAX_HEADER_SCAN_BYTES` for its header line. */
async function _scanHeaderFromHandle(
  handle: FileHandle,
): Promise<ParsedSessionHeader | undefined> {
  const decoder = new StringDecoder("utf8");
  const buffer = Buffer.allocUnsafe(HEADER_CHUNK_BYTES);
  const scan = async (
    scannedBytes: number,
    pending: string,
  ): Promise<ParsedSessionHeader | undefined> => {
    if (scannedBytes >= MAX_HEADER_SCAN_BYTES) {
      const probe = await handle.read(buffer, 0, 1, null);
      if (probe.bytesRead === 0) {
        const result = _parseHeaderLine(pending + decoder.end());
        return result ?? undefined;
      }
      throw new Error("Session header exceeds the 1 MiB scan limit.");
    }
    const readLength = Math.min(
      buffer.length,
      MAX_HEADER_SCAN_BYTES - scannedBytes,
    );
    const { bytesRead } = await handle.read(buffer, 0, readLength, null);
    if (bytesRead === 0) {
      const result = _parseHeaderLine(pending + decoder.end());
      return result ?? undefined;
    }
    const combined = pending + decoder.write(buffer.subarray(0, bytesRead));
    const lines = combined.split("\n");
    const remainder = lines.pop() ?? "";
    const matched = lines.reduce<ParsedSessionHeader | null | undefined>(
      (found, line) => {
        return found !== undefined ? found : _parseHeaderLine(line);
      },
      undefined,
    );
    if (matched !== undefined) {
      return matched ?? undefined;
    }
    return scan(scannedBytes + bytesRead, remainder);
  };
  return scan(0, "");
}

/** Opens a verified session file with `O_NOFOLLOW | O_NONBLOCK`, checks inode identity, and reads its header. */
async function _readSessionHeaderSafely(
  canonicalPath: string,
  expectedStats: Stats,
): Promise<ParsedSessionHeader | undefined> {
  let handle: FileHandle;
  try {
    handle = await open(canonicalPath, SAFE_OPEN_FLAGS);
  } catch (error: unknown) {
    if (_errorCode(error) === "ELOOP") {
      throw new Error(
        `Session path must not traverse a symlink: ${canonicalPath}`,
        { cause: error },
      );
    }
    throw error;
  }
  try {
    const fdStats = await handle.stat();
    if (
      !fdStats.isFile() ||
      fdStats.dev !== expectedStats.dev ||
      fdStats.ino !== expectedStats.ino
    ) {
      throw new Error(`Session file changed before open: ${canonicalPath}`);
    }
    return await _scanHeaderFromHandle(handle);
  } finally {
    await handle.close();
  }
}

/** Validates a session header's destination `cwd` and checks `configDir` absence there. */
async function _assertValidSessionCwd(
  options: Readonly<{
    header: ParsedSessionHeader | undefined;
    filePath: string;
    configDir?: string;
  }>,
): Promise<void> {
  const { header, filePath, configDir } = options;
  if (header === undefined) {
    throw new Error(
      `Session file is missing a valid session header: ${filePath}`,
    );
  }
  if (typeof header.cwd !== "string" || header.cwd === "") {
    throw new Error(`Session header has a missing or invalid cwd: ${filePath}`);
  }
  const realCwd = await resolveSafeDirectory({
    path: header.cwd,
    label: "session cwd",
    createMissing: false,
  });
  if (configDir !== undefined) {
    await assertConfigDirAbsentInTree({ cwd: realCwd, configDir });
  }
}

/** Validates a single session file inside `rootDir` and returns its canonical path and header. */
async function _validateContainedSessionFile(
  options: Readonly<ValidateContainedFileOptions>,
): Promise<{ canonicalPath: string; header: ParsedSessionHeader | undefined }> {
  const realRoot = await resolveSafeDirectory({
    path: _normalizeClean(options.rootDir, "sessionDir"),
    label: "sessionDir",
    createMissing: false,
  });
  const { canonicalPath, stats } = await _lstatConfinedFile(
    realRoot,
    options.target,
  );
  const header = await _readSessionHeaderSafely(canonicalPath, stats);
  if (options.requireValidCwd) {
    await _assertValidSessionCwd({
      header,
      filePath: canonicalPath,
      configDir: options.configDir,
    });
  } else if (options.requireValidHeader && header === undefined) {
    throw new Error(
      `Session file is missing a valid session header: ${canonicalPath}`,
    );
  }
  return { canonicalPath, header };
}

/**
 * Verifies a replacement session file is a real non-symlink `.jsonl` file
 * strictly inside `sessionDir` (rejecting traversal, prefix lookalikes, and
 * symlink targets before reading) and checks its destination `cwd` (plus the
 * private view's `configDir` absence when `packageDir` is supplied).
 *
 * @param options Confining session directory, target file path, and optional `packageDir`.
 */
export async function assertBirdSession(
  options: Readonly<AssertBirdSessionOptions>,
): Promise<void> {
  const configDir =
    options.packageDir !== undefined
      ? await readPrivateConfigDir(options.packageDir)
      : undefined;
  await _validateContainedSessionFile({
    rootDir: options.sessionDir,
    target: options.target,
    requireValidHeader: true,
    requireValidCwd: true,
    configDir,
  });
}

/** Validates one `.jsonl` directory entry directly inside `cwdSessionDir`. */
async function _checkSafeSessionEntry(
  cwdSessionDir: string,
  entry: Dirent,
): Promise<{ path: string; stats: Stats }> {
  const fullPath = join(cwdSessionDir, entry.name);
  if (entry.isSymbolicLink()) {
    throw new Error(
      `Session directory contains a symlinked session file: ${fullPath}`,
    );
  }
  const stats = await lstat(fullPath);
  if (stats.isSymbolicLink()) {
    throw new Error(
      `Session directory contains a symlinked session file: ${fullPath}`,
    );
  }
  if (!stats.isFile()) {
    throw new Error(
      `Session directory contains a non-regular entry: ${fullPath}`,
    );
  }
  if ((await realpath(fullPath)) !== fullPath) {
    throw new Error(
      `Session file alias drifted outside sessionDir: ${fullPath}`,
    );
  }
  return { path: fullPath, stats };
}

/** Lists and `lstat`-validates every `.jsonl` entry directly inside `cwdSessionDir`. */
async function _listSafeSessionCandidates(
  cwdSessionDir: string,
): Promise<Array<{ path: string; stats: Stats }>> {
  const entries = await readdir(cwdSessionDir, { withFileTypes: true });
  const jsonlEntries = entries.filter((entry) => {
    return entry.name.endsWith(".jsonl");
  });
  return _mapInBatches(jsonlEntries, (entry) => {
    return _checkSafeSessionEntry(cwdSessionDir, entry);
  });
}

/** Validates every enumerated `.jsonl` candidate in `cwdSessionDir` and returns their headers. */
async function _readAllSafeSessionHeaders(
  cwdSessionDir: string,
  exists: boolean,
): Promise<SessionRecord[]> {
  if (!exists) {
    return [];
  }
  const candidates = await _listSafeSessionCandidates(cwdSessionDir);
  return _mapInBatches(candidates, async ({ path, stats }) => {
    const header = await _readSessionHeaderSafely(path, stats);
    return { path, mtimeMs: stats.mtimeMs, header };
  });
}

/** Returns true when a `--session` / `--fork` operand is treated as a file path by pi 1.8.0. */
function _looksLikeSessionPath(operand: string): boolean {
  return (
    operand.includes("/") ||
    operand.includes("\\") ||
    operand.endsWith(".jsonl")
  );
}

/** Checks that `--fork` and `--session-id` are not combined with conflicting flags. */
function _assertNoSessionFlagConflicts(flags: ReadonlySet<string>): void {
  if (flags.has("--fork")) {
    const conflicts = [
      "--session",
      "--continue",
      "-c",
      "--resume",
      "-r",
      "--no-session",
    ].filter((flag) => {
      return flags.has(flag);
    });
    if (conflicts.length > 0) {
      throw new Error(
        `--fork cannot be combined with ${conflicts.join(", ")}.`,
      );
    }
  }
  if (flags.has("--session-id")) {
    const conflicts = [
      "--session",
      "--continue",
      "-c",
      "--resume",
      "-r",
    ].filter((flag) => {
      return flags.has(flag);
    });
    if (conflicts.length > 0) {
      throw new Error(
        `--session-id cannot be combined with ${conflicts.join(", ")}.`,
      );
    }
  }
}

/** Resolves a `--session` or `--fork` ID (exact or unique prefix) in `cwdSessionDir`. */
function _matchSessionById(
  operand: string,
  records: ReadonlyArray<{
    path: string;
    header: ParsedSessionHeader | undefined;
  }>,
): string {
  if (
    operand === "." ||
    operand === ".." ||
    operand.includes("..") ||
    !SESSION_PREFIX_PATTERN.test(operand)
  ) {
    throw new Error(`Invalid session ID "${operand}".`);
  }
  const withHeaders = records.filter(
    (record): record is { path: string; header: ParsedSessionHeader } => {
      return record.header !== undefined;
    },
  );
  const exact = withHeaders.filter((record) => {
    return record.header.id === operand;
  });
  if (exact.length > 1) {
    throw new Error(
      `Ambiguous session ID "${operand}": matches ${exact.length} sessions.`,
    );
  }
  if (exact[0] !== undefined) {
    return exact[0].path;
  }
  const prefix = withHeaders.filter((record) => {
    return record.header.id.startsWith(operand);
  });
  if (prefix.length > 1) {
    throw new Error(
      `Ambiguous session ID prefix "${operand}": matches ${prefix.length} sessions.`,
    );
  }
  if (prefix[0] === undefined) {
    throw new Error(`No session found matching "${operand}".`);
  }
  return prefix[0].path;
}

/** Validates and resolves an explicit path operand for `--session`, `--fork`, or `--export`. */
function _resolveExplicitSessionPath(
  flag: string,
  value: string,
  cwd: string,
  userHome: string,
): string {
  _assertNoTraversal(value, flag);
  return resolveUserPath({ input: value, cwd, userHome });
}

/** Resolves one `--session`, `--fork`, `--export`, or `--session-id` flag token. */
async function _resolveSessionFlagValue(
  options: Readonly<ResolveSessionFlagOptions>,
): Promise<string> {
  const { flag, value, cwd, userHome, paths, records, configDir } = options;
  if (flag === "--session-id") {
    return _validateSessionIdOperand({ value, paths, records, configDir });
  }
  const isPath = flag === "--export" || _looksLikeSessionPath(value);
  const candidatePath = isPath
    ? _resolveExplicitSessionPath(flag, value, cwd, userHome)
    : _matchSessionById(value, records);
  const { canonicalPath } = await _validateContainedSessionFile({
    rootDir: paths.sessionsRoot,
    target: candidatePath,
    requireValidHeader: flag !== "--export",
    requireValidCwd: flag === "--session",
    configDir,
  });
  return canonicalPath;
}

/** Validates `--session-id <id>` format and any matching existing session file. */
async function _validateSessionIdOperand(
  options: Readonly<ValidateSessionIdOptions>,
): Promise<string> {
  const { value, paths, records, configDir } = options;
  if (!SESSION_ID_PATTERN.test(value)) {
    throw new Error(
      `Invalid session ID "${value}": must use only letters, digits, '.', '_', or '-' and start and end with an alphanumeric character.`,
    );
  }
  const exact = records.filter((record) => {
    return record.header?.id === value;
  });
  if (exact.length > 1) {
    throw new Error(
      `Ambiguous session ID "${value}": matches ${exact.length} sessions.`,
    );
  }
  if (exact[0] !== undefined) {
    await _validateContainedSessionFile({
      rootDir: paths.cwdSessionDir,
      target: exact[0].path,
      requireValidHeader: true,
      requireValidCwd: true,
      configDir,
    });
  }
  return value;
}

/** Validates the newest matching session candidate selected by `-c`/`--continue`. */
async function _validateContinueCandidate(
  cwd: string,
  records: readonly SessionRecord[],
  configDir: string | undefined,
): Promise<void> {
  const resolvedCwd = resolve(cwd);
  const sorted = [...records].sort((left, right) => {
    return right.mtimeMs - left.mtimeMs;
  });
  const recent = sorted.find((record) => {
    const headerCwd = record.header?.cwd;
    return (
      typeof headerCwd === "string" &&
      headerCwd !== "" &&
      resolve(cwd, headerCwd) === resolvedCwd
    );
  });
  if (recent !== undefined) {
    await _assertValidSessionCwd({
      header: recent.header,
      filePath: recent.path,
      configDir,
    });
  }
}

/** Validates candidates enumerated by `-c`/`--continue` or `-r`/`--resume`. */
async function _validateEnumeratedSessions(
  options: Readonly<ValidateEnumeratedOptions>,
): Promise<void> {
  const { flags, cwd, records, configDir } = options;
  if (flags.has("-r") || flags.has("--resume")) {
    await _mapInBatches(records, async (record) => {
      if (record.header !== undefined) {
        await _assertValidSessionCwd({
          header: record.header,
          filePath: record.path,
          configDir,
        });
      }
    });
    return;
  }
  if (flags.has("-c") || flags.has("--continue")) {
    await _validateContinueCandidate(cwd, records, configDir);
  }
}

/** Collects active pre-delimiter flag names and rejects caller-supplied `--session-dir`. */
function _collectSessionFlags(tokens: readonly CliToken[]): Set<string> {
  const flags = new Set<string>();
  tokens.forEach((token) => {
    if (token.kind !== "flag") {
      return;
    }
    if (
      token.flag === "--session-dir" ||
      token.flag.startsWith("--session-dir=")
    ) {
      throw new Error(
        "--session-dir is managed automatically on isolated launches.",
      );
    }
    flags.add(token.flag);
  });
  _assertNoSessionFlagConflicts(flags);
  return flags;
}

const SESSION_VALUE_FLAGS = new Set([
  "--session",
  "--session-id",
  "--fork",
  "--export",
]);

/** Returns true when pi will enumerate `cwdSessionDir` for the given flags. */
function _needsSessionEnumeration(
  flags: ReadonlySet<string>,
  tokens: readonly CliToken[],
): boolean {
  if (
    flags.has("-c") ||
    flags.has("--continue") ||
    flags.has("-r") ||
    flags.has("--resume") ||
    flags.has("--session-id")
  ) {
    return true;
  }
  return tokens.some((token) => {
    return (
      token.kind === "flag" &&
      (token.flag === "--session" || token.flag === "--fork") &&
      token.value !== undefined &&
      !_looksLikeSessionPath(token.value)
    );
  });
}

/** Appends rewritten argv segment(s) for a single token to `rewritten`. */
async function _appendRewrittenToken(
  token: CliToken,
  options: Readonly<RewriteSessionTokensOptions>,
  rewritten: string[],
): Promise<void> {
  if (token.kind === "delimiter") {
    rewritten.push("--");
    return;
  }
  if (token.kind === "positional") {
    rewritten.push(token.value);
    return;
  }
  if (token.kind === "file") {
    rewritten.push(token.raw);
    return;
  }
  rewritten.push(token.flag);
  if (token.value === undefined) {
    return;
  }
  const nextValue = SESSION_VALUE_FLAGS.has(token.flag)
    ? await _resolveSessionFlagValue({
        flag: token.flag,
        value: token.value,
        cwd: options.cwd,
        userHome: options.userHome,
        paths: options.paths,
        records: options.records,
        configDir: options.configDir,
      })
    : token.value;
  rewritten.push(nextValue);
}

/** Rewrites tokenized arguments, validating session flags in place. */
async function _rewriteSessionTokens(
  options: Readonly<RewriteSessionTokensOptions>,
): Promise<string[]> {
  const rewritten: string[] = [];
  await options.tokens.reduce(async (previous, token) => {
    await previous;
    await _appendRewrittenToken(token, options, rewritten);
  }, Promise.resolve());
  return rewritten;
}

/**
 * Validates bird session confinement before launch, supplies one absolute
 * `--session-dir` pointing at `<home>/agent/sessions/<encoded-cwd>` (unless
 * `--no-session` was deliberately passed), rejects unsafe symlinks/traversal/
 * foreign paths/ambiguous IDs before reading targets, and never auto-resumes.
 *
 * @param options Bird home, cwd, parsed user args, optional `packageDir` and `userHome`.
 * @returns New argv array with validated session arguments.
 */
export async function resolveSessionArgs(
  options: Readonly<ResolveSessionArgsOptions>,
): Promise<string[]> {
  const { home, cwd, args, packageDir, userHome = homedir() } = options;
  const { tokens } = tokenizeIsolatedArgs(args);
  const flags = _collectSessionFlags(tokens);
  const [paths, configDir] = await Promise.all([
    _inspectBirdSessionPaths(home, cwd),
    packageDir !== undefined
      ? readPrivateConfigDir(packageDir)
      : Promise.resolve(undefined),
  ]);
  const records = _needsSessionEnumeration(flags, tokens)
    ? await _readAllSafeSessionHeaders(
        paths.cwdSessionDir,
        paths.cwdSessionDirExists,
      )
    : [];
  await _validateEnumeratedSessions({ flags, cwd, records, configDir });
  const rewritten = await _rewriteSessionTokens({
    tokens,
    cwd,
    userHome,
    paths,
    records,
    configDir,
  });
  return flags.has("--no-session")
    ? rewritten
    : ["--session-dir", paths.cwdSessionDir, ...rewritten];
}
