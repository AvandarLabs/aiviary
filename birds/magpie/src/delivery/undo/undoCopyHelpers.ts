import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { MAX_CHECKPOINT_BYTES } from "../../guards/checkpoint/checkpoint.types.ts";
import { inspectRegularFileAndHash } from "../../guards/checkpoint/fileCaptureHelpers.ts";
import { assertPrivateRealDirectory } from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { readBoundedPrivateFile } from "../../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import { getErrnoCodeFromError } from "../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import type { FileIdentity } from "../../guards/safety/safety.types.ts";
import {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
} from "../../privateRecords/privateRecords.constants.ts";
import {
  assertCleanRecordEntries,
  assertRecordDirectoryChain,
  syncPrivateDirectory,
  writeAllFileBytes,
} from "../../privateRecords/recordDirectoryHelpers.ts";
import type { TreeFile } from "../records/delivery.types.ts";
import { createBuildRef } from "../store/storeHelpers.ts";
import type { PinnedStats, UndoRun } from "./undo.types.ts";
import {
  listParentFolders,
  lstatIfPresent,
  pickPinnedStats,
} from "./undoPathHelpers.ts";

const _LABEL = "directory of undone files";

/** The private folders of one undo, from the outermost one. */
type CopyFolders = Map<string, FileIdentity>;

type CopyContext = { run: UndoRun; folders: CopyFolders };

/** Creates a private folder, or checks the one that is there. */
async function _ensurePrivateFolder(
  options: Readonly<CopyContext & { directoryPath: string }>,
): Promise<void> {
  const { run, folders, directoryPath } = options;
  const { io } = run;
  if (folders.has(directoryPath)) {
    return;
  }
  try {
    await io.mkdir(directoryPath, { mode: PRIVATE_DIR_MODE });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) !== "EEXIST") {
      throw error;
    }
  }
  folders.set(
    directoryPath,
    await assertPrivateRealDirectory({ directoryPath, label: _LABEL, io }),
  );
}

/**
 * Opens the build's private folder for the copies.
 *
 * It does not take the record lock. A crash would leave that lock behind, and
 * the build could then never be resumed. The workspace lock of the build
 * already keeps other commands out.
 */
async function _openCopyFolders(run: UndoRun): Promise<CopyContext> {
  const { scope, buildId, pending, io, copiesDirectory } = run;
  const ref = createBuildRef({ scope, buildId });
  const { recordDirectory, recordDirectoryIdentity } =
    await assertRecordDirectoryChain({ ref, io });
  await assertCleanRecordEntries({
    ref,
    recordDirectory,
    allowLock: false,
    io,
  });
  const folders: CopyFolders = new Map([
    [recordDirectory, recordDirectoryIdentity],
  ]);
  const undoneDirectory = join(recordDirectory, "undone");
  if (join(undoneDirectory, pending.findingId) !== copiesDirectory) {
    throw new Error("The build's private folder is not where it should be.");
  }
  const context = { run, folders };
  const filesDirectory = join(copiesDirectory, "files");
  for (const directoryPath of [
    undoneDirectory,
    copiesDirectory,
    filesDirectory,
  ]) {
    await _ensurePrivateFolder({ ...context, directoryPath });
  }
  return context;
}

