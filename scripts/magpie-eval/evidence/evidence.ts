import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  readlink,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  normalize,
  parse,
  relative,
  sep,
} from "node:path";
import { z } from "zod";
import { canonicalizeJson } from "../baseline/baseline.ts";
import {
  ATTEMPT_SCHEMA,
  CAMPAIGN_SCHEMA,
  EVIDENCE_KIND_SCHEMA,
  LOGICAL_PATH_SCHEMA,
  RESOURCES_LIST_SCHEMA,
  RUN_ID_SCHEMA,
  SUMMARY_SCHEMA,
} from "./schemas.ts";
import type {
  Attempt,
  Campaign,
  EvidenceKind,
  Resource,
  Summary,
} from "./schemas.ts";

const SAFE_READ_FLAGS =
  constants.O_RDONLY |
  (constants.O_NOFOLLOW ?? 0) |
  (constants.O_NONBLOCK ?? 0);

const EXCLUSIVE_WRITE_FLAGS =
  constants.O_CREAT |
  constants.O_EXCL |
  constants.O_WRONLY |
  (constants.O_NOFOLLOW ?? 0);

const DARWIN_SYSTEM_LINKS: Readonly<Record<string, string>> = {
  "/var": "private/var",
  "/tmp": "private/tmp",
  "/etc": "private/etc",
};

const DESTRUCTIVE_PATHS = new Set([
  "/",
  "/Users",
  "/home",
  "/tmp",
  "/private",
  "/private/tmp",
  "/private/var",
  "/var",
  "/var/folders",
  "/etc",
  "/private/etc",
  "/opt",
  "/opt/m2",
  "/usr",
  "/bin",
  "/sbin",
  "/System",
  "/Applications",
  "/Library",
  "/root",
]);

const SCRATCH_MARKER_NAME = ".magpie-owned-scratch" as const;

const SCRATCH_MARKER_SCHEMA = z.strictObject({
  schemaVersion: z.literal(1),
  runId: RUN_ID_SCHEMA,
  token: z.string().regex(/^[0-9a-f]{32}$/),
});

const ISOLATED_CONFIG_TOKEN_RE = /\.?pi-isolated-[0-9a-f]{32}/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\b(?:bearer|basic)\s+[a-z0-9._~+/=-]{4,}/i,
  /authorization\s*:/i,
  /set-cookie\s*:/i,
  /x-api-key\s*:/i,
  /-----begin\s/i,
  /\bsk-[a-z0-9_-]{4,}/i,
  /(?:^|[^a-z0-9])gh[pousr]_[a-z0-9_]{4,}/i,
  /github_pat_[a-z0-9_]{4,}/i,
  /\bAKIA[0-9A-Z]{16}\b/,
  /eyJ[A-Za-z0-9_-]{10,}\./,
  ISOLATED_CONFIG_TOKEN_RE,
  /secret|password|passwd|private_key|api_key|apikey|access_token|refresh_token|client_secret|sentinel/i,
];

const HOST_PATH_VALUE_PATTERNS: readonly RegExp[] = [
  /\/Users\//i,
  /(?<!\/run\/m2)\/home\//i,
  /\/private\/(?:tmp|var|etc)\//i,
  /\/var\/folders\//i,
  /\/root\//i,
  /(?:^|[^a-z0-9_-])\/tmp\//i,
  /(?:^|[^a-z0-9_-])\/etc\//i,
  /file:\/\//i,
  /(?:^|[^A-Za-z0-9])[A-Za-z]:\\/,
  /\\\\[A-Za-z0-9_.-]+\\/,
  ISOLATED_CONFIG_TOKEN_RE,
];

/** Options accepted by `saveEvidence`. */
export type SaveEvidenceOptions = {
  out: string;
  kind: string;
  value: unknown;
  inputs?: string;
  sentinels?: readonly string[];
};

/** Validated evidence set returned by `readEvidence`. */
export type ReadEvidenceResult = {
  campaign: Campaign;
  resources: Resource[];
  attempts: Attempt[];
};

