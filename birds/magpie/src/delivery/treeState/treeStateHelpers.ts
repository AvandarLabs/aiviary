import { lstat } from "node:fs/promises";
import { join } from "node:path";
import type { WorkspaceRescanSnapshot } from "../../guards/checkpoint/checkpoint.types.ts";
import { rescanWorkspace } from "../../guards/checkpoint/rescanHelpers.ts";
import {
  assertCapturedScopeIntact,
  buildSortedTreeRowsFromSnapshot,
  compareCodeUnits,
} from "../../guards/checkpoint/treeIdentity/treeIdentityHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { assertBirdHomeIntactIfPresent } from "../../planning/sharedHelpers/birdHomeHelpers.ts";
import type {
  BuildRecord,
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

/** Orders files by path, like every list of a scan. */
function _compareByPath(
  left: Readonly<TreeFile>,
  right: Readonly<TreeFile>,
): number {
  return compareCodeUnits(left.path, right.path);
}

/** Lists the paths of some files or changes. */
export function listPaths(
  items: ReadonlyArray<Readonly<{ path: string }>> = [],
): string[] {
  return items.map((item) => {
    return item.path;
  });
}

/** Checks whether a path still holds a plain file, without reading it. */
async function _isPlainFile(path: string): Promise<boolean> {
  return lstat(path).then(
    (stats) => {
      return stats.isFile();
    },
    () => {
      return false;
    },
  );
}

/**
 * Lists the files that Git ignored before and still ignores.
 *
 * They are only looked up, never read, so nothing in them can stop a build.
 */
async function _listStillIgnored(
  options: Readonly<{
    scope: WorkspaceScope;
    retained: TreeState | undefined;
    files: readonly TreeFile[];
  }>,
): Promise<TreeFile[]> {
  const { scope, retained, files } = options;
  const listedPaths = new Set(listPaths(files));
  const stillIgnored: TreeFile[] = [];
  for (const file of retained?.ignored ?? []) {
    if (
      !listedPaths.has(file.path) &&
      (await _isPlainFile(join(scope.cwd, file.path)))
    ) {
      stillIgnored.push(file);
    }
  }
  return stillIgnored;
}

/** Sorts the result of a scan into what Git lists, ignores, and misses. */
function _createTreeStateFromSnapshot(
  snapshot: Readonly<WorkspaceRescanSnapshot>,
): Required<TreeState> {
  const { retainedOnlyPaths } = snapshot;
  const rows = buildSortedTreeRowsFromSnapshot(snapshot);
  const presentFiles = rows.flatMap((row) => {
    if (row[1] === "absent") {
      return [];
    }
    const [path, , mode, size, sha256] = row;
    return [{ path, mode, size, sha256 }];
  });
  return {
    files: presentFiles.filter((file) => {
      return !retainedOnlyPaths.has(file.path);
    }),
    absent: rows.flatMap((row) => {
      return row[1] === "absent" ? [row[0]] : [];
    }),
    ignored: presentFiles.filter((file) => {
      return retainedOnlyPaths.has(file.path);
    }),
  };
}

/**
 * Reads the mode, size and hash of every working file that Magpie may touch.
 *
 * `files` is the same with and without `retained`, so it always fits what a new
 * process sees. Every other path that `retained` lists is looked up again. It
 * is in `ignored` if Git ignores it by now, and absent once it is gone. Fails
 * if such a path can no longer be compared, for example because it became a
 * symlink.
 */
export async function captureTreeState(
  options: Readonly<CaptureTreeStateOptions>,
): Promise<TreeState> {
  const { scope, retained, gitEnv } = options;
  await _assertScopeIntact({ scope, gitEnv });
  const snapshot = await rescanWorkspace({
    workspace: scope,
    retainedPaths: new Set([
      ...listPaths(retained?.files),
      ...(retained?.absent ?? []),
    ]),
    gitEnv,
  });
  await _assertScopeIntact({ scope, gitEnv });
  if (snapshot.incomparablePaths.size > 0) {
    const paths = Array.from(snapshot.incomparablePaths).sort(compareCodeUnits);
    throw new Error(
      `Cannot compare these files with their earlier versions: ${paths.join(", ")}.`,
    );
  }
  const state = _createTreeStateFromSnapshot(snapshot);
  const { files, absent } = state;
  const stillIgnored = await _listStillIgnored({ scope, retained, files });
  const ignored = [...state.ignored, ...stillIgnored].sort(_compareByPath);
  return { files, absent, ...(ignored.length === 0 ? {} : { ignored }) };
}

/**
 * Lists the later files that a comparison with an earlier state covers.
 *
 * Scans do not cover ignored files. One still counts if the earlier state
 * listed it, because whoever ignored it may also have changed it, or if that
 * state did not know it at all. It does not count if it was already ignored, or
 * if it was deleted before and came back only for Git to ignore.
 */
export function listComparedFiles(
  options: Readonly<{ before: TreeState; after: TreeState }>,
): TreeFile[] {
  const { before, after } = options;
  const uncoveredPaths = new Set([
    ...listPaths(before.ignored),
    ...before.absent,
  ]);
  const ignoredFiles = (after.ignored ?? []).filter((file) => {
    return !uncoveredPaths.has(file.path);
  });
  return [...after.files, ...ignoredFiles].sort(_compareByPath);
}

/** Indexes files by path. A `Map` also holds a file named `__proto__`. */
export function createFilesByPath(
  files: readonly TreeFile[],
): Map<string, TreeFile> {
  return new Map(
    files.map((file) => {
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

/**
 * Lists the files that differ in bytes, mode or existence, by path.
 *
 * `listComparedFiles` decides which ignored files count.
 */
export function diffTreeStates(
  options: Readonly<{ before: TreeState; after: TreeState }>,
): TreeChange[] {
  const beforeByPath = createFilesByPath(options.before.files);
  const afterByPath = createFilesByPath(listComparedFiles(options));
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

/** Reads the current files, and lists those that differ from the saved ones. */
export async function compareWithSavedFiles(
  options: Readonly<{
    scope: WorkspaceScope;
    build: Readonly<Pick<BuildRecord, "buildId" | "savedTree">>;
  }>,
): Promise<{ files: TreeState; changedPaths: string[] }> {
  const { scope, build } = options;
  const { buildId, savedTree } = build;
  if (savedTree === undefined) {
    throw new Error(`Build ${buildId} has not saved its files.`);
  }
  const files = await captureTreeState({ scope, retained: savedTree });
  const changes = diffTreeStates({ before: savedTree, after: files });
  return { files, changedPaths: listPaths(changes) };
}
