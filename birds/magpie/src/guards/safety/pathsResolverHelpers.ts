import type { OpenDirOptions } from "node:fs";
import {
  access,
  constants,
  lstat,
  opendir,
  readlink,
  realpath,
  stat,
} from "node:fs/promises";
import { dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  decodeStrictUtf8Bytes,
  detectCaseInsensitive,
  getErrnoCode,
  inspectGitAdminRoot,
  normalizeDarwinAliasPrefix,
} from "./pathsGitHelpers.ts";
import type {
  FileIdentity,
  PathInputMode,
  ResolvePathResult,
  Workspace,
} from "./safety.types.ts";

const _UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const _NARROW_NO_BREAK_SPACE = "\u202F";
const _MAX_SYMLINK_HOPS = 40;
const _MAX_DESCENDANT_SCAN = 10_000;

const _PROTECTED_EXACT_NAMES = new Set([
  ".git",
  ".ssh",
  ".gnupg",
  ".aws",
  ".env",
]);

/** Checks whether a single path component is a protected name or `.env.*`. */
export function isProtectedComponent(
  component: string,
  isCaseInsensitive: boolean,
): boolean {
  if (component === "" || component === "." || component === "..") {
    return false;
  }
  const normalized = isCaseInsensitive ? component.toLowerCase() : component;
  return (
    _PROTECTED_EXACT_NAMES.has(normalized) || normalized.startsWith(".env.")
  );
}

/** Normalizes a path string for boundary comparisons given case sensitivity. */
function _comparisonKey(
  targetPath: string,
  isCaseInsensitive: boolean,
): string {
  const { root } = parse(targetPath);
  const trimmed =
    targetPath === root || !targetPath.endsWith(sep)
      ? targetPath
      : targetPath.slice(0, -sep.length);
  return isCaseInsensitive ? trimmed.toLowerCase() : trimmed;
}

/** Checks component-boundary equality between two absolute paths. */
export function arePathsEqual(
  options: Readonly<{
    left: string;
    right: string;
    isCaseInsensitive: boolean;
  }>,
): boolean {
  return (
    _comparisonKey(options.left, options.isCaseInsensitive) ===
    _comparisonKey(options.right, options.isCaseInsensitive)
  );
}

/** Checks whether `child` equals `parent` or resides strictly inside it. */
export function isPathWithin(
  options: Readonly<{
    parent: string;
    child: string;
    isCaseInsensitive: boolean;
  }>,
): boolean {
  const parentKey = _comparisonKey(options.parent, options.isCaseInsensitive);
  const childKey = _comparisonKey(options.child, options.isCaseInsensitive);
  if (childKey === parentKey) {
    return true;
  }
  const prefix = parentKey.endsWith(sep) ? parentKey : `${parentKey}${sep}`;
  return childKey.startsWith(prefix);
}

/** Checks whether `left` and `right` represent the exact same POSIX inode. */
export function areIdentitiesEqual(
  left: Readonly<FileIdentity> | undefined,
  right: Readonly<FileIdentity> | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return false;
  }
  return left.dev === right.dev && left.ino === right.ino;
}

/** Splits a path into non-empty path segments, preserving `..`. */
function _splitPathSegments(pathText: string): string[] {
  return pathText.split(/[/\\]+/).filter((segment) => {
    return segment.length > 0;
  });
}

/** Finds the first protected component in a path string if any exists. */
export function findProtectedSegment(
  pathText: string,
  isCaseInsensitive: boolean,
): string | undefined {
  return _splitPathSegments(pathText).find((segment) => {
    return isProtectedComponent(segment, isCaseInsensitive);
  });
}

/** Normalizes pi file tool paths mirroring pinned `dist/utils/paths.js`. */
export function normalizePiFilePath(
  options: Readonly<{ rawPath: string; homeDir: string }>,
): { ok: true; value: string } | { ok: false; reason: string } {
  const { rawPath, homeDir } = options;
  if (rawPath === "" || rawPath.includes("\0")) {
    return { ok: false, reason: "File path is empty or contains a NUL byte." };
  }
  let normalized = rawPath.replace(_UNICODE_SPACES, " ");
  if (normalized.startsWith("@")) {
    normalized = normalized.slice(1);
  }
  if (normalized === "") {
    return { ok: false, reason: "File path is empty after @ prefix." };
  }
  if (normalized === "~") {
    normalized = homeDir;
  } else if (normalized.startsWith("~/")) {
    normalized = join(homeDir, normalized.slice(2));
  } else if (/^file:\/\//.test(normalized)) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      return { ok: false, reason: "Refused invalid file URL path." };
    }
  }
  if (normalized === "" || normalized.includes("\0")) {
    return { ok: false, reason: "Normalized path is empty or contains NUL." };
  }
  return { ok: true, value: normalized };
}