/** Options for allocating an owned disposable native scratch directory. */
export type CreateOwnedScratchOptions = {
  parentDir: string;
  runId: string;
  out: string;
  inputs?: string;
};

/** Options for safely deleting an owned disposable native scratch directory. */
export type CleanupOwnedScratchOptions = {
  scratchDir: string;
  runId: string;
  out: string;
  inputs?: string;
};

/** Runtime-only host roots used when expanding `$INPUTS`/`$SCRATCH`/`$CAMPAIGN`. */
export type LogicalPathRoots = {
  inputs: string;
  scratch: string;
  campaign: string;
};

/** Options for expanding a logical token path at replay time. */
export type ExpandLogicalPathOptions = {
  logicalPath: string;
  roots: Readonly<LogicalPathRoots>;
};

/** Options for scanning a value and serialized bytes for disallowed leaks. */
export type LeakScanOptions = {
  label: string;
  forbiddenPaths?: readonly string[];
  sentinels?: readonly string[];
};

/** Extracts an errno code from an unknown filesystem error. */
function _errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

/**
 * Formats a safe Zod validation error without echoing received values or
 * unknown key names.
 *
 * @param label Fixed label naming the validated document.
 * @param error Zod validation error to sanitize.
 * @returns Sanitized error string containing only safe path and code.
 */
export function formatSafeZodError(label: string, error: z.ZodError): string {
  const first = error.issues[0];
  if (first === undefined) {
    return `Evidence validation failed for ${label} (invalid_schema).`;
  }
  const safePath =
    first.path.length === 0
      ? "root"
      : first.path
          .map((segment) => {
            return typeof segment === "number"
              ? `[${segment}]`
              : /^[A-Za-z0-9_.-]{1,40}$/.test(String(segment))
                ? String(segment)
                : "<field>";
          })
          .join(".");
  const safeCode =
    first.code === "unrecognized_keys" ? "unknown_key" : String(first.code);
  return `Evidence validation failed for ${label} at ${safePath} (${safeCode}).`;
}

/** Validates `value` against `schema`, throwing only safe diagnostics. */
function _parseStrictSafe<T>(
  schema: z.ZodType<T>,
  value: unknown,
  label: string,
): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new Error(formatSafeZodError(label, parsed.error));
  }
  return parsed.data;
}

/**
 * Parses UTF-8 JSON and validates it against `schema` without leaking raw
 * syntax excerpts, received values, or unknown key names.
 *
 * @param rawText Raw UTF-8 JSON text.
 * @param schema Strict Zod schema.
 * @param label Fixed safe label for diagnostics.
 * @returns Validated value of type `T`.
 */
export function parseJsonStrictSafe<T>(
  rawText: string,
  schema: z.ZodType<T>,
  label: string,
): T {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    throw new Error(`Invalid JSON in ${label}.`);
  }
  return _parseStrictSafe(schema, parsedJson, label);
}

/** Returns true when `text` contains any forbidden ASCII control character. */
function _hasControlChar(text: string): boolean {
  return [...text].some((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code <= 0x1f || code === 0x7f;
  });
}

/** Collects host path strings that must never appear in serialized evidence. */
function _collectForbiddenLiterals(
  forbiddenPaths: readonly string[],
  sentinels: readonly string[],
): string[] {
  const home = homedir();
  const base: string[] = [];
  if (home.length > 1 && home !== "/nonexistent" && home !== "/root") {
    base.push(home);
  }
  forbiddenPaths.forEach((item) => {
    if (item.length > 1) {
      base.push(item);
    }
  });
  sentinels.forEach((item) => {
    if (item.length > 0) {
      base.push(item);
    }
  });
  return base;
}

