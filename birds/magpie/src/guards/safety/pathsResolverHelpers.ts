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
  detectCaseInsensitive,
  getErrnoCode,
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
    const protectedSeg =
      findProtectedSegment(target, caseInsensitive) ??
      findProtectedSegment(nextPath, caseInsensitive);
    if (protectedSeg !== undefined) {
      return `Target traverses protected symlink hop ${protectedSeg}.`;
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

/** Validates a symlink entry and returns its canonical resolved path. */
async function _followSafeSymlink(
  linkPath: string,
  state: Readonly<WalkState>,
): Promise<
  | {
      ok: true;
      resolved: string;
      isFile: boolean;
      isDirectory: boolean;
      identity: FileIdentity;
      hopProtectedReason: string | undefined;
    }
  | { ok: false; reason: string }
> {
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
  try {
    await stat(linkPath);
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

/** Builds a resolved result for an existing canonical filesystem target. */
function _buildExistingResult(
  options: Readonly<{
    canonicalPath: string;
    isDirectory: boolean;
    isFile: boolean;
    isSymlink: boolean;
    isCaseInsensitive: boolean;
    identity: FileIdentity;
    protectedReason: string | undefined;
    ctx: Readonly<WalkContext>;
  }>,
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

/** Processes a symlink encountered during component walking. */
async function _handleSymlinkStep(
  options: Readonly<{
    nextPath: string;
    remainingAfter: readonly string[];
    state: Readonly<WalkState>;
    ctx: Readonly<WalkContext>;
  }>,
): Promise<StepOutcome> {
  const { nextPath, remainingAfter, state, ctx } = options;
  const followed = await _followSafeSymlink(nextPath, state);
  if (!followed.ok) {
    return { done: true, result: followed };
  }
  const caseInsensitive =
    followed.identity.dev === state.currentIdentity.dev
      ? state.currentCaseInsensitive
      : await detectCaseInsensitive(
          followed.isDirectory ? followed.resolved : dirname(followed.resolved),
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
    },
  };
}

/** Processes an existing regular file entry during component walking. */
async function _handleRegularFileEntry(
  options: Readonly<{
    nextPath: string;
    identity: Readonly<FileIdentity>;
    nlink: bigint;
    remainingAfter: readonly string[];
    state: Readonly<WalkState>;
    ctx: Readonly<WalkContext>;
  }>,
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

/** Processes an existing directory entry during component walking. */
async function _handleDirectoryEntry(
  options: Readonly<{
    nextPath: string;
    identity: Readonly<FileIdentity>;
    remainingAfter: readonly string[];
    state: Readonly<WalkState>;
    ctx: Readonly<WalkContext>;
  }>,
): Promise<StepOutcome> {
  const { nextPath, identity, remainingAfter, state, ctx } = options;
  const canonicalDir = await realpath(nextPath);
  const caseInsensitive =
    identity.dev === state.currentIdentity.dev
      ? state.currentCaseInsensitive
      : await detectCaseInsensitive(canonicalDir);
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

/** Handles `lstat` classification for a single concrete path entry. */
async function _inspectWalkEntry(
  options: Readonly<{
    nextPath: string;
    segment: string;
    remainingAfter: readonly string[];
    state: Readonly<WalkState>;
    ctx: Readonly<WalkContext>;
  }>,
): Promise<StepOutcome> {
  const { nextPath, segment, remainingAfter, state, ctx } = options;
  let stats;
  try {
    stats = await lstat(nextPath, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCode(error) === "ENOENT") {
      return {
        done: true,
        result: _finalizeMissingTail({
          state,
          remaining: [segment, ...remainingAfter],
          ctx,
        }),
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
  if (stats.isSymbolicLink()) {
    return _handleSymlinkStep({ nextPath, remainingAfter, state, ctx });
  }
  const identity = { dev: stats.dev, ino: stats.ino };
  if (stats.isFile()) {
    return _handleRegularFileEntry({
      nextPath,
      identity,
      nlink: stats.nlink,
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

/** Advances the filesystem walker by one path segment. */
async function _stepWalkSegment(
  options: Readonly<{
    state: Readonly<WalkState>;
    segment: string;
    remainingAfter: readonly string[];
    ctx: Readonly<WalkContext>;
  }>,
): Promise<StepOutcome> {
  const { state, segment, remainingAfter, ctx } = options;
  if (segment === ".") {
    return { done: false, state: { ...state } };
  }
  if (segment === "..") {
    const parent = dirname(state.currentCanonical);
    const parentStats = await lstat(parent, { bigint: true });
    return {
      done: false,
      state: {
        ...state,
        currentCanonical: parent,
        currentIdentity: { dev: parentStats.dev, ino: parentStats.ino },
      },
    };
  }
  const segProtected = isProtectedComponent(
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
      protectedReason: state.protectedReason ?? segProtected,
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

/** Walks `normalizedInput` component-by-component against the live filesystem. */
export async function walkPathComponents(
  options: Readonly<{
    workspace: Readonly<Workspace>;
    normalizedInput: string;
    baseDir: string;
    mode: PathInputMode;
  }>,
): Promise<ResolvePathResult> {
  const { workspace, normalizedInput, baseDir, mode } = options;
  const lexicalPath = isAbsolute(normalizedInput)
    ? resolve(normalizedInput)
    : resolve(baseDir, normalizedInput);
  const initialProtected =
    findProtectedSegment(normalizedInput, workspace.isCaseInsensitive) ??
    findProtectedSegment(lexicalPath, workspace.isCaseInsensitive);
  const protectedReason =
    initialProtected !== undefined
      ? `Target touches protected component ${initialProtected}.`
      : undefined;
  const ctx: WalkContext = {
    lexicalPath,
    isLexicallyWithinWorkspace: await _isLexicalPathInWorkspace(
      lexicalPath,
      workspace,
    ),
    workspace,
  };
  const { root } = parse(lexicalPath);
  const useCollapsedWalk = mode !== "shell-literal";
  const startDir =
    useCollapsedWalk || isAbsolute(normalizedInput) ? root : baseDir;
  const segments = useCollapsedWalk
    ? _splitPathSegments(lexicalPath.slice(root.length))
    : _splitPathSegments(
        isAbsolute(normalizedInput)
          ? normalizedInput.slice(parse(normalizedInput).root.length)
          : normalizedInput,
      );
  const startStats = await lstat(startDir, { bigint: true });
  const startCaseInsensitive =
    startDir === workspace.cwd
      ? workspace.isCaseInsensitive
      : await detectCaseInsensitive(startDir);
  const startState: WalkState = {
    currentCanonical: startDir,
    currentIdentity: { dev: startStats.dev, ino: startStats.ino },
    currentCaseInsensitive: startCaseInsensitive,
    protectedReason,
    sawSymlink: false,
    symlinkHops: 0,
  };
  return segments.length === 0
    ? _buildExistingResult({
        canonicalPath: startDir,
        isDirectory: startStats.isDirectory(),
        isFile: startStats.isFile(),
        isSymlink: false,
        isCaseInsensitive: startCaseInsensitive,
        identity: startState.currentIdentity,
        protectedReason,
        ctx,
      })
    : _walkSegmentsSequentially({ state: startState, segments, ctx });
}

/** Reads direct entries of `currentDir` without following symlinks. */
async function _scanDirectoryEntries(
  options: Readonly<{
    currentDir: string;
    isCaseInsensitive: boolean;
    queue: string[];
    remainingBudget: number;
  }>,
): Promise<{ scanned: number; protectedName: string | undefined }> {
  let scanned = 0;
  try {
    const dir = await opendir(options.currentDir);
    try {
      while (scanned < options.remainingBudget) {
        const entry = await dir.read();
        if (entry === null) {
          return { scanned, protectedName: undefined };
        }
        scanned += 1;
        if (isProtectedComponent(entry.name, options.isCaseInsensitive)) {
          return { scanned, protectedName: entry.name };
        }
        if (entry.isDirectory() && !entry.isSymbolicLink()) {
          options.queue.push(join(options.currentDir, entry.name));
        }
      }
    } finally {
      await dir.close();
    }
  } catch {
    return { scanned, protectedName: undefined };
  }
  return { scanned, protectedName: undefined };
}

/** Performs a bounded BFS over `dirPath` to detect protected descendants. */
export async function findProtectedDescendant(
  dirPath: string,
  isCaseInsensitive: boolean,
): Promise<string | undefined> {
  const queue: string[] = [dirPath];
  let visited = 0;
  while (queue.length > 0 && visited < _MAX_DESCENDANT_SCAN) {
    const currentDir = queue.shift();
    if (currentDir === undefined) {
      break;
    }
    const found = await _scanDirectoryEntries({
      currentDir,
      isCaseInsensitive,
      queue,
      remainingBudget: _MAX_DESCENDANT_SCAN - visited,
    });
    visited += found.scanned;
    if (found.protectedName !== undefined) {
      return found.protectedName;
    }
  }
  return undefined;
}