/** Normalizes literal shell path inputs without pi `@` or URL rewriting. */
export function normalizeShellLiteralPath(
  options: Readonly<{
    rawPath: string;
    homeDir: string;
    expandLeadingTilde: boolean;
  }>,
): { ok: true; value: string } | { ok: false; reason: string } {
  const { rawPath, homeDir, expandLeadingTilde } = options;
  if (rawPath === "" || rawPath.includes("\0")) {
    return { ok: false, reason: "Shell path is empty or contains a NUL byte." };
  }
  if (!expandLeadingTilde) {
    return { ok: true, value: rawPath };
  }
  if (rawPath === "~") {
    return { ok: true, value: homeDir };
  }
  if (rawPath.startsWith("~/")) {
    return { ok: true, value: join(homeDir, rawPath.slice(2)) };
  }
  return { ok: true, value: rawPath };
}

/** Resolves pi read fallback variants (macOS screenshot space, NFD, quotes). */
export async function resolvePiReadCandidate(
  resolvedPath: string,
): Promise<string> {
  const exists = async (candidate: string): Promise<boolean> => {
    try {
      await access(candidate, constants.F_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (await exists(resolvedPath)) {
    return resolvedPath;
  }
  const nfd = resolvedPath.normalize("NFD");
  const candidates = [
    resolvedPath.replace(/ (AM|PM)\./gi, `${_NARROW_NO_BREAK_SPACE}$1.`),
    nfd,
    resolvedPath.replace(/'/g, "\u2019"),
    nfd.replace(/'/g, "\u2019"),
  ];
  return candidates.reduce<Promise<string>>(async (previous, candidate) => {
    const found = await previous;
    if (found !== resolvedPath || candidate === resolvedPath) {
      return found;
    }
    return (await exists(candidate)) ? candidate : found;
  }, Promise.resolve(resolvedPath));
}

type WalkState = {
  currentCanonical: string;
  currentIdentity: FileIdentity;
  currentCaseInsensitive: boolean;
  protectedReason: string | undefined;
  sawSymlink: boolean;
  symlinkHops: number;
  missingTail: string[];
};

type WalkContext = {
  lexicalPath: string;
  isLexicallyWithinWorkspace: boolean;
  workspace: Readonly<Workspace>;
};

type StepOutcome =
  | { done: false; state: WalkState }
  | { done: true; result: ResolvePathResult };

/** Walks intermediate symlink hops via `readlink` to catch protected hops. */
async function _inspectSymlinkChainHops(
  linkPath: string,
  caseInsensitive: boolean,
): Promise<string | undefined> {
  let current = linkPath;
  let hops = 0;
  while (hops < _MAX_SYMLINK_HOPS) {
    let target: string;
    try {
      target = await readlink(current);
    } catch {
      return undefined;
    }
    const nextPath = isAbsolute(target)
      ? resolve(target)
      : resolve(dirname(current), target);
    const protectedSegment =
      findProtectedSegment(target, caseInsensitive) ??
      findProtectedSegment(nextPath, caseInsensitive);
    if (protectedSegment !== undefined) {
      return `Target traverses protected symlink hop ${protectedSegment}.`;
    }
    try {
      const stats = await lstat(nextPath);
      if (!stats.isSymbolicLink()) {
        return undefined;
      }
    } catch {
      return undefined;
    }
    current = nextPath;
    hops += 1;
  }
  return undefined;
}

type SafeSymlinkResult =
  | {
      ok: true;
      resolved: string;
      isFile: boolean;
      isDirectory: boolean;
      identity: FileIdentity;
      hopProtectedReason: string | undefined;
    }
  | { ok: false; reason: string };

/** Checks that a symlink target exists and is free of loops or read errors. */
async function _assertSymlinkReachable(
  linkPath: string,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    await stat(linkPath);
    return { ok: true };
  } catch (error: unknown) {
    const code = getErrnoCode(error);
    if (code === "ENOENT") {
      return { ok: false, reason: "Refused dangling symlink target." };
    }
    if (code === "ELOOP") {
      return {
        ok: false,
        reason: "Refused symlink loop during path resolution.",
      };
    }
    return { ok: false, reason: "Refused unreadable symlink target." };
  }
}

/** Validates a symlink entry and returns its canonical resolved path. */
async function _followSafeSymlink(
  linkPath: string,
  state: Readonly<WalkState>,
): Promise<SafeSymlinkResult> {
  if (state.symlinkHops >= _MAX_SYMLINK_HOPS) {
    return {
      ok: false,
      reason: "Refused symlink loop during path resolution.",
    };
  }
  const hopProtectedReason = await _inspectSymlinkChainHops(
    linkPath,
    state.currentCaseInsensitive,
  );
  const reachable = await _assertSymlinkReachable(linkPath);
  if (!reachable.ok) {
    return reachable;
  }
  const resolved = await realpath(linkPath);
  const resolvedStats = await lstat(resolved, { bigint: true });
  if (resolvedStats.isFile() && resolvedStats.nlink > 1n) {
    return { ok: false, reason: "Refused ambiguous hard-linked file target." };
  }
  if (!resolvedStats.isFile() && !resolvedStats.isDirectory()) {
    return { ok: false, reason: "Refused special filesystem entry." };
  }
  return {
    ok: true,
    resolved,
    isFile: resolvedStats.isFile(),
    isDirectory: resolvedStats.isDirectory(),
    identity: { dev: resolvedStats.dev, ino: resolvedStats.ino },
    hopProtectedReason,
  };
}

type BuildExistingResultOptions = {
  canonicalPath: string;
  isDirectory: boolean;
  isFile: boolean;
  isSymlink: boolean;
  isCaseInsensitive: boolean;
  identity: FileIdentity;
  protectedReason: string | undefined;
  ctx: Readonly<WalkContext>;
};

/** Builds a resolved result for an existing canonical filesystem target. */
function _buildExistingResult(
  options: Readonly<BuildExistingResultOptions>,
): ResolvePathResult {
  return {
    ok: true,
    protectedReason: options.protectedReason,
    target: {
      lexicalPath: options.ctx.lexicalPath,
      canonicalPath: options.canonicalPath,
      exists: true,
      isDirectory: options.isDirectory,
      isFile: options.isFile,
      isSymlink: options.isSymlink,
      isCaseInsensitive: options.isCaseInsensitive,
      identity: options.identity,
      ancestorPath: options.isDirectory
        ? options.canonicalPath
        : dirname(options.canonicalPath),
      ancestorIdentity: options.identity,
      isWithinWorkspace: isPathWithin({
        parent: options.ctx.workspace.cwd,
        child: options.canonicalPath,
        isCaseInsensitive: options.isCaseInsensitive,
      }),
      isLexicallyWithinWorkspace: options.ctx.isLexicallyWithinWorkspace,
    },
  };
}

/** Inspects remaining non-existent tail components after the nearest parent. */
function _finalizeMissingTail(
  options: Readonly<{
    state: Readonly<WalkState>;
    remaining: readonly string[];
    ctx: Readonly<WalkContext>;
  }>,
): ResolvePathResult {
  const { state, remaining, ctx } = options;
  const protectedTail = remaining.find((segment) => {
    return isProtectedComponent(segment, state.currentCaseInsensitive);
  });
  const canonicalPath = resolve(state.currentCanonical, ...remaining);
  const canonicalProtected = findProtectedSegment(
    canonicalPath,
    state.currentCaseInsensitive,
  );
  const protectedName = protectedTail ?? canonicalProtected;
  const protectedReason =
    state.protectedReason ??
    (protectedName !== undefined
      ? `Target touches protected component ${protectedName}.`
      : undefined);
  return {
    ok: true,
    protectedReason,
    target: {
      lexicalPath: ctx.lexicalPath,
      canonicalPath,
      exists: false,
      isDirectory: false,
      isFile: false,
      isSymlink: state.sawSymlink,
      isCaseInsensitive: state.currentCaseInsensitive,
      identity: undefined,
      ancestorPath: state.currentCanonical,
      ancestorIdentity: state.currentIdentity,
      isWithinWorkspace: isPathWithin({
        parent: ctx.workspace.cwd,
        child: canonicalPath,
        isCaseInsensitive: state.currentCaseInsensitive,
      }),
      isLexicallyWithinWorkspace: ctx.isLexicallyWithinWorkspace,
    },
  };
}

/** Detects case sensitivity only when crossing to a different mount device. */
async function _resolveEntryCaseInsensitive(
  probeDir: string,
  entryDev: bigint,
  state: Readonly<WalkState>,
): Promise<boolean> {
  return entryDev === state.currentIdentity.dev
    ? state.currentCaseInsensitive
    : detectCaseInsensitive(probeDir);
}

type ResolvedSymlinkTarget = Extract<SafeSymlinkResult, { ok: true }>;

type CompleteSymlinkStepOptions = {
  followed: Readonly<ResolvedSymlinkTarget>;
  caseInsensitive: boolean;
  protectedReason: string | undefined;
  remainingAfter: readonly string[];
  state: Readonly<WalkState>;
  ctx: Readonly<WalkContext>;
};

/** Finalizes a followed symlink as a terminal result or next walk dir. */
function _completeFollowedSymlinkStep(
  options: Readonly<CompleteSymlinkStepOptions>,
): StepOutcome {
  const {
    followed,
    caseInsensitive,
    protectedReason,
    remainingAfter,
    state,
    ctx,
  } = options;
  if (remainingAfter.length === 0) {
    return {
      done: true,
      result: _buildExistingResult({
        canonicalPath: followed.resolved,
        isDirectory: followed.isDirectory,
        isFile: followed.isFile,
        isSymlink: true,
        isCaseInsensitive: caseInsensitive,
        identity: followed.identity,
        protectedReason,
        ctx,
      }),
    };
  }
  if (!followed.isDirectory) {
    return {
      done: true,
      result: { ok: false, reason: "Path traverses a non-directory symlink." },
    };
  }
  return {
    done: false,
    state: {
      currentCanonical: followed.resolved,
      currentIdentity: followed.identity,
      currentCaseInsensitive: caseInsensitive,
      protectedReason,
      sawSymlink: true,
      symlinkHops: state.symlinkHops + 1,
      missingTail: [],
    },
  };
}

type HandleSymlinkStepOptions = {
  nextPath: string;
  remainingAfter: readonly string[];
  state: Readonly<WalkState>;
  ctx: Readonly<WalkContext>;
};

/** Processes a symlink encountered during component walking. */
async function _handleSymlinkStep(
  options: Readonly<HandleSymlinkStepOptions>,
): Promise<StepOutcome> {
  const { nextPath, remainingAfter, state, ctx } = options;
  const followed = await _followSafeSymlink(nextPath, state);
  if (!followed.ok) {
    return { done: true, result: followed };
  }
  const probeDir = followed.isDirectory
    ? followed.resolved
    : dirname(followed.resolved);
  const caseInsensitive = await _resolveEntryCaseInsensitive(
    probeDir,
    followed.identity.dev,
    state,
  );
  const resolvedProtected = findProtectedSegment(
    followed.resolved,
    caseInsensitive,
  );
  const protectedReason =
    state.protectedReason ??
    followed.hopProtectedReason ??
    (resolvedProtected !== undefined
      ? `Target resolves through protected component ${resolvedProtected}.`
      : undefined);
  return _completeFollowedSymlinkStep({
    followed,
    caseInsensitive,
    protectedReason,
    remainingAfter,
    state,
    ctx,
  });
}

type HandleRegularFileEntryOptions = {
  nextPath: string;
  identity: Readonly<FileIdentity>;
  nlink: bigint;
  remainingAfter: readonly string[];
  state: Readonly<WalkState>;
  ctx: Readonly<WalkContext>;
};

/** Processes an existing regular file entry during component walking. */
async function _handleRegularFileEntry(
  options: Readonly<HandleRegularFileEntryOptions>,
): Promise<StepOutcome> {
  const { nextPath, identity, nlink, remainingAfter, state, ctx } = options;
  if (nlink > 1n) {
    return {
      done: true,
      result: {
        ok: false,
        reason: "Refused ambiguous hard-linked file target.",
      },
    };
  }
  if (remainingAfter.length > 0) {
    return {
      done: true,
      result: { ok: false, reason: "Path traverses a regular file." },
    };
  }
  const canonicalPath = await realpath(nextPath);
  const canonicalProtected = findProtectedSegment(
    canonicalPath,
    state.currentCaseInsensitive,
  );
  return {
    done: true,
    result: _buildExistingResult({
      canonicalPath,
      isDirectory: false,
      isFile: true,
      isSymlink: state.sawSymlink,
      isCaseInsensitive: state.currentCaseInsensitive,
      identity,
      protectedReason:
        state.protectedReason ??
        (canonicalProtected !== undefined
          ? `Target touches protected component ${canonicalProtected}.`
          : undefined),
      ctx,
    }),
  };
}

type HandleDirectoryEntryOptions = {
  nextPath: string;
  identity: Readonly<FileIdentity>;
  remainingAfter: readonly string[];
  state: Readonly<WalkState>;
  ctx: Readonly<WalkContext>;
};

/** Processes an existing directory entry during component walking. */
async function _handleDirectoryEntry(
  options: Readonly<HandleDirectoryEntryOptions>,
): Promise<StepOutcome> {
  const { nextPath, identity, remainingAfter, state, ctx } = options;
  const canonicalDir = await realpath(nextPath);
  const caseInsensitive = await _resolveEntryCaseInsensitive(
    canonicalDir,
    identity.dev,
    state,
  );
  const canonicalProtected = findProtectedSegment(
    canonicalDir,
    caseInsensitive,
  );
  const protectedReason =
    state.protectedReason ??
    (canonicalProtected !== undefined
      ? `Target touches protected component ${canonicalProtected}.`
      : undefined);
  if (remainingAfter.length === 0) {
    return {
      done: true,
      result: _buildExistingResult({
        canonicalPath: canonicalDir,
        isDirectory: true,
        isFile: false,
        isSymlink: state.sawSymlink,
        isCaseInsensitive: caseInsensitive,
        identity,
        protectedReason,
        ctx,
      }),
    };
  }
  return {
    done: false,
    state: {
      ...state,
      currentCanonical: canonicalDir,
      currentIdentity: { ...identity },
      currentCaseInsensitive: caseInsensitive,
      protectedReason,
    },
  };
}

type InspectWalkEntryOptions = {
  nextPath: string;
  segment: string;
  remainingAfter: readonly string[];
  state: Readonly<WalkState>;
  ctx: Readonly<WalkContext>;
};

/** Dispatches an already-statted walk entry by filesystem entry kind. */
async function _dispatchWalkEntryStats(
  stats: Awaited<ReturnType<typeof lstat>>,
  options: Readonly<InspectWalkEntryOptions>,
): Promise<StepOutcome> {
  const { nextPath, remainingAfter, state, ctx } = options;
  if (stats.isSymbolicLink()) {
    return _handleSymlinkStep({ nextPath, remainingAfter, state, ctx });
  }
  const identity = { dev: BigInt(stats.dev), ino: BigInt(stats.ino) };
  if (stats.isFile()) {
    return _handleRegularFileEntry({
      nextPath,
      identity,
      nlink: BigInt(stats.nlink),
      remainingAfter,
      state,
      ctx,
    });
  }
  if (stats.isDirectory()) {
    return _handleDirectoryEntry({
      nextPath,
      identity,
      remainingAfter,
      state,
      ctx,
    });
  }
  return {
    done: true,
    result: { ok: false, reason: "Refused special filesystem entry." },
  };
}

/** Handles `lstat` classification for a single concrete path entry. */
async function _inspectWalkEntry(
  options: Readonly<InspectWalkEntryOptions>,
): Promise<StepOutcome> {
  try {
    const stats = await lstat(options.nextPath, { bigint: true });
    return _dispatchWalkEntryStats(stats, options);
  } catch (error: unknown) {
    if (getErrnoCode(error) === "ENOENT") {
      return {
        done: false,
        state: { ...options.state, missingTail: [options.segment] },
      };
    }
    return {
      done: true,
      result: {
        ok: false,
        reason: "Refused unreadable or invalid path entry.",
      },
    };
  }
}

/** Advances one segment while walking inside a non-existent path tail. */
function _stepMissingSegment(
  state: Readonly<WalkState>,
  segment: string,
): StepOutcome {
  if (segment === ".") {
    return {
      done: false,
      state: { ...state, missingTail: [...state.missingTail] },
    };
  }
  if (segment === "..") {
    return {
      done: false,
      state: { ...state, missingTail: state.missingTail.slice(0, -1) },
    };
  }
  const segmentProtected = isProtectedComponent(
    segment,
    state.currentCaseInsensitive,
  )
    ? `Target touches protected component ${segment}.`
    : undefined;
  return {
    done: false,
    state: {
      ...state,
      protectedReason: state.protectedReason ?? segmentProtected,
      missingTail: [...state.missingTail, segment],
    },
  };
}

/** Moves the walk state up one existing directory on `..`. */
async function _stepParentDirectory(
  state: Readonly<WalkState>,
): Promise<StepOutcome> {
  const parent = dirname(state.currentCanonical);
  const parentStats = await lstat(parent, { bigint: true });
  const parentCaseInsensitive = await _resolveEntryCaseInsensitive(
    parent,
    parentStats.dev,
    state,
  );
  return {
    done: false,
    state: {
      ...state,
      currentCanonical: parent,
      currentIdentity: { dev: parentStats.dev, ino: parentStats.ino },
      currentCaseInsensitive: parentCaseInsensitive,
    },
  };
}

type StepWalkSegmentOptions = {
  state: Readonly<WalkState>;
  segment: string;
  remainingAfter: readonly string[];
  ctx: Readonly<WalkContext>;
};

/** Advances the filesystem walker by one path segment. */
async function _stepWalkSegment(
  options: Readonly<StepWalkSegmentOptions>,
): Promise<StepOutcome> {
  const { state, segment, remainingAfter, ctx } = options;
  if (state.missingTail.length > 0) {
    return _stepMissingSegment(state, segment);
  }
  if (segment === ".") {
    return { done: false, state: { ...state } };
  }
  if (segment === "..") {
    return _stepParentDirectory(state);
  }
  const segmentProtected = isProtectedComponent(
    segment,
    state.currentCaseInsensitive,
  )
    ? `Target touches protected component ${segment}.`
    : undefined;
  return _inspectWalkEntry({
    nextPath: join(state.currentCanonical, segment),
    segment,
    remainingAfter,
    state: {
      ...state,
      protectedReason: state.protectedReason ?? segmentProtected,
    },
    ctx,
  });
}

/** Determines whether a lexical path lies within canonical or lexical cwd. */
async function _isLexicalPathInWorkspace(
  lexicalPath: string,
  workspace: Readonly<Workspace>,
): Promise<boolean> {
  const normalizedDarwin = await normalizeDarwinAliasPrefix(lexicalPath);
  const caseInsensitive = workspace.isCaseInsensitive;
  return (
    isPathWithin({
      parent: workspace.cwd,
      child: normalizedDarwin,
      isCaseInsensitive: caseInsensitive,
    }) ||
    isPathWithin({
      parent: workspace.lexicalCwd,
      child: lexicalPath,
      isCaseInsensitive: caseInsensitive,
    })
  );
}

/** Runs `_stepWalkSegment` sequentially across path components. */
async function _walkSegmentsSequentially(
  options: Readonly<{
    state: WalkState;
    segments: readonly string[];
    ctx: Readonly<WalkContext>;
  }>,
): Promise<ResolvePathResult> {
  let current = options.state;
  let index = 0;
  while (index < options.segments.length) {
    const segment = options.segments[index];
    if (segment === undefined) {
      break;
    }
    const outcome = await _stepWalkSegment({
      state: current,
      segment,
      remainingAfter: options.segments.slice(index + 1),
      ctx: options.ctx,
    });
    if (outcome.done) {
      return outcome.result;
    }
    current = outcome.state;
    index += 1;
  }
  if (current.missingTail.length > 0) {
    return _finalizeMissingTail({
      state: current,
      remaining: current.missingTail,
      ctx: options.ctx,
    });
  }
  return _buildExistingResult({
    canonicalPath: current.currentCanonical,
    isDirectory: true,
    isFile: false,
    isSymlink: current.sawSymlink,
    isCaseInsensitive: current.currentCaseInsensitive,
    identity: current.currentIdentity,
    protectedReason: current.protectedReason,
    ctx: options.ctx,
  });
}

type WalkStartResult =
  | {
      ok: true;
      startDir: string;
      startIdentity: FileIdentity;
      isDirectory: boolean;
      isFile: boolean;
      segments: string[];
    }
  | { ok: false; reason: string };

/** Resolves start dir and segments for relative `shell-literal` inputs. */
async function _resolveRelativeShellStart(
  baseDir: string,
  normalizedInput: string,
): Promise<WalkStartResult> {
  try {
    const baseStats = await lstat(baseDir, { bigint: true });
    if (!baseStats.isDirectory()) {
      return {
        ok: false,
        reason: "Working directory target is not a directory.",
      };
    }
    return {
      ok: true,
      startDir: baseDir,
      startIdentity: { dev: baseStats.dev, ino: baseStats.ino },
      isDirectory: true,
      isFile: false,
      segments: _splitPathSegments(normalizedInput),
    };
  } catch (error: unknown) {
    if (getErrnoCode(error) !== "ENOENT") {
      return {
        ok: false,
        reason: "Refused unreadable or invalid base directory.",
      };
    }
    const baseRoot = parse(baseDir).root;
    const rootStats = await lstat(baseRoot, { bigint: true });
    return {
      ok: true,
      startDir: baseRoot,
      startIdentity: { dev: rootStats.dev, ino: rootStats.ino },
      isDirectory: rootStats.isDirectory(),
      isFile: rootStats.isFile(),
      segments: [
        ..._splitPathSegments(baseDir.slice(baseRoot.length)),
        ..._splitPathSegments(normalizedInput),
      ],
    };
  }
}

type ResolveWalkStartOptions = {
  normalizedInput: string;
  baseDir: string;
  lexicalPath: string;
  mode: PathInputMode;
};

/** Selects an existing start directory and component list for walking. */
async function _resolveWalkStart(
  options: Readonly<ResolveWalkStartOptions>,
): Promise<WalkStartResult> {
  const { normalizedInput, baseDir, lexicalPath, mode } = options;
  const useCollapsedWalk = mode !== "shell-literal";
  if (!useCollapsedWalk && !isAbsolute(normalizedInput)) {
    return _resolveRelativeShellStart(baseDir, normalizedInput);
  }
  const startDir = useCollapsedWalk
    ? parse(lexicalPath).root
    : parse(normalizedInput).root;
  const stats = await lstat(startDir, { bigint: true });
  const segments = useCollapsedWalk
    ? _splitPathSegments(lexicalPath.slice(startDir.length))
    : _splitPathSegments(normalizedInput.slice(startDir.length));
  return {
    ok: true,
    startDir,
    startIdentity: { dev: stats.dev, ino: stats.ino },
    isDirectory: stats.isDirectory(),
    isFile: stats.isFile(),
    segments,
  };
}

/** Builds the initial `WalkContext` and lexical protected reason. */
async function _buildWalkContext(
  options: Readonly<{
    workspace: Readonly<Workspace>;
    normalizedInput: string;
    baseDir: string;
  }>,
): Promise<{ ctx: WalkContext; protectedReason: string | undefined }> {
  const { workspace, normalizedInput, baseDir } = options;
  const lexicalPath = isAbsolute(normalizedInput)
    ? resolve(normalizedInput)
    : resolve(baseDir, normalizedInput);
  const initialProtected =
    findProtectedSegment(normalizedInput, workspace.isCaseInsensitive) ??
    findProtectedSegment(lexicalPath, workspace.isCaseInsensitive);
  return {
    protectedReason:
      initialProtected !== undefined
        ? `Target touches protected component ${initialProtected}.`
        : undefined,
    ctx: {
      lexicalPath,
      isLexicallyWithinWorkspace: await _isLexicalPathInWorkspace(
        lexicalPath,
        workspace,
      ),
      workspace,
    },
  };
}

/** Builds the initial `WalkState` from a resolved walk start directory. */
function _createWalkStartState(
  start: Readonly<{ startDir: string; startIdentity: FileIdentity }>,
  isCaseInsensitive: boolean,
  protectedReason: string | undefined,
): WalkState {
  return {
    currentCanonical: start.startDir,
    currentIdentity: start.startIdentity,
    currentCaseInsensitive: isCaseInsensitive,
    protectedReason,
    sawSymlink: false,
    symlinkHops: 0,
    missingTail: [],
  };
}

/** Options for walking a normalized path component by component. */
export type WalkPathComponentsOptions = {
  workspace: Readonly<Workspace>;
  normalizedInput: string;
  baseDir: string;
  mode: PathInputMode;
};

/** Walks `normalizedInput` component by component on the live filesystem. */
export async function walkPathComponents(
  options: Readonly<WalkPathComponentsOptions>,
): Promise<ResolvePathResult> {
  const { workspace, normalizedInput, baseDir, mode } = options;
  const { ctx, protectedReason } = await _buildWalkContext(options);
  const start = await _resolveWalkStart({
    normalizedInput,
    baseDir,
    lexicalPath: ctx.lexicalPath,
    mode,
  });
  if (!start.ok) {
    return start;
  }
  const isCaseInsensitive =
    start.startDir === workspace.cwd
      ? workspace.isCaseInsensitive
      : await detectCaseInsensitive(start.startDir);
  if (start.segments.length === 0) {
    return _buildExistingResult({
      canonicalPath: start.startDir,
      isDirectory: start.isDirectory,
      isFile: start.isFile,
      isSymlink: false,
      isCaseInsensitive,
      identity: start.startIdentity,
      protectedReason,
      ctx,
    });
  }
  const state = _createWalkStartState(
    start,
    isCaseInsensitive,
    protectedReason,
  );
  return _walkSegmentsSequentially({ state, segments: start.segments, ctx });
}

/** Options accepted by raw-byte `opendir` calls during descendant scans. */
export type DescendantOpenDirOptions = {
  encoding?: BufferEncoding | "buffer";
  bufferSize?: number;
  recursive?: boolean;
};

/** Minimal directory entry returned by raw-byte `opendir` handles. */
export type DescendantDirectoryEntry = {
  name: Buffer | string;
  isDirectory: () => boolean;
  isSymbolicLink: () => boolean;
};

/** Directory handle returning raw-byte `Dirent` entries for scans. */
export type DescendantDirectoryHandle = {
  read: () => Promise<DescendantDirectoryEntry | null>;
  close: () => Promise<void>;
};

/** Injectable directory-open primitive for descendant scan tests. */
export type DescendantScanIo = {
  opendir: (
    directoryPath: string,
    options?: Readonly<DescendantOpenDirOptions>,
  ) => Promise<DescendantDirectoryHandle>;
};

/** Result of bounded read-only descendant scan for protected entries. */
export type ProtectedDescendantResult =
  | { status: "complete" }
  | { status: "protected"; protectedName: string }
  | { status: "indeterminate"; reason: string };

type ScanDirectoryEntriesOptions = {
  currentDir: string;
  isCaseInsensitive: boolean;
  queue: string[];
  remainingBudget: number;
  opendirFunction: DescendantScanIo["opendir"];
};

type ScanDirectoryEntriesResult =
  | { status: "complete"; scanned: number }
  | { status: "protected"; scanned: number; protectedName: string }
  | { status: "indeterminate"; scanned: number; reason: string };

/** Calls Node's `opendir` while permitting documented `"buffer"` encoding. */
function _openDescendantDirectory(
  directoryPath: string,
  options?: Readonly<DescendantOpenDirOptions>,
): Promise<DescendantDirectoryHandle> {
  return opendir(
    directoryPath,
    options as OpenDirOptions | undefined,
  ) as Promise<DescendantDirectoryHandle>;
}

/** Decodes a raw buffer-mode directory entry name strictly as UTF-8. */
function _decodeDescendantEntryName(
  rawName: Buffer | string,
): { ok: true; value: string } | { ok: false; reason: string } {
  if (!(rawName instanceof Uint8Array)) {
    return {
      ok: false,
      reason: "Directory entry name must be decoded from raw UTF-8 bytes.",
    };
  }
  try {
    const decodedName = decodeStrictUtf8Bytes(rawName);
    if (
      decodedName === "" ||
      decodedName === "." ||
      decodedName === ".." ||
      decodedName.includes("\0") ||
      decodedName.includes("/")
    ) {
      return {
        ok: false,
        reason: "Directory entry name is not representable safely.",
      };
    }
    return { ok: true, value: decodedName };
  } catch {
    return {
      ok: false,
      reason: "Directory contains an entry name with invalid UTF-8 encoding.",
    };
  }
}

/** Inspects a subdirectory for nested Git admin roots before queuing. */
async function _enqueueSubdirectoryIfSafe(
  childPath: string,
  entryName: string,
  scanned: number,
  queue: string[],
): Promise<ScanDirectoryEntriesResult | undefined> {
  const gitAdmin = await inspectGitAdminRoot(childPath);
  if (gitAdmin.status === "inside") {
    return { status: "protected", scanned, protectedName: entryName };
  }
  if (gitAdmin.status === "indeterminate") {
    return { status: "indeterminate", scanned, reason: gitAdmin.reason };
  }
  queue.push(childPath);
  return undefined;
}

/** Reads up to `remainingBudget` entries from an already open directory. */
async function _readOpenDirectoryWithinBudget(
  dir: DescendantDirectoryHandle,
  options: Readonly<ScanDirectoryEntriesOptions>,
): Promise<ScanDirectoryEntriesResult> {
  let scanned = 0;
  while (scanned < options.remainingBudget) {
    const entry = await dir.read();
    if (entry === null) {
      return { status: "complete", scanned };
    }
    scanned += 1;
    const decoded = _decodeDescendantEntryName(entry.name);
    if (!decoded.ok) {
      return { status: "indeterminate", scanned, reason: decoded.reason };
    }
    if (isProtectedComponent(decoded.value, options.isCaseInsensitive)) {
      return { status: "protected", scanned, protectedName: decoded.value };
    }
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      const subdirResult = await _enqueueSubdirectoryIfSafe(
        join(options.currentDir, decoded.value),
        decoded.value,
        scanned,
        options.queue,
      );
      if (subdirResult !== undefined) {
        return subdirResult;
      }
    }
  }
  const extraEntry = await dir.read();
  return extraEntry === null
    ? { status: "complete", scanned }
    : {
        status: "indeterminate",
        scanned,
        reason: "Directory traversal exceeded descendant inspection limit.",
      };
}

/** Reads direct entries of `currentDir` in raw buffer mode without symlinks. */
async function _scanDirectoryEntries(
  options: Readonly<ScanDirectoryEntriesOptions>,
): Promise<ScanDirectoryEntriesResult> {
  try {
    const dir = await options.opendirFunction(options.currentDir, {
      encoding: "buffer",
    });
    try {
      return await _readOpenDirectoryWithinBudget(dir, options);
    } finally {
      await dir.close();
    }
  } catch {
    return {
      status: "indeterminate",
      scanned: 0,
      reason: "Directory read failed while checking for protected descendants.",
    };
  }
}

/** Performs a bounded BFS over `dirPath` to detect protected descendants. */
export async function findProtectedDescendant(
  dirPath: string,
  isCaseInsensitive: boolean,
  maxEntries = _MAX_DESCENDANT_SCAN,
  io?: Readonly<Partial<DescendantScanIo>>,
): Promise<ProtectedDescendantResult> {
  const opendirFunction = io?.opendir ?? _openDescendantDirectory;
  const queue: string[] = [dirPath];
  let visited = 0;
  while (queue.length > 0) {
    if (visited >= maxEntries) {
      return {
        status: "indeterminate",
        reason: "Directory traversal exceeded descendant inspection limit.",
      };
    }
    const currentDir = queue.shift();
    if (currentDir === undefined) {
      break;
    }
    const outcome = await _scanDirectoryEntries({
      currentDir,
      isCaseInsensitive,
      queue,
      remainingBudget: maxEntries - visited,
      opendirFunction,
    });
    visited += outcome.scanned;
    if (outcome.status === "protected") {
      return { status: "protected", protectedName: outcome.protectedName };
    }
    if (outcome.status === "indeterminate") {
      return { status: "indeterminate", reason: outcome.reason };
    }
  }
  return { status: "complete" };
}