/** Checks a single key or string value for patterns without leaking its text. */
function _assertSafeString(
  text: string,
  role: "key" | "value",
  literals: readonly string[],
  label: string,
): void {
  if (_hasControlChar(text)) {
    throw new Error(
      `Evidence ${label} rejected: control character in ${role}.`,
    );
  }
  const hasSecret = SECRET_VALUE_PATTERNS.some((pattern) => {
    return pattern.test(text);
  });
  if (hasSecret) {
    throw new Error(`Evidence ${label} rejected: disallowed ${role} pattern.`);
  }
  if (
    HOST_PATH_VALUE_PATTERNS.some((pattern) => {
      return pattern.test(text);
    })
  ) {
    throw new Error(
      `Evidence ${label} rejected: host path pattern in ${role}.`,
    );
  }
  if (
    literals.some((literal) => {
      return text.includes(literal);
    })
  ) {
    throw new Error(
      `Evidence ${label} rejected: forbidden literal in ${role}.`,
    );
  }
}

/** Recursively scans a parsed JSON value for unsafe keys or string values. */
function _scanValueRecursive(
  value: unknown,
  literals: readonly string[],
  label: string,
  depth: number,
): void {
  if (depth > 32) {
    throw new Error(`Evidence ${label} rejected: nesting depth exceeded.`);
  }
  if (typeof value === "string") {
    _assertSafeString(value, "value", literals, label);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item) => {
      _scanValueRecursive(item, literals, label, depth + 1);
    });
    return;
  }
  if (typeof value === "object" && value !== null) {
    Object.entries(value as Record<string, unknown>).forEach(([key, entry]) => {
      _assertSafeString(key, "key", literals, label);
      _scanValueRecursive(entry, literals, label, depth + 1);
    });
  }
}

/**
 * Recursively scans a parsed record and its UTF-8 serialized JSON bytes for
 * leaked host paths, headers, credentials, control characters, and sentinels.
 * Never echoes offending bytes in thrown errors.
 *
 * @param value Parsed record to inspect.
 * @param serialized Serialized UTF-8 JSON bytes or string.
 * @param options Label, forbidden host paths, and extra sentinel strings.
 */
export function assertNoLeakedBytes(
  value: unknown,
  serialized: Uint8Array | string,
  options: Readonly<LeakScanOptions>,
): void {
  const literals = _collectForbiddenLiterals(
    options.forbiddenPaths ?? [],
    options.sentinels ?? [],
  );
  _scanValueRecursive(value, literals, options.label, 0);
  const bytes =
    typeof serialized === "string"
      ? Buffer.from(serialized, "utf8")
      : serialized;
  if (bytes.includes(0)) {
    throw new Error(`Evidence ${options.label} rejected: NUL byte detected.`);
  }
  const text = Buffer.from(bytes).toString("utf8");
  if (ISOLATED_CONFIG_TOKEN_RE.test(text)) {
    throw new Error(
      `Evidence ${options.label} rejected: isolated config token detected.`,
    );
  }
  const hasLiteral = literals.some((literal) => {
    return text.includes(literal);
  });
  if (hasLiteral) {
    throw new Error(
      `Evidence ${options.label} rejected: forbidden byte sequence.`,
    );
  }
}

/** Validates basic absolute path syntax with no traversal or NUL bytes. */
function _assertCleanAbsolute(target: string, label: string): string {
  if (target === "" || target.includes("\0") || !isAbsolute(target)) {
    throw new Error(`${label} must be a non-empty absolute path.`);
  }
  if (target.split(/[/\\]/).includes("..")) {
    throw new Error(`${label} must not contain parent traversal segments.`);
  }
  const normalized = normalize(target);
  const { root } = parse(normalized);
  if (normalized === root) {
    throw new Error(`${label} must not be the filesystem root.`);
  }
  return normalized.endsWith(sep)
    ? normalized.slice(0, -sep.length)
    : normalized;
}

/** Allows macOS root-owned `/var`, `/tmp`, and `/etc` OS aliases only. */
async function _isAllowedDarwinSystemLink(prefix: string): Promise<boolean> {
  if (process.platform !== "darwin") {
    return false;
  }
  const expected = DARWIN_SYSTEM_LINKS[prefix];
  if (expected === undefined) {
    return false;
  }
  const [stats, target] = await Promise.all([lstat(prefix), readlink(prefix)]);
  return stats.isSymbolicLink() && stats.uid === 0 && target === expected;
}

