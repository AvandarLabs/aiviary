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

/** Checks whether private storage holds the fix's version of a file. */
async function _hasIntactCopy(
  options: Readonly<{ run: UndoRun; file: Readonly<TreeFile> }>,
): Promise<boolean> {
  const { run, file } = options;
  try {
    const copy = await readBoundedPrivateFile({
      filePath: join(run.copiesDirectory, "files", file.path),
      label: `private copy of ${file.path}`,
      maxBytes: file.size,
      io: run.io,
    });
    return copy.sha256 === file.sha256;
  } catch {
    return false;
  }
}

/** Encodes the paths and modes of the copies, for `files.json`. */
function _encodeCopyList(run: Readonly<UndoRun>): Buffer {
  const files = run.changes.flatMap(({ path, after }) => {
    return after !== undefined && run.copiedPaths.has(path) ? [after] : [];
  });
  const list = { version: 1, guardRunId: run.pending.guardRunId, files };
  return Buffer.from(`${JSON.stringify(list, undefined, 2)}\n`);
}

/** Checks whether `files.json` lists exactly the copies that exist. */
async function _hasCopyList(run: UndoRun): Promise<boolean> {
  const payload = _encodeCopyList(run);
  try {
    const { rawBytes } = await readBoundedPrivateFile({
      filePath: join(run.copiesDirectory, "files.json"),
      label: "list of undone files",
      maxBytes: payload.byteLength,
      io: run.io,
    });
    return rawBytes.equals(payload);
  } catch {
    return false;
  }
}

/**
 * Lists the modes of the copied files, which are all private themselves.
 *
 * An older list is replaced if an earlier undo copied fewer files.
 */
async function _saveCopyList(run: UndoRun): Promise<void> {
  if (!(await _hasCopyList(run))) {
    const payload = _encodeCopyList(run);
    await _writePrivateFile({
      run,
      targetPath: join(run.copiesDirectory, "files.json"),
      write: (fileHandle) => {
        return writeAllFileBytes({ collection: "builds", fileHandle, payload });
      },
    });
    if (!(await _hasCopyList(run))) {
      throw new Error("The list of undone files is damaged.");
    }
  }
  run.hasCopyList = true;
}

/**
 * Looks up which versions of the fix private storage holds by now.
 *
 * An earlier undo can have copied them and put the older files back before it
 * was interrupted. Its copies are then the only ones. It never throws.
 */
export async function findCopiedVersions(run: UndoRun): Promise<void> {
  run.copiedPaths = new Set();
  for (const { path, after } of run.changes) {
    if (after !== undefined && (await _hasIntactCopy({ run, file: after }))) {
      run.copiedPaths.add(path);
    }
  }
  run.hasCopyList = await _hasCopyList(run);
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
    if (after === undefined) {
      continue;
    }
    if (run.unsettledPaths.has(path)) {
      const pinned = await _copyVersion({ ...context, file: after });
      pinnedByPath.set(path, pinned);
      run.copiedPaths.add(path);
    } else if (await _hasIntactCopy({ run, file: after })) {
      run.copiedPaths.add(path);
    }
  }
  await _saveCopyList(run);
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
  return pinnedByPath;
}
