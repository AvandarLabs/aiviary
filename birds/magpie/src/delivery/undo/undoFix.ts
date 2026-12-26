import { dirname, join, posix } from "node:path";
import { sanitizeReasonText } from "../../guards/evidence/completion/completionHelpers.ts";
import { escapeForDisplay } from "../../guards/safety/safetyConfirmHelpers.ts";
import { createEffectiveRecordIo } from "../../privateRecords/recordPrimitivesHelpers.ts";
import type { PendingUndo, TreeFile } from "../records/delivery.types.ts";
import {
  diffTreeStates,
  listComparedFiles,
} from "../treeState/treeStateHelpers.ts";
import type {
  UndoChange,
  UndoFixOptions,
  UndoResult,
  UndoRun,
} from "./undo.types.ts";
import {
  checkOmittedFiles,
  checkProjectFiles,
  checkRestoredFiles,
  checkSnapshotFiles,
  loadSnapshotEntries,
  readSnapshotFile,
} from "./undoCheckHelpers.ts";
import { copyFixVersions, findCopiedVersions } from "./undoCopyHelpers.ts";
import { isIgnoreFile, wasIgnoredBeforeFix } from "./undoPathHelpers.ts";
import { restoreFiles } from "./undoRestoreHelpers.ts";

/**
 * Adds the files that the fix ignored to those that it left.
 *
 * An undo compares the files with `after` too. It must then see an edit of a file
 * that the fix changed and had Git ignore.
 */
function _createComparedUndo(pending: Readonly<PendingUndo>): PendingUndo {
  const { before, after } = pending;
  return {
    ...pending,
    after: {
      files: listComparedFiles({ before, after }),
      absent: after.absent,
    },
  };
}

/** Lists what the fix changed, with both versions of each file. */
function _createChanges(options: Readonly<UndoFixOptions>): UndoChange[] {
  const { buildId, pending } = options;
  const { before, after, findingId } = pending;
  const findFile = (
    files: readonly TreeFile[],
    path: string,
  ): TreeFile | undefined => {
    return files.find((file) => {
      return file.path === path;
    });
  };
  return diffTreeStates({ before, after }).map(({ path }, index) => {
    const tempName = `.magpie-undo-${buildId}-${findingId}-${index}.tmp`;
    return {
      path,
      before: findFile(before.files, path),
      after: findFile(after.files, path),
      tempPath: posix.join(dirname(path), tempName),
    };
  });
}

/** Creates an undo that has not checked or changed anything yet. */
function _createUndoRun(options: Readonly<UndoFixOptions>): UndoRun {
  const { scope, buildId, io } = options;
  const { birdHome } = scope;
  const pending = _createComparedUndo(options.pending);
  const changes = _createChanges({ ...options, pending });
  return {
    scope,
    buildId,
    pending,
    io: createEffectiveRecordIo(io),
    changes,
    snapshotDirectory: join(birdHome, "guards", `run-${pending.guardRunId}`),
    copiesDirectory: join(
      birdHome,
      "builds",
      buildId,
      "undone",
      pending.findingId,
    ),
    unsettledPaths: new Set(
      changes.map((change) => {
        return change.path;
      }),
    ),
    missingPaths: new Set(),
    entryByPath: new Map(),
    omissionsBefore: {},
    hasOmissionChanges: false,
    copiedPaths: new Set(),
    hasCopyList: false,
  };
}

/** Says what to do with a path that the snapshot does not hold. */
function _describeUnknownPath(
  options: Readonly<{ run: Readonly<UndoRun>; path: string }>,
): string {
  const { run, path } = options;
  const name = escapeForDisplay(path);
  if (run.missingPaths.has(path)) {
    return `Put back ${name}. It was a link or something else that snapshots leave out.`;
  }
  if (wasIgnoredBeforeFix({ run, path })) {
    return `Leave ${name} in the project, because it was there before the fix. Git ignored it then, so put back the ignore rule that hid it. That rule can be in a .gitignore that was ignored itself.`;
  }
  if (run.hasOmissionChanges) {
    return `Move ${name} out of the project if the fix added it. If it was a link before the fix, put that link back.`;
  }
  const hasNewIgnoreRules = run.changes.some((change) => {
    return isIgnoreFile(change.path);
  });
  return hasNewIgnoreRules
    ? `Move ${name} out of the project if the fix added it. The fix also changed ignore rules, so the file may have been there before.`
    : `Move ${name} out of the project, because it was not there before the fix.`;
}