/** Walks path prefixes from root, refusing user symlinks and non-directories. */
async function _walkPrefixes(
  prefixes: readonly string[],
  index: number,
  canonicalParent: string,
  label: string,
): Promise<{ canonical: string; exists: boolean }> {
  const prefix = prefixes[index];
  if (prefix === undefined) {
    return { canonical: canonicalParent, exists: true };
  }
  let stats;
  try {
    stats = await lstat(prefix);
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
      const rest = prefixes.slice(index).map((item) => {
        return basename(item);
      });
      return { canonical: join(canonicalParent, ...rest), exists: false };
    }
    throw error;
  }
  if (stats.isSymbolicLink()) {
    const darwinTarget = DARWIN_SYSTEM_LINKS[prefix];
    if (
      darwinTarget !== undefined &&
      (await _isAllowedDarwinSystemLink(prefix))
    ) {
      return _walkPrefixes(prefixes, index + 1, join("/", darwinTarget), label);
    }
    throw new Error(`${label} must not traverse a symlink.`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`${label} contains a non-directory segment.`);
  }
  return _walkPrefixes(
    prefixes,
    index + 1,
    join(canonicalParent, basename(prefix)),
    label,
  );
}

/** Builds root-to-leaf path prefixes for a normalized absolute path. */
function _buildPrefixes(trimmed: string): { root: string; prefixes: string[] } {
  const { root } = parse(trimmed);
  const parts = trimmed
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
  return { root, prefixes };
}

/** Rejects destructive targets such as system roots, `homedir()`, and `tmpdir()`. */
async function _assertNotDestructive(
  canonical: string,
  label: string,
): Promise<void> {
  if (DESTRUCTIVE_PATHS.has(canonical)) {
    throw new Error(`${label} must not target a protected system directory.`);
  }
  const realHome = await realpath(homedir()).catch(() => {
    return homedir();
  });
  const realTmp = await realpath(tmpdir()).catch(() => {
    return tmpdir();
  });
  if (canonical === realHome || canonical === realTmp) {
    throw new Error(`${label} must not target home or temp root directly.`);
  }
}

/** Rejects any path residing inside (or equal to) a Git repository worktree. */
async function _assertOutsideGitRepo(
  canonical: string,
  label: string,
): Promise<void> {
  const check = async (cursor: string): Promise<void> => {
    try {
      await lstat(join(cursor, ".git"));
      throw new Error(`${label} must lie outside any Git repository.`);
    } catch (error: unknown) {
      const code = _errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw error;
      }
    }
    const parent = dirname(cursor);
    if (parent !== cursor) {
      await check(parent);
    }
  };
  await check(canonical);
}

/** Returns true if two canonical paths are equal or one nests inside the other. */
function _pathsOverlap(left: string, right: string): boolean {
  if (left === right) {
    return true;
  }
  return left.startsWith(`${right}${sep}`) || right.startsWith(`${left}${sep}`);
}

/**
 * Validates that `target` is a clean absolute non-symlink directory path
 * outside every Git repository and protected root.
 *
 * @param target Candidate destination or scratch path.
 * @param label Safe diagnostic label (never echoes user secrets).
 * @returns Canonical resolved path and whether it currently exists.
 */
export async function assertSafeEvidencePath(
  target: string,
  label: string,
): Promise<{ canonical: string; exists: boolean }> {
  const trimmed = _assertCleanAbsolute(target, label);
  const { root, prefixes } = _buildPrefixes(trimmed);
  const walked = await _walkPrefixes(prefixes, 1, root, label);
  if (walked.exists) {
    const actual = await realpath(trimmed);
    if (actual !== walked.canonical) {
      throw new Error(`${label} canonical path drifted.`);
    }
  }
  await _assertNotDestructive(walked.canonical, label);
  await _assertOutsideGitRepo(walked.canonical, label);
  return walked;
}

