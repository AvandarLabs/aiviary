import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { getErrnoCodeFromError } from "../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import { areIdentitiesEqual } from "../../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity } from "../../guards/safety/safety.types.ts";
import { PRIVATE_FILE_MODE } from "../../privateRecords/privateRecords.constants.ts";
import { writeAllFileBytes } from "../../privateRecords/recordDirectoryHelpers.ts";
import type { TreeFile } from "../records/delivery.types.ts";
import { captureTreeState } from "../treeState/treeStateHelpers.ts";
import type { PinnedStats, UndoChange, UndoRun } from "./undo.types.ts";
import { readSnapshotFile } from "./undoCheckHelpers.ts";
import {
  assertParentsUnchanged,
  assertTargetUntouched,
  isIgnoreFile,
  listParentFolders,
  lstatIfPresent,
  readParentIdentities,
  wasIgnoredBeforeFix,
} from "./undoPathHelpers.ts";

type RestoreContext = {
  run: UndoRun;
  pinnedByPath: ReadonlyMap<string, PinnedStats>;
};

type ChangeContext = RestoreContext & { change: Readonly<UndoChange> };

/** Codes that say that a folder is in use, or is not a folder any more. */
const _KEPT_FOLDER_CODES: ReadonlySet<string | undefined> = new Set([
  "ENOTEMPTY",
  "EEXIST",
  "ENOENT",
  "ENOTDIR",
]);

/**
 * Removes the temporary file that an interrupted undo left for a path.
 *
 * Its name holds the random build ID, so nobody else has made it.
 */
async function _removeLeftoverTemp(
  options: Readonly<{ run: UndoRun; change: Readonly<UndoChange> }>,
): Promise<void> {
  const { run, change } = options;
  const { path, tempPath } = change;
  if ((await readParentIdentities({ run, path })) === undefined) {
    return;
  }
  const filePath = join(run.scope.cwd, tempPath);
  const stats = await lstatIfPresent({ run, filePath });
  if (stats === undefined) {
    return;
  }
  if (!stats.isFile() || stats.nlink !== 1n) {
    throw new Error(`${tempPath} is not the file that Magpie left there.`);
  }
  await run.io.unlink(filePath);
}

/** Creates the folders that the fix removed, and returns all of them. */
async function _ensureParentFolders(
  options: Readonly<{ run: UndoRun; path: string }>,
): Promise<FileIdentity[]> {
  const { run, path } = options;
  const existingParents = await readParentIdentities(options);
  if (existingParents !== undefined) {
    return existingParents;
  }
  for (const folder of listParentFolders(path)) {
    try {
      await run.io.mkdir(join(run.scope.cwd, folder));
    } catch (error: unknown) {
      if (getErrnoCodeFromError(error) !== "EEXIST") {
        throw error;
      }
    }
    // Refuses a link that appeared, before a folder is created behind it.
    await readParentIdentities(options);
  }
  const parents = await readParentIdentities(options);
  if (parents === undefined) {
    throw new Error(`The folder of ${path} could not be created.`);
  }
  return parents;
}

/** Removes a temporary file, provided that it is still the one just made. */
async function _discardTemp(
  options: Readonly<{ run: UndoRun; tempPath: string; identity: FileIdentity }>,
): Promise<void> {
  const { run, tempPath, identity } = options;
  try {
    const stats = await run.io.lstat(tempPath, { bigint: true });
    if (areIdentitiesEqual({ left: stats, right: identity })) {
      await run.io.unlink(tempPath);
    }
  } catch {
    // The next undo removes what is left.
  }
}

/** Fills an open temporary file with the older version, and syncs it. */
async function _fillTemp(
  options: Readonly<{ handle: FileHandle; payload: Buffer; mode: string }>,
): Promise<void> {
  const { handle, payload, mode } = options;
  await writeAllFileBytes({
    collection: "builds",
    fileHandle: handle,
    payload,
  });
  await handle.chmod(Number.parseInt(mode, 8));
  await handle.sync();
}

/**
 * Writes the older version beside its target and renames it into place.
 *
 * The folders and the target are read again directly before the rename. An
 * edit in the instant between the two cannot be noticed.
 */
async function _putBack(
  options: Readonly<ChangeContext & { before: Readonly<TreeFile> }>,
): Promise<void> {
  const { run, change, before, pinnedByPath } = options;
  const { io, scope } = run;
  const { path } = change;
  const payload = await readSnapshotFile({ run, file: before });
  const parents = await _ensureParentFolders({ run, path });
  const tempPath = join(scope.cwd, change.tempPath);
  const targetPath = join(scope.cwd, path);
  const handle = await io.open(
    tempPath,
    fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      fsConstants.O_NOFOLLOW,
    PRIVATE_FILE_MODE,
  );
  const identity = await handle.stat({ bigint: true });
  try {
    try {
      await _fillTemp({ handle, payload, mode: before.mode });
    } finally {
      await handle.close();
    }
    await assertParentsUnchanged({ run, path, parents });
    await assertTargetUntouched({
      run,
      change,
      pinned: pinnedByPath.get(path),
    });
    await io.rename(tempPath, targetPath);
  } catch (error: unknown) {
    await _discardTemp({ run, tempPath, identity });
    throw error;
  }
  const stats = await io.lstat(targetPath, { bigint: true });
  if (!areIdentitiesEqual({ left: stats, right: identity })) {
    throw new Error(`${path} changed during the undo.`);
  }
}

