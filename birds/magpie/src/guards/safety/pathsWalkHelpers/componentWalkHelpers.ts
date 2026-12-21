import { lstat, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getErrnoCodeFromError } from "../pathsGitHelpers/fsProbeHelpers.ts";
import type { FileIdentity, ResolvePathResult } from "../safety.types.ts";
import {
  findProtectedSegment,
  isProtectedComponent,
} from "./pathLexicalHelpers.ts";
import {
  buildExistingResult,
  finalizeMissingTail,
  getEntryCaseInsensitive,
  handleSymlinkStep,
  type StepOutcome,
  type WalkContext,
  type WalkState,
} from "./symlinkWalkHelpers.ts";

type HandleRegularFileEntryOptions = {
  nextPath: string;
  identity: FileIdentity;
  nlink: bigint;
  remainingAfter: readonly string[];
  state: WalkState;
  ctx: WalkContext;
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
  const canonicalProtected = findProtectedSegment({
    pathText: canonicalPath,
    isCaseInsensitive: state.currentCaseInsensitive,
  });
  return {
    done: true,
    result: buildExistingResult({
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
  identity: FileIdentity;
  remainingAfter: readonly string[];
  state: WalkState;
  ctx: WalkContext;
};

/** Processes an existing directory entry during component walking. */
async function _handleDirectoryEntry(
  options: Readonly<HandleDirectoryEntryOptions>,
): Promise<StepOutcome> {
  const { nextPath, identity, remainingAfter, state, ctx } = options;
  const canonicalDir = await realpath(nextPath);
  const caseInsensitive = await getEntryCaseInsensitive({
    probeDir: canonicalDir,
    entryDev: identity.dev,
    state,
  });
  const canonicalProtected = findProtectedSegment({
    pathText: canonicalDir,
    isCaseInsensitive: caseInsensitive,
  });
  const protectedReason =
    state.protectedReason ??
    (canonicalProtected !== undefined
      ? `Target touches protected component ${canonicalProtected}.`
      : undefined);
  if (remainingAfter.length === 0) {
    return {
      done: true,
      result: buildExistingResult({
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
  state: WalkState;
  ctx: WalkContext;
};

/** Dispatches an already-statted walk entry by filesystem entry kind. */
async function _dispatchWalkEntryStats(
  options: Readonly<{
    stats: Awaited<ReturnType<typeof lstat>>;
    inspect: InspectWalkEntryOptions;
  }>,
): Promise<StepOutcome> {
  const { stats, inspect } = options;
  const { nextPath, remainingAfter, state, ctx } = inspect;
  if (stats.isSymbolicLink()) {
    return handleSymlinkStep({ nextPath, remainingAfter, state, ctx });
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
    return _dispatchWalkEntryStats({ stats, inspect: options });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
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
  options: Readonly<{ state: WalkState; segment: string }>,
): StepOutcome {
  const { state, segment } = options;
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
  const segmentProtected = isProtectedComponent({
    component: segment,
    isCaseInsensitive: state.currentCaseInsensitive,
  })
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
  const parentCaseInsensitive = await getEntryCaseInsensitive({
    probeDir: parent,
    entryDev: parentStats.dev,
    state,
  });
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
  state: WalkState;
  segment: string;
  remainingAfter: readonly string[];
  ctx: WalkContext;
};

/** Advances the filesystem walker by one path segment. */
async function _stepWalkSegment(
  options: Readonly<StepWalkSegmentOptions>,
): Promise<StepOutcome> {
  const { state, segment, remainingAfter, ctx } = options;
  if (state.missingTail.length > 0) {
    return _stepMissingSegment({ state, segment });
  }
  if (segment === ".") {
    return { done: false, state: { ...state } };
  }
  if (segment === "..") {
    return _stepParentDirectory(state);
  }
  const segmentProtected = isProtectedComponent({
    component: segment,
    isCaseInsensitive: state.currentCaseInsensitive,
  })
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

/**
 * Walks path segments sequentially against the live filesystem.
 *
 * Called by `walkPathComponents` after validating the walk start directory.
 */
export async function walkSegmentsSequentially(
  options: Readonly<{
    state: WalkState;
    segments: readonly string[];
    ctx: WalkContext;
  }>,
): Promise<ResolvePathResult> {
  let current = options.state;
  for (const [index, segment] of options.segments.entries()) {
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
  }
  if (current.missingTail.length > 0) {
    return finalizeMissingTail({
      state: current,
      remaining: current.missingTail,
      ctx: options.ctx,
    });
  }
  return buildExistingResult({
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