/** Validates `out` and rejects overlap with optional `inputs` directory. */
async function _resolveValidatedOut(
  out: string,
  inputs?: string,
): Promise<{
  canonicalOut: string;
  exists: boolean;
  canonicalInputs?: string;
}> {
  const resolvedOut = await assertSafeEvidencePath(out, "evidence destination");
  if (inputs === undefined) {
    return { canonicalOut: resolvedOut.canonical, exists: resolvedOut.exists };
  }
  const trimmedInputs = _assertCleanAbsolute(inputs, "inputs directory");
  const { root, prefixes } = _buildPrefixes(trimmedInputs);
  const resolvedInputs = await _walkPrefixes(
    prefixes,
    1,
    root,
    "inputs directory",
  );
  if (_pathsOverlap(resolvedOut.canonical, resolvedInputs.canonical)) {
    throw new Error("Evidence destination must not overlap inputs directory.");
  }
  return {
    canonicalOut: resolvedOut.canonical,
    exists: resolvedOut.exists,
    canonicalInputs: resolvedInputs.canonical,
  };
}

/** Reads an existing non-symlink regular file safely, returning `undefined` on ENOENT. */
async function _readOptionalRegularFile(
  filePath: string,
  label: string,
): Promise<Buffer | undefined> {
  let stats;
  try {
    stats = await lstat(filePath);
  } catch (error: unknown) {
    if (_errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  const handle = await open(filePath, SAFE_READ_FLAGS);
  try {
    const fdStats = await handle.stat();
    if (
      !fdStats.isFile() ||
      fdStats.dev !== stats.dev ||
      fdStats.ino !== stats.ino
    ) {
      throw new Error(`${label} changed before open.`);
    }
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/** Writes `bytes` to `targetPath` via exclusive temp file (0600), fsync, and rename. */
async function _writeAtomicPrivateFile(
  dir: string,
  fileName: string,
  bytes: Uint8Array,
): Promise<void> {
  const targetPath = join(dir, fileName);
  const existing = await lstat(targetPath).catch((error: unknown) => {
    if (_errorCode(error) === "ENOENT") {
      return undefined;
    }
    throw error;
  });
  if (
    existing !== undefined &&
    (existing.isSymbolicLink() || !existing.isFile())
  ) {
    throw new Error(
      `Refusing to overwrite non-regular evidence file ${fileName}.`,
    );
  }
  const tmpPath = join(
    dir,
    `.tmp-${fileName}-${randomBytes(12).toString("hex")}`,
  );
  const handle = await open(tmpPath, EXCLUSIVE_WRITE_FLAGS, 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } catch (error: unknown) {
    await handle.close().catch(() => {});
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await rename(tmpPath, targetPath);
  } catch (error: unknown) {
    await unlink(tmpPath).catch(() => {});
    throw error;
  }
}

/** Ensures `canonicalOut` exists with private mode `0o700`. */
async function _ensurePrivateOutDir(
  canonicalOut: string,
  exists: boolean,
): Promise<void> {
  if (!exists) {
    await mkdir(canonicalOut, { recursive: true, mode: 0o700 });
  }
  const stats = await lstat(canonicalOut);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error("Evidence destination must be a regular directory.");
  }
  const canonical = await realpath(canonicalOut);
  if (canonical !== canonicalOut) {
    throw new Error("Evidence destination traversed an unexpected symlink.");
  }
  if ((stats.mode & 0o777) !== 0o700) {
    throw new Error("Evidence destination directory must have mode 0700.");
  }
}

/** Validates an unknown payload for `kind` and returns its parsed value. */
function _validateByKind(
  kind: EvidenceKind,
  value: unknown,
): Campaign | Resource[] | Attempt | Summary {
  if (kind === "campaign") {
    return _parseStrictSafe(CAMPAIGN_SCHEMA, value, "campaign");
  }
  if (kind === "resources") {
    return _parseStrictSafe(RESOURCES_LIST_SCHEMA, value, "resources");
  }
  if (kind === "attempt") {
    return _parseStrictSafe(ATTEMPT_SCHEMA, value, "attempt");
  }
  return _parseStrictSafe(SUMMARY_SCHEMA, value, "summary");
}

/** Parses and validates every line of an existing `attempts.jsonl` buffer. */
function _parseAttemptsJsonl(
  raw: Buffer,
  forbiddenPaths: readonly string[],
): Attempt[] {
  const lines = raw
    .toString("utf8")
    .split("\n")
    .filter((line) => {
      return line.length > 0;
    });
  return lines.map((line, index) => {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line);
    } catch {
      throw new Error(
        `Evidence attempts.jsonl line ${index + 1} is invalid JSON.`,
      );
    }
    const label = `attempt[${index}]`;
    const attempt = _parseStrictSafe(ATTEMPT_SCHEMA, parsedJson, label);
    assertNoLeakedBytes(attempt, line, { label, forbiddenPaths });
    return attempt;
  });
}

type ParseJsonFileSafeOptions<T> = {
  buffer: Buffer;
  schema: z.ZodType<T>;
  label: string;
  forbiddenPaths: readonly string[];
};

/** Parses UTF-8 JSON buffer with strict schema and leak scan, no raw echoes. */
function _parseJsonFileSafe<T>(
  options: Readonly<ParseJsonFileSafeOptions<T>>,
): T {
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(options.buffer.toString("utf8"));
  } catch {
    throw new Error(`Evidence ${options.label} is invalid JSON.`);
  }
  const validated = _parseStrictSafe(options.schema, rawJson, options.label);
  assertNoLeakedBytes(validated, options.buffer, {
    label: options.label,
    forbiddenPaths: options.forbiddenPaths,
  });
  return validated;
}

