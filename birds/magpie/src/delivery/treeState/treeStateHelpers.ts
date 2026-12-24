import { rescanWorkspace } from "../../guards/checkpoint/rescanHelpers.ts";
import {
  assertCapturedScopeIntact,
  buildSortedTreeRowsFromSnapshot,
  compareCodeUnits,
} from "../../guards/checkpoint/treeIdentity/treeIdentityHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { assertBirdHomeIntactIfPresent } from "../../planning/sharedHelpers/birdHomeHelpers.ts";
import type {
  TreeChange,
  TreeFile,
  TreeState,
} from "../records/delivery.types.ts";

type CaptureTreeStateOptions = {
  scope: WorkspaceScope;
  /** Earlier state whose paths must be looked up again. */
  retained?: TreeState;
  gitEnv?: Record<string, string>;
};

/** Checks that the workspace, its repository and Magpie's home are the same. */
async function _assertScopeIntact(
  options: Readonly<Omit<CaptureTreeStateOptions, "retained">>,
): Promise<void> {
  const { scope, gitEnv } = options;
  if (scope.git.status === "error") {
    throw new Error(scope.git.reason);
  }
  await assertCapturedScopeIntact({
    workspace: scope,
    sourceMode: scope.git.status === "repo" ? "git" : "plain",
    gitEnv,
  });
  await assertBirdHomeIntactIfPresent(scope);
}

/** Lists every path that an earlier state knows about. */
function _createRetainedPaths(retained: TreeState | undefined): Set<string> {
  const { files = [], absent = [] } = retained ?? {};
  const filePaths = files.map((file) => {
    return file.path;
  });
  return new Set([...filePaths, ...absent]);
}

/**
 * Reads the mode, size and hash of every working file that Magpie may touch.
 *
 * Every path in `retained` is looked up again, even one that Git ignores by
 * now, and is listed as absent once it is gone. Fails if such a path can no
 * longer be compared, for example because it became a symlink.
 */
export async function captureTreeState(
  options: Readonly<CaptureTreeStateOptions>,
): Promise<TreeState> {
  const { scope, retained, gitEnv } = options;
  await _assertScopeIntact({ scope, gitEnv });
  const snapshot = await rescanWorkspace({
    workspace: scope,
    retainedPaths: _createRetainedPaths(retained),
    gitEnv,
  });
  await _assertScopeIntact({ scope, gitEnv });
  if (snapshot.incomparablePaths.size > 0) {
    const paths = Array.from(snapshot.incomparablePaths).sort(compareCodeUnits);
    throw new Error(
      `Cannot compare these files with their earlier versions: ${paths.join(", ")}.`,
    );
  }
  const rows = buildSortedTreeRowsFromSnapshot(snapshot);
  return {
    files: rows.flatMap((row) => {
      if (row[1] === "absent") {
        return [];
      }
      const [path, , mode, size, sha256] = row;
      return [{ path, mode, size, sha256 }];
    }),
    absent: rows.flatMap((row) => {
      return row[1] === "absent" ? [row[0]] : [];
    }),
  };
}

/** Indexes files by path. A `Map` also holds a file named `__proto__`. */
function _createFilesByPath(state: Readonly<TreeState>): Map<string, TreeFile> {
  return new Map(
    state.files.map((file) => {
      return [file.path, file];
    }),
  );
}

/** Names what happened to one file, or `undefined` if it is the same. */
function _findChange(
  options: Readonly<{
    before: TreeFile | undefined;
    after: TreeFile | undefined;
  }>,
): TreeChange["change"] | undefined {
  const { before, after } = options;
  if (before === undefined) {
    return after === undefined ? undefined : "added";
  }
  if (after === undefined) {
    return "deleted";
  }
  return before.sha256 === after.sha256 && before.mode === after.mode
    ? undefined
    : "changed";
}

/** Lists the files that differ in bytes, mode or existence, by path. */
export function diffTreeStates(
  options: Readonly<{ before: TreeState; after: TreeState }>,
): TreeChange[] {
  const beforeByPath = _createFilesByPath(options.before);
  const afterByPath = _createFilesByPath(options.after);
  const paths = new Set([...beforeByPath.keys(), ...afterByPath.keys()]);
  return Array.from(paths)
    .sort(compareCodeUnits)
    .flatMap((path) => {
      const change = _findChange({
        before: beforeByPath.get(path),
        after: afterByPath.get(path),
      });
      return change === undefined ? [] : [{ path, change }];
    });
}
