import { lstat, readlink, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  detectCaseInsensitive,
  getErrnoCodeFromError,
} from "../pathsGitHelpers/fsProbeHelpers.ts";
import type {
  FileIdentity,
  ResolvePathResult,
  Workspace,
} from "../safety.types.ts";
import {
  findProtectedSegment,
  isPathWithin,
  isProtectedComponent,
} from "./pathLexicalHelpers.ts";

const _MAX_SYMLINK_HOPS = 40;

/** Mutable walker cursor carried between path segments. */
export type WalkState = {
  currentCanonical: string;
  currentIdentity: FileIdentity;
  currentCaseInsensitive: boolean;
  protectedReason: string | undefined;
  sawSymlink: boolean;
  symlinkHops: number;
  missingTail: string[];
};

/** Immutable context shared across all steps of one path walk. */
export type WalkContext = {
  lexicalPath: string;
  isLexicallyWithinWorkspace: boolean;
  workspace: Workspace;
};

/** Result of advancing one segment during component-wise path walking. */
export type StepOutcome =
  | { done: false; state: WalkState }
  | { done: true; result: ResolvePathResult };

/** Options for building a resolved result for an existing filesystem entry. */
export type BuildExistingResultOptions = {
  canonicalPath: string;
  isDirectory: boolean;
  isFile: boolean;
  isSymlink: boolean;
  isCaseInsensitive: boolean;
  identity: FileIdentity;
  protectedReason: string | undefined;
  ctx: WalkContext;
};

/**
 * Builds a resolved result for an existing canonical filesystem target.
 *
 * Called by `symlinkWalkHelpers`, `componentWalkHelpers`, and `pathsWalkHelpers`.
 */
export function buildExistingResult(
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

/**
 * Inspects remaining non-existent tail components after the nearest parent.
 *
 * Called by `componentWalkHelpers` after walking a path with missing suffix.
 */
export function finalizeMissingTail(
  options: Readonly<{
    state: WalkState;
    remaining: readonly string[];
    ctx: WalkContext;
  }>,
): ResolvePathResult {
  const { state, remaining, ctx } = options;
  const protectedTail = remaining.find((segment) => {
    return isProtectedComponent({
      component: segment,
      isCaseInsensitive: state.currentCaseInsensitive,
    });
  });
  const canonicalPath = resolve(state.currentCanonical, ...remaining);
  const canonicalProtected = findProtectedSegment({
    pathText: canonicalPath,
    isCaseInsensitive: state.currentCaseInsensitive,
  });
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

/**
 * Detects case sensitivity only when crossing to a different mount device.
 *
 * Called by `symlinkWalkHelpers` and `componentWalkHelpers`.
 */
export async function getEntryCaseInsensitive(
  options: Readonly<{
    probeDir: string;
    entryDev: bigint;
    state: WalkState;
  }>,
): Promise<boolean> {
  return options.entryDev === options.state.currentIdentity.dev
    ? options.state.currentCaseInsensitive
    : detectCaseInsensitive(options.probeDir);
}

/** Walks intermediate symlink hops via `readlink` to catch protected hops. */
async function _inspectSymlinkChainHops(
  options: Readonly<{ linkPath: string; caseInsensitive: boolean }>,
): Promise<string | undefined> {
  let current = options.linkPath;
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
      findProtectedSegment({
        pathText: target,
        isCaseInsensitive: options.caseInsensitive,
      }) ??
      findProtectedSegment({
        pathText: nextPath,
        isCaseInsensitive: options.caseInsensitive,
      });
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
    const code = getErrnoCodeFromError(error);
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
  options: Readonly<{ linkPath: string; state: WalkState }>,
): Promise<SafeSymlinkResult> {
  const { linkPath, state } = options;
  if (state.symlinkHops >= _MAX_SYMLINK_HOPS) {
    return {
      ok: false,
      reason: "Refused symlink loop during path resolution.",
    };
  }
  const hopProtectedReason = await _inspectSymlinkChainHops({
    linkPath,
    caseInsensitive: state.currentCaseInsensitive,
  });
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

type CompleteSymlinkStepOptions = {
  followed: Extract<SafeSymlinkResult, { ok: true }>;
  caseInsensitive: boolean;
  protectedReason: string | undefined;
  remainingAfter: readonly string[];
  state: WalkState;
  ctx: WalkContext;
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
      result: buildExistingResult({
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

/** Options for handling one symlink entry during component walking. */
export type HandleSymlinkStepOptions = {
  nextPath: string;
  remainingAfter: readonly string[];
  state: WalkState;
  ctx: WalkContext;
};

/**
 * Processes a symlink encountered during component walking.
 *
 * Called by `componentWalkHelpers` when `lstat` returns a symbolic link.
 */
export async function handleSymlinkStep(
  options: Readonly<HandleSymlinkStepOptions>,
): Promise<StepOutcome> {
  const { nextPath, remainingAfter, state, ctx } = options;
  const followed = await _followSafeSymlink({ linkPath: nextPath, state });
  if (!followed.ok) {
    return { done: true, result: followed };
  }
  const probeDir = followed.isDirectory
    ? followed.resolved
    : dirname(followed.resolved);
  const caseInsensitive = await getEntryCaseInsensitive({
    probeDir,
    entryDev: followed.identity.dev,
    state,
  });
  const resolvedProtected = findProtectedSegment({
    pathText: followed.resolved,
    isCaseInsensitive: caseInsensitive,
  });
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