/** Appends one validated attempt to `attempts.jsonl` atomically (0600). */
async function _appendAttemptAtomic(
  canonicalOut: string,
  attempt: Readonly<Attempt>,
  forbiddenPaths: readonly string[],
): Promise<void> {
  const existing = await _readOptionalRegularFile(
    join(canonicalOut, "attempts.jsonl"),
    "attempts.jsonl",
  );
  const priorRows =
    existing === undefined ? [] : _parseAttemptsJsonl(existing, forbiddenPaths);
  const combined = `${[...priorRows, attempt]
    .map((row) => {
      return canonicalizeJson(row);
    })
    .join("\n")}\n`;
  await _writeAtomicPrivateFile(
    canonicalOut,
    "attempts.jsonl",
    Buffer.from(combined, "utf8"),
  );
}

/** Maps a non-attempt evidence kind to its retained filename. */
function _fileNameForKind(kind: Exclude<EvidenceKind, "attempt">): string {
  if (kind === "campaign") {
    return "campaign.json";
  }
  return kind === "resources" ? "resources.json" : "summary.json";
}

/**
 * Validates `value` against the strict schema for `kind`, scans serialized
 * bytes for leaks before touching disk, and persists atomically (`0700` dir,
 * `0600` files, exclusive temp + `fsync` + `rename`) outside any Git repo.
 *
 * @param options Destination `out`, enumerated `kind`, payload `value`, optional `inputs`/`sentinels`.
 */
export async function saveEvidence(
  options: Readonly<SaveEvidenceOptions>,
): Promise<void> {
  const kindParsed = EVIDENCE_KIND_SCHEMA.safeParse(options.kind);
  if (!kindParsed.success) {
    throw new Error("Unsupported evidence record kind.");
  }
  const kind = kindParsed.data;
  const validated = _validateByKind(kind, options.value);
  const { canonicalOut, exists, canonicalInputs } = await _resolveValidatedOut(
    options.out,
    options.inputs,
  );
  const forbiddenPaths = [
    canonicalOut,
    options.out,
    ...(canonicalInputs !== undefined ? [canonicalInputs] : []),
    ...(options.inputs !== undefined ? [options.inputs] : []),
  ];
  const serialized =
    kind === "attempt"
      ? `${canonicalizeJson(validated)}\n`
      : `${JSON.stringify(validated, undefined, 2)}\n`;
  assertNoLeakedBytes(validated, serialized, {
    label: kind,
    forbiddenPaths,
    sentinels: options.sentinels,
  });
  await _ensurePrivateOutDir(canonicalOut, exists);
  if (kind === "attempt") {
    await _appendAttemptAtomic(
      canonicalOut,
      validated as Attempt,
      forbiddenPaths,
    );
    return;
  }
  await _writeAtomicPrivateFile(
    canonicalOut,
    _fileNameForKind(kind),
    Buffer.from(serialized, "utf8"),
  );
}