/** Says how a person gives one path the state from before the fix. */
function _describeManualRestore(
  options: Readonly<{ run: Readonly<UndoRun>; path: string }>,
): string {
  const { run, path } = options;
  const name = escapeForDisplay(path);
  const file = run.pending.before.files.find((candidate) => {
    return candidate.path === path;
  });
  if (file === undefined) {
    return _describeUnknownPath({ run, path });
  }
  const entry = run.entryByPath.get(path);
  return entry === undefined || entry.sha256 !== file.sha256
    ? `Put back ${name} with mode ${file.mode}. The snapshot has no intact copy of it. The SHA-256 of the right content is ${file.sha256}.`
    : `Put back ${name} with mode ${file.mode} from ${escapeForDisplay(join(run.snapshotDirectory, "files", entry.id))}.`;
}

/** Says which versions that the fix left are safe in private storage. */
function _describeCopies(run: Readonly<UndoRun>): string[] {
  const { copiesDirectory, copiedPaths, hasCopyList } = run;
  const versions = run.changes.flatMap(({ after }) => {
    return after === undefined ? [] : [after];
  });
  const copies = versions.filter((file) => {
    return copiedPaths.has(file.path);
  });
  const directory = escapeForDisplay(join(copiesDirectory, "files"));
  if (versions.length === 0) {
    return [];
  }
  if (copies.length === 0) {
    return [
      "The files as the fix left them were not copied. Save those that you want to keep too.",
    ];
  }
  if (copies.length === versions.length && hasCopyList) {
    return [
      `The files as the fix left them are in ${directory}. Their modes are in files.json beside that folder.`,
    ];
  }
  const names = copies.map(({ path, mode }) => {
    return `${escapeForDisplay(path)} (mode ${mode})`;
  });
  return [
    `Only these files are as the fix left them in ${directory}: ${names.join(", ")}. Save any others that you want to keep too.`,
  ];
}

/** Lists the steps with which a person can finish the undo. */
function _buildManualSteps(run: Readonly<UndoRun>): string[] {
  const { snapshotDirectory } = run;
  return [
    "First save your own version of every file below that you edited, because the next steps replace it.",
    `The snapshot from before the fix is in ${escapeForDisplay(snapshotDirectory)}.`,
    ..._describeCopies(run),
    ...Array.from(run.unsettledPaths, (path) => {
      return _describeManualRestore({ run, path });
    }),
  ];
}

/**
 * Reads the snapshot again, so that the manual steps name only intact files.
 *
 * Those steps can also name a file that the fix never changed. Whatever cannot
 * be read is missing from `entryByPath` afterwards.
 */
async function _findIntactFiles(run: UndoRun): Promise<void> {
  const ignoreError = (): undefined => {
    return undefined;
  };
  run.entryByPath = new Map();
  await loadSnapshotEntries(run).catch(ignoreError);
  for (const file of run.pending.before.files) {
    if (run.unsettledPaths.has(file.path)) {
      await readSnapshotFile({ run, file }).catch(ignoreError);
    }
  }
}

/** Checks everything, copies the fix's versions, and restores the older ones. */
async function _undo(run: UndoRun): Promise<void> {
  await checkProjectFiles(run);
  // A person who put every file back needs no intact snapshot any more.
  if (run.unsettledPaths.size > 0) {
    await loadSnapshotEntries(run);
    await checkOmittedFiles(run);
    await checkSnapshotFiles(run);
  }
  const pinnedByPath = await copyFixVersions(run);
  await restoreFiles({ run, pinnedByPath });
  await checkRestoredFiles(run);
}

/**
 * Puts back the files that a rejected fix changed.
 *
 * It starts only if nobody touched a file since the fix ended and the fix's own
 * snapshot is intact. The versions that the fix left are copied to private
 * storage before the first file changes. Every file is checked again directly
 * before it is replaced, so an edit by someone else ends the undo.
 *
 * It never throws. After an interruption or a failure the same call can be
 * repeated: files that are already as before the fix are left alone. After it
 * succeeds, `pending.before` describes the project, and the caller must save it
 * as `savedTree` when it clears `pendingUndo`.
 */
export async function undoFix(
  options: Readonly<UndoFixOptions>,
): Promise<UndoResult> {
  const run = _createUndoRun(options);
  try {
    await _undo(run);
    return { ok: true, copiesDirectory: run.copiesDirectory };
  } catch (error: unknown) {
    await _findIntactFiles(run);
    await findCopiedVersions(run);
    return {
      ok: false,
      reason: sanitizeReasonText({
        rawReason: error instanceof Error ? error.message : String(error),
        fallback: "Unknown error.",
      }),
      manualSteps: _buildManualSteps(run),
    };
  }
}