/** Removes a file that the fix added. Its copy is already in private storage. */
async function _removeAdded(options: Readonly<ChangeContext>): Promise<void> {
  const { run, change, pinnedByPath } = options;
  const { path } = change;
  await readParentIdentities({ run, path });
  await assertTargetUntouched({ run, change, pinned: pinnedByPath.get(path) });
  await run.io.unlink(join(run.scope.cwd, path));
}

/**
 * Puts some paths back, except those that are already as before the fix.
 *
 * It also leaves alone every file that Git ignored before the fix. If such a
 * file is still visible in the end, the last check of the undo reports it.
 */
async function _settleChanges(
  options: Readonly<RestoreContext & { changes: readonly UndoChange[] }>,
): Promise<void> {
  const { run, changes } = options;
  for (const change of changes) {
    const { path, before } = change;
    if (!run.unsettledPaths.has(path) || wasIgnoredBeforeFix({ run, path })) {
      continue;
    }
    await (before === undefined
      ? _removeAdded({ ...options, change })
      : _putBack({ ...options, change, before }));
    run.unsettledPaths.delete(path);
  }
}

/**
 * Leaves alone every added file that the older ignore rules hide.
 *
 * The fix may only have made it visible, so it can be a person's own file. The
 * snapshot could not know it, and an undo covers only what snapshots do.
 */
async function _keepIgnoredFiles(run: UndoRun): Promise<void> {
  const { files } = await captureTreeState({
    scope: run.scope,
    retained: run.pending.before,
  });
  const visiblePaths = new Set(
    files.map((file) => {
      return file.path;
    }),
  );
  run.changes.forEach(({ path, before }) => {
    if (before === undefined && !visiblePaths.has(path)) {
      run.unsettledPaths.delete(path);
    }
  });
}

/** Lists the folders that only added files needed, the deepest ones first. */
function _listNewFolders(run: Readonly<UndoRun>): string[] {
  const oldFolders = new Set(
    run.pending.before.files.flatMap((file) => {
      return listParentFolders(file.path);
    }),
  );
  const addedFolders = run.changes.flatMap(({ path, before }) => {
    return before === undefined ? listParentFolders(path) : [];
  });
  return Array.from(new Set(addedFolders))
    .filter((folder) => {
      return !oldFolders.has(folder);
    })
    .sort((left, right) => {
      return right.split("/").length - left.split("/").length;
    });
}

/** Removes the folders that the fix created, unless something is in them. */
async function _removeNewFolders(run: UndoRun): Promise<void> {
  for (const folder of _listNewFolders(run)) {
    if ((await readParentIdentities({ run, path: folder })) === undefined) {
      continue;
    }
    try {
      await run.io.rmdir(join(run.scope.cwd, folder));
    } catch (error: unknown) {
      if (!_KEPT_FOLDER_CODES.has(getErrnoCodeFromError(error))) {
        throw error;
      }
    }
  }
}

/** Syncs every folder that the undo may have changed, the deepest ones first. */
async function _syncFolders(run: UndoRun): Promise<void> {
  const folders = new Set(
    run.changes.flatMap(({ path }) => {
      return ["", ...listParentFolders(path)];
    }),
  );
  for (const folder of Array.from(folders).sort().reverse()) {
    const folderPath = join(run.scope.cwd, folder);
    const stats = await lstatIfPresent({ run, filePath: folderPath });
    if (stats?.isDirectory() !== true) {
      continue;
    }
    const handle = await run.io.open(
      folderPath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_DIRECTORY,
    );
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
}

/**
 * Puts the files from before the fix back, one at a time.
 *
 * Ignore rules come first, because they decide which added files Magpie may
 * remove. Added files go before older ones return, so that a file can take the
 * place of a folder, and a name can get its old case back.
 */
export async function restoreFiles(
  options: Readonly<RestoreContext>,
): Promise<void> {
  const { run } = options;
  for (const change of run.changes) {
    await _removeLeftoverTemp({ run, change });
  }
  const ignoreFiles = run.changes.filter((change) => {
    return isIgnoreFile(change.path);
  });
  await _settleChanges({ ...options, changes: ignoreFiles });
  await _keepIgnoredFiles(run);
  const addedFiles = run.changes.filter((change) => {
    return change.before === undefined;
  });
  await _settleChanges({ ...options, changes: addedFiles });
  await _removeNewFolders(run);
  await _settleChanges({ ...options, changes: run.changes });
  await _syncFolders(run);
}