/**
 * Reads and re-validates persisted sanitized evidence from `out`, rejecting
 * symlinks, Git repositories, malformed JSON, schema violations, and leaks.
 *
 * @param out Private campaign evidence destination directory.
 * @returns Validated campaign, resources array, and attempts array.
 */
export async function readEvidence(out: string): Promise<ReadEvidenceResult> {
  const { canonicalOut, exists } = await _resolveValidatedOut(out);
  if (!exists) {
    throw new Error("Evidence destination directory does not exist.");
  }
  const forbiddenPaths = [canonicalOut, out];
  const [campaignBuf, resourcesBuf, attemptsBuf] = await Promise.all([
    _readOptionalRegularFile(
      join(canonicalOut, "campaign.json"),
      "campaign.json",
    ),
    _readOptionalRegularFile(
      join(canonicalOut, "resources.json"),
      "resources.json",
    ),
    _readOptionalRegularFile(
      join(canonicalOut, "attempts.jsonl"),
      "attempts.jsonl",
    ),
  ]);
  if (campaignBuf === undefined) {
    throw new Error("Missing required campaign.json in evidence destination.");
  }
  const campaign = _parseJsonFileSafe({
    buffer: campaignBuf,
    schema: CAMPAIGN_SCHEMA,
    label: "campaign",
    forbiddenPaths,
  });
  const resources =
    resourcesBuf === undefined
      ? []
      : _parseJsonFileSafe({
          buffer: resourcesBuf,
          schema: RESOURCES_LIST_SCHEMA,
          label: "resources",
          forbiddenPaths,
        });
  const attempts =
    attemptsBuf === undefined
      ? []
      : _parseAttemptsJsonl(attemptsBuf, forbiddenPaths);
  return { campaign, resources, attempts };
}

/**
 * Allocates a private (`0700`) owned native scratch directory separate from
 * retained evidence, stamped with `.magpie-owned-scratch` for safe cleanup.
 *
 * @param options Scratch parent dir, run ID, and retained evidence/input paths.
 * @returns Canonical path to the newly created scratch directory.
 */
export async function createOwnedScratch(
  options: Readonly<CreateOwnedScratchOptions>,
): Promise<string> {
  const runId = _parseStrictSafe(RUN_ID_SCHEMA, options.runId, "runId");
  const parent = await assertSafeEvidencePath(
    options.parentDir,
    "scratch parent directory",
  );
  await _assertNoScratchOverlap(
    parent.canonical,
    options.out,
    options.inputs,
    "Scratch parent",
  );
  await _ensurePrivateOutDir(parent.canonical, parent.exists);
  const scratchDir = join(
    parent.canonical,
    `magpie-scratch-${runId}-${randomBytes(8).toString("hex")}`,
  );
  await mkdir(scratchDir, { recursive: false, mode: 0o700 });
  const marker = {
    schemaVersion: 1 as const,
    runId,
    token: randomBytes(16).toString("hex"),
  };
  try {
    await _writeAtomicPrivateFile(
      scratchDir,
      SCRATCH_MARKER_NAME,
      Buffer.from(`${canonicalizeJson(marker)}\n`, "utf8"),
    );
  } catch (error: unknown) {
    await rmdir(scratchDir).catch(() => {});
    throw error;
  }
  return scratchDir;
}

/** Rejects `candidate` when it overlaps retained evidence or inputs directories. */
async function _assertNoScratchOverlap(
  candidate: string,
  out: string,
  inputs: string | undefined,
  action: string,
): Promise<void> {
  const { canonicalOut, canonicalInputs } = await _resolveValidatedOut(
    out,
    inputs,
  );
  if (_pathsOverlap(candidate, canonicalOut)) {
    throw new Error(`${action} must not overlap evidence destination.`);
  }
  if (
    canonicalInputs !== undefined &&
    _pathsOverlap(candidate, canonicalInputs)
  ) {
    throw new Error(`${action} must not overlap inputs directory.`);
  }
}

