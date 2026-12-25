import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { readCheckpointManifest } from "../../guards/checkpoint/storageHelpers/manifestStorageHelpers.ts";
import { assertPrivateRealDirectory } from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { readBoundedPrivateFile } from "../../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import { assertPrivateBaselineDirectoryChain } from "../../planning/baseline/baselineFileHelpers.ts";
import type {
  TreeChange,
  TreeFile,
  TreeState,
} from "../records/delivery.types.ts";
import { formatChanges } from "../runStep/stepProblemHelpers.ts";
import {
  captureTreeState,
  diffTreeStates,
} from "../treeState/treeStateHelpers.ts";
import type { UndoRun } from "./undo.types.ts";
import { listParentFolders } from "./undoPathHelpers.ts";

/** Lists the paths of some changes. */
function _listPaths(changes: readonly TreeChange[]): string[] {
  return changes.map((change) => {
    return change.path;
  });
}

/**
 * Reads every file that the project had before or after the fix.
 *
 * A file of the fix can have the name of an older folder. An earlier undo may
 * have put that folder back, and a folder cannot be compared with a file, so
 * such a file is only found by the scan itself.
 */
async function _captureCurrentFiles(
  run: Readonly<UndoRun>,
): Promise<TreeState> {
  const { before, after } = run.pending;
  const oldFolders = new Set(
    before.files.flatMap((file) => {
      return listParentFolders(file.path);
    }),
  );
  const fixFiles = after.files.filter((file) => {
    return !oldFolders.has(file.path);
  });
  const current = await captureTreeState({
    scope: run.scope,
    retained: {
      files: [...before.files, ...fixFiles],
      absent: [...before.absent, ...after.absent],
    },
  });
  // A crash can leave these behind. They are removed before they are needed.
  const tempPaths = new Set(
    run.changes.map((change) => {
      return change.tempPath;
    }),
  );
  return {
    ...current,
    files: current.files.filter((file) => {
      return !tempPaths.has(file.path);
    }),
  };
}

/**
 * Requires that nobody changed a file since the fix ended.
 *
 * A path of the fix may also be as before it, because an earlier undo that was
 * interrupted, or a person, has already put it back.
 */
export async function checkProjectFiles(run: UndoRun): Promise<void> {
  const { before, after } = run.pending;
  const current = await _captureCurrentFiles(run);
  const unsettledPaths = new Set(
    _listPaths(diffTreeStates({ before, after: current })),
  );
  run.unsettledPaths = unsettledPaths;
  const fixPaths = new Set(
    run.changes.map((change) => {
      return change.path;
    }),
  );
  const outsideChanges = diffTreeStates({
    before: after,
    after: current,
  }).filter(({ path }) => {
    return !fixPaths.has(path) || unsettledPaths.has(path);
  });
  if (outsideChanges.length > 0) {
    throw new Error(
      `Files changed after the fix ended${formatChanges(outsideChanges)}`,
    );
  }
}

/** Requires exactly the files from before the fix. */
export async function checkRestoredFiles(run: UndoRun): Promise<void> {
  const { before } = run.pending;
  const differences = diffTreeStates({
    before,
    after: await captureTreeState({ scope: run.scope, retained: before }),
  });
  if (differences.length > 0) {
    run.unsettledPaths = new Set(_listPaths(differences));
    throw new Error(
      `After the undo, these files are not as they were before the fix${formatChanges(differences)}`,
    );
  }
}

/** Reads what the fix's own snapshot stores for each path. */
export async function loadSnapshotEntries(run: UndoRun): Promise<void> {
  const { scope, pending, io } = run;
  const { runDirectory } = await assertPrivateBaselineDirectoryChain({
    scope,
    sourceId: pending.guardRunId,
    io,
  });
  const manifest = await readCheckpointManifest(runDirectory);
  if (manifest.cwd !== scope.cwd) {
    throw new Error("The snapshot of the fix belongs to another folder.");
  }
  run.entryByPath = new Map(
    manifest.entries.flatMap((entry) => {
      return entry.status === "present" ? [[entry.path, entry] as const] : [];
    }),
  );
}

/** Reads one stored file, which must be exactly the version before the fix. */
async function _readStoredFile(
  options: Readonly<{ run: UndoRun; file: Readonly<TreeFile> }>,
): Promise<Buffer> {
  const { run, file } = options;
  const { io, snapshotDirectory } = run;
  const entry = run.entryByPath.get(file.path);
  if (entry === undefined) {
    throw new Error("it is not listed.");
  }
  const { mode, size, sha256 } = entry;
  if (!isDeepStrictEqual({ path: file.path, mode, size, sha256 }, file)) {
    throw new Error("another version is listed.");
  }
  const filesDirectory = join(snapshotDirectory, "files");
  await assertPrivateRealDirectory({
    directoryPath: filesDirectory,
    label: "files directory of the snapshot",
    io,
  });
  const stored = await readBoundedPrivateFile({
    filePath: join(filesDirectory, entry.id),
    label: "stored file",
    maxBytes: size,
    io,
  });
  if (stored.rawBytes.byteLength !== size || stored.sha256 !== sha256) {
    throw new Error("the stored file is damaged.");
  }
  return stored.rawBytes;
}

/**
 * Reads the version of a file from before the fix out of the snapshot.
 *
 * A version that cannot be used is forgotten, so that the manual steps do not
 * send a person to it.
 */
export async function readSnapshotFile(
  options: Readonly<{ run: UndoRun; file: Readonly<TreeFile> }>,
): Promise<Buffer> {
  const { run, file } = options;
  try {
    return await _readStoredFile(options);
  } catch (error: unknown) {
    run.entryByPath.delete(file.path);
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `The snapshot has no intact copy of ${file.path}: ${detail}`,
      { cause: error },
    );
  }
}

/** Requires an intact older version of every file that must be put back. */
export async function checkSnapshotFiles(run: UndoRun): Promise<void> {
  const problems: string[] = [];
  for (const { path, before } of run.changes) {
    if (!run.unsettledPaths.has(path)) {
      continue;
    }
    if (before !== undefined) {
      await readSnapshotFile({ run, file: before }).catch((error: unknown) => {
        problems.push(error instanceof Error ? error.message : String(error));
      });
    } else if (run.entryByPath.has(path)) {
      problems.push(`The snapshot lists ${path}, which the fix added.`);
    }
  }
  if (problems.length > 0) {
    throw new Error(problems.join(" "));
  }
}