/** Writes a private file under a temporary name, and renames it when synced. */
async function _writePrivateFile(
  options: Readonly<{
    run: UndoRun;
    targetPath: string;
    write: (handle: FileHandle) => Promise<void>;
  }>,
): Promise<void> {
  const { run, targetPath, write } = options;
  const { io, copiesDirectory } = run;
  const tempPath = join(copiesDirectory, ".copy.tmp");
  // An interrupted undo can have left an incomplete one.
  if ((await lstatIfPresent({ run, filePath: tempPath })) !== undefined) {
    await io.unlink(tempPath);
  }
  const handle = await io.open(
    tempPath,
    fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      fsConstants.O_NOFOLLOW,
    PRIVATE_FILE_MODE,
  );
  try {
    try {
      await write(handle);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await io.rename(tempPath, targetPath);
  } catch (error: unknown) {
    await io.unlink(tempPath).catch(() => {
      return undefined;
    });
    throw error;
  }
}

/** Copies one version of the fix, and returns what pins the original. */
async function _copyVersion(
  options: Readonly<CopyContext & { file: Readonly<TreeFile> }>,
): Promise<PinnedStats> {
  const { run, folders, file } = options;
  const { scope, io, copiesDirectory } = run;
  const filesDirectory = join(copiesDirectory, "files");
  for (const folder of listParentFolders(file.path)) {
    const directoryPath = join(filesDirectory, folder);
    await _ensurePrivateFolder({ run, folders, directoryPath });
  }
  const copyPath = join(filesDirectory, file.path);
  const sourcePath = join(scope.cwd, file.path);
  const readSource = async (destinationHandle?: FileHandle): Promise<void> => {
    const source = await inspectRegularFileAndHash({
      workspace: scope,
      relativePath: file.path,
      remainingBytes: MAX_CHECKPOINT_BYTES,
      destinationHandle,
      io,
    });
    if (!isDeepStrictEqual({ path: file.path, ...source }, file)) {
      throw new Error(`${file.path} changed during the undo.`);
    }
  };
  const pinned = pickPinnedStats(await io.lstat(sourcePath, { bigint: true }));
  const hasCopy =
    (await lstatIfPresent({ run, filePath: copyPath })) !== undefined;
  await (hasCopy
    ? readSource()
    : _writePrivateFile({ run, targetPath: copyPath, write: readSource }));
  const copy = await readBoundedPrivateFile({
    filePath: copyPath,
    label: `private copy of ${file.path}`,
    maxBytes: MAX_CHECKPOINT_BYTES,
    io,
  });
  if (copy.sha256 !== file.sha256) {
    throw new Error(`The private copy of ${file.path} is damaged.`);
  }
  const statsAfter = await io.lstat(sourcePath, { bigint: true });
  if (!isDeepStrictEqual(pickPinnedStats(statsAfter), pinned)) {
    throw new Error(`${file.path} changed during the undo.`);
  }
  return pinned;
}

/** Lists the modes of the copied files, which are all private themselves. */
async function _saveFileList(run: UndoRun): Promise<void> {
  const { io, pending, copiesDirectory } = run;
  const files = run.changes.flatMap((change) => {
    return change.after === undefined ? [] : [change.after];
  });
  const list = { version: 1, guardRunId: pending.guardRunId, files };
  const payload = Buffer.from(`${JSON.stringify(list, undefined, 2)}\n`);
  const listPath = join(copiesDirectory, "files.json");
  if ((await lstatIfPresent({ run, filePath: listPath })) === undefined) {
    await _writePrivateFile({
      run,
      targetPath: listPath,
      write: (fileHandle) => {
        return writeAllFileBytes({ collection: "builds", fileHandle, payload });
      },
    });
  }
  const { rawBytes } = await readBoundedPrivateFile({
    filePath: listPath,
    label: "list of undone files",
    maxBytes: payload.byteLength,
    io,
  });
  if (!rawBytes.equals(payload)) {
    throw new Error("The list of undone files is damaged.");
  }
}

/**
 * Copies every file that the undo will replace or remove to private storage.
 *
 * Each copy is synced, read back, and compared, because it will soon be the
 * only one. Returns what pins each original, so that a later edit is noticed.
 */
export async function copyFixVersions(
  run: UndoRun,
): Promise<Map<string, PinnedStats>> {
  const context = await _openCopyFolders(run);
  const pinnedByPath = new Map<string, PinnedStats>();
  for (const { path, after } of run.changes) {
    if (after !== undefined && run.unsettledPaths.has(path)) {
      const pinned = await _copyVersion({ ...context, file: after });
      pinnedByPath.set(path, pinned);
    }
  }
  await _saveFileList(run);
  for (const [directoryPath, expectedIdentity] of [
    ...context.folders,
  ].reverse()) {
    await syncPrivateDirectory({
      directoryPath,
      expectedIdentity,
      label: _LABEL,
      io: run.io,
    });
  }
  run.hasCopies = true;
  return pinnedByPath;
}