/** Reads and validates `.magpie-owned-scratch` against `runId`. */
async function _assertScratchOwnership(
  canonicalScratch: string,
  runId: string,
): Promise<void> {
  const markerBuf = await _readOptionalRegularFile(
    join(canonicalScratch, SCRATCH_MARKER_NAME),
    "scratch ownership marker",
  );
  if (markerBuf === undefined) {
    throw new Error("Refusing to remove unowned scratch directory.");
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(markerBuf.toString("utf8"));
  } catch {
    throw new Error("Scratch ownership marker is invalid JSON.");
  }
  const marker = _parseStrictSafe(
    SCRATCH_MARKER_SCHEMA,
    parsedJson,
    "scratch marker",
  );
  if (marker.runId !== runId) {
    throw new Error("Scratch ownership marker does not match runId.");
  }
}

/**
 * Safely deletes an owned scratch directory after verifying it is not a
 * symlink, destructive target, Git repo, or evidence/inputs overlap, and that
 * its `.magpie-owned-scratch` marker matches `runId`.
 *
 * @param options Scratch path, run ID, and retained evidence/input paths.
 */
export async function cleanupOwnedScratch(
  options: Readonly<CleanupOwnedScratchOptions>,
): Promise<void> {
  const runId = _parseStrictSafe(RUN_ID_SCHEMA, options.runId, "runId");
  const scratch = await assertSafeEvidencePath(
    options.scratchDir,
    "scratch directory",
  );
  if (!scratch.exists) {
    return;
  }
  await _assertNoScratchOverlap(
    scratch.canonical,
    options.out,
    options.inputs,
    "Refusing to clean up path that",
  );
  await _assertScratchOwnership(scratch.canonical, runId);
  await rm(scratch.canonical, { recursive: true, force: false });
}

/** Rejects any existing symlink segment under `rootDir` along `restPosix`. */
async function _assertNoSymlinkInSuffix(
  rootDir: string,
  restPosix: string,
): Promise<void> {
  const segments = restPosix.split("/");
  await segments.reduce(async (previous, segment, index) => {
    await previous;
    const prefix = join(rootDir, ...segments.slice(0, index + 1));
    const stats = await lstat(prefix).catch((error: unknown) => {
      return _errorCode(error) === "ENOENT" ? undefined : Promise.reject(error);
    });
    if (stats !== undefined && stats.isSymbolicLink()) {
      throw new Error(`Expanded logical path traverses symlink at ${segment}.`);
    }
  }, Promise.resolve());
}

/**
 * Expands a logical replay path (`$INPUTS`, `$SCRATCH`, or `$CAMPAIGN`) against
 * validated runtime-only host roots without persisting any host mapping.
 *
 * @param options Logical token path and operator-supplied host roots.
 * @returns Resolved canonical host path strictly inside the selected root.
 */
export async function expandLogicalPath(
  options: Readonly<ExpandLogicalPathOptions>,
): Promise<string> {
  const logical = _parseStrictSafe(
    LOGICAL_PATH_SCHEMA,
    options.logicalPath,
    "logicalPath",
  );
  const slashIndex = logical.indexOf("/");
  const token = slashIndex === -1 ? logical : logical.slice(0, slashIndex);
  const rest = slashIndex === -1 ? "" : logical.slice(slashIndex + 1);
  const rawRoot =
    token === "$INPUTS"
      ? options.roots.inputs
      : token === "$SCRATCH"
        ? options.roots.scratch
        : options.roots.campaign;
  const trimmed = _assertCleanAbsolute(rawRoot, `root for ${token}`);
  const { root, prefixes } = _buildPrefixes(trimmed);
  const walked = await _walkPrefixes(prefixes, 1, root, `root for ${token}`);
  if (rest === "") {
    return walked.canonical;
  }
  const candidate = join(walked.canonical, ...rest.split("/"));
  const rel = relative(walked.canonical, candidate);
  if (
    rel === "" ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    throw new Error("Expanded logical path escapes target root.");
  }
  await _assertNoSymlinkInSuffix(walked.canonical, rest);
  return candidate;
}
