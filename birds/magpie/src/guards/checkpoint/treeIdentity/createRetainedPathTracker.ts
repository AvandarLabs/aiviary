import {
  MAX_CHECKPOINT_FILES,
  type WorkspaceSnapshot,
} from "../checkpoint.types.ts";
import { makePathComparisonKeyFromRelativePath } from "../enumerateWorkspaceHelpers/enumeratePathHelpers.ts";

/** Bounded union of captured, observed, and scanned workspace paths. */
export type RetainedPathTracker = {
  recordSnapshot: (snapshot: Readonly<WorkspaceSnapshot>) => void;
  snapshotPaths: () => Set<string>;
  hasOverflowed: () => boolean;
};

type RetainedPathState = {
  retainedByKey: Map<string, string>;
  isCaseInsensitive: boolean;
  maxPaths: number;
  overflowed: boolean;
};

/** Inserts or updates one case-aware path in `retainedByKey` within `max`. */
function _addRetainedPath(
  options: Readonly<{
    retainedByKey: Map<string, string>;
    relativePath: string;
    isCaseInsensitive: boolean;
    maxPaths: number;
    preferLatestSpelling: boolean;
  }>,
): boolean {
  const {
    retainedByKey,
    relativePath,
    isCaseInsensitive,
    maxPaths,
    preferLatestSpelling,
  } = options;
  const key = makePathComparisonKeyFromRelativePath({
    relativePath,
    isCaseInsensitive,
  });
  if (retainedByKey.has(key)) {
    if (preferLatestSpelling) {
      retainedByKey.set(key, relativePath);
    }
    return true;
  }
  if (retainedByKey.size >= maxPaths) {
    return false;
  }
  retainedByKey.set(key, relativePath);
  return true;
}

/** Adds one path into `state`, latching `overflowed` when over limit. */
function _recordOneRetainedPath(
  options: Readonly<{
    state: RetainedPathState;
    relativePath: string;
    preferLatestSpelling: boolean;
  }>,
): void {
  const { state, relativePath, preferLatestSpelling } = options;
  if (
    !state.overflowed &&
    !_addRetainedPath({
      retainedByKey: state.retainedByKey,
      relativePath,
      isCaseInsensitive: state.isCaseInsensitive,
      maxPaths: state.maxPaths,
      preferLatestSpelling,
    })
  ) {
    state.overflowed = true;
  }
}

/** Records a clean snapshot's present and absent paths into `state`. */
function _recordRetainedSnapshot(
  options: Readonly<{
    state: RetainedPathState;
    snapshot: Readonly<WorkspaceSnapshot>;
  }>,
): void {
  const { state, snapshot } = options;
  if (state.overflowed || snapshot.incomparablePaths.size > 0) {
    return;
  }
  snapshot.presentFiles.forEach((_record, relativePath) => {
    _recordOneRetainedPath({ state, relativePath, preferLatestSpelling: true });
  });
  snapshot.absentPaths.forEach((relativePath) => {
    _recordOneRetainedPath({
      state,
      relativePath,
      preferLatestSpelling: false,
    });
  });
}

/**
 * Creates a separate bounded monotonic union of workspace paths observed across
 * capture, checkpoint progress observations, and read-only evidence scans.
 *
 * Overflow latches silently inside `recordSnapshot` so checkpoint observation
 * behavior never changes while subsequent evidence tree scans fail closed.
 */
export function createRetainedPathTracker(
  options: Readonly<{
    isCaseInsensitive: boolean;
    initialPaths: ReadonlySet<string>;
    maxPaths?: number;
  }>,
): RetainedPathTracker {
  const state: RetainedPathState = {
    retainedByKey: new Map<string, string>(),
    isCaseInsensitive: options.isCaseInsensitive,
    maxPaths: options.maxPaths ?? MAX_CHECKPOINT_FILES,
    overflowed: false,
  };
  options.initialPaths.forEach((relativePath) => {
    _recordOneRetainedPath({ state, relativePath, preferLatestSpelling: true });
  });
  return {
    recordSnapshot: (snapshot) => {
      _recordRetainedSnapshot({ state, snapshot });
    },
    snapshotPaths: () => {
      return new Set(state.retainedByKey.values());
    },
    hasOverflowed: () => {
      return state.overflowed;
    },
  };
}
