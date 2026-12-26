import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  MAX_CHECKPOINT_BYTES,
  type ManifestPresentEntry,
} from "../../guards/checkpoint/checkpoint.types.ts";
import { inspectRegularFileAndHash } from "../../guards/checkpoint/fileCaptureHelpers.ts";
import { readCheckpointManifest } from "../../guards/checkpoint/storageHelpers/manifestStorageHelpers.ts";
import { compareCodeUnits } from "../../guards/checkpoint/treeIdentity/treeIdentityHelpers.ts";
import { makeEffectiveLedgerIo } from "../../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import { escapeForDisplay } from "../../guards/safety/safetyConfirmHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { assertPrivateBaselineDirectoryChain } from "../../planning/baseline/baselineFileHelpers.ts";
import {
  PRIVATE_DIR_MODE,
  PRIVATE_FILE_MODE,
} from "../../privateRecords/privateRecords.constants.ts";
import { assertRecordDirectoryChain } from "../../privateRecords/recordDirectoryHelpers.ts";
import { createEffectiveRecordIo } from "../../privateRecords/recordPrimitivesHelpers.ts";
import { readSnapshotBlob } from "../evidence/readSnapshotBlob.ts";
import type { TreeChange } from "../records/delivery.types.ts";
import { createBuildRef } from "../store/storeHelpers.ts";
import {
  DIFF_SIDE_NAMES,
  compareDiffSides,
  type HunksResult,
} from "./reviewDiffGitHelpers.ts";

/** Private folder of a build. Its record has to allow this name. */
const _FOLDER_NAME = "review-diff";

/** Largest diff that a reviewer is sent, in UTF-8 bytes (64 KiB). */
export const MAX_REVIEW_DIFF_BYTES = 64 * 1024;

/** The changes of a build as text, and the files that it does not show. */
export type ReviewDiff = {
  text: string;
  includedPaths: string[];
  leftOut: Array<{ path: string; reason: string }>;
};

type CreateReviewDiffOptions = {
  scope: WorkspaceScope;
  buildId: string;
  /** Run of the starting run, whose snapshot holds the older files. */
  startGuardRunId: string;
  changes: readonly TreeChange[];
  maxBytes?: number;
};

/** The older files, and the private folder where two versions are compared. */
type DiffSource = {
  scope: WorkspaceScope;
  snapshotDirectory: string;
  entryByPath: ReadonlyMap<string, ManifestPresentEntry>;
  folder: string;
};

/** The modes of one changed file. A missing mode means no file. */
type FileModes = { before: string | undefined; after: string | undefined };

const _LEFT_OUT_REASONS: Readonly<
  Record<Exclude<HunksResult["kind"], "compared">, string>
> = {
  binary: "It is binary or not UTF-8 text.",
  "too-large": "The diff has no room left for it.",
  unavailable: "Git could not compare it.",
};

/** Opens the snapshot that the starting run took. */
async function _openStartSnapshot(
  options: Readonly<{ scope: WorkspaceScope; startGuardRunId: string }>,
): Promise<Pick<DiffSource, "snapshotDirectory" | "entryByPath">> {
  const { scope, startGuardRunId } = options;
  const { runDirectory } = await assertPrivateBaselineDirectoryChain({
    scope,
    sourceId: startGuardRunId,
    io: makeEffectiveLedgerIo(),
  });
  const manifest = await readCheckpointManifest(runDirectory);
  if (manifest.cwd !== scope.cwd) {
    throw new Error("The snapshot of the start belongs to another folder.");
  }
  return {
    snapshotDirectory: runDirectory,
    entryByPath: new Map(
      manifest.entries.flatMap((entry) => {
        return entry.status === "present" ? [[entry.path, entry] as const] : [];
      }),
    ),
  };
}

/** Lends a private folder of the build, and removes it with its files. */
async function _withDiffFolder<TResult>(
  options: Readonly<{
    scope: WorkspaceScope;
    buildId: string;
    use: (folder: string) => Promise<TResult>;
  }>,
): Promise<TResult> {
  const { recordDirectory } = await assertRecordDirectoryChain({
    ref: createBuildRef(options),
    io: createEffectiveRecordIo(),
  });
  const folder = join(recordDirectory, _FOLDER_NAME);
  // A crash can have left one behind.
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { mode: PRIVATE_DIR_MODE });
  try {
    return await options.use(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/** Writes the older version of a file, which is empty if there was none. */
async function _writeBefore(
  options: Readonly<{ source: DiffSource; change: Readonly<TreeChange> }>,
): Promise<string | undefined> {
  const { source, change } = options;
  const { snapshotDirectory, entryByPath, folder } = source;
  const entry = entryByPath.get(change.path);
  if ((entry === undefined) !== (change.change === "added")) {
    throw new Error("the snapshot of the start does not fit this change.");
  }
  const bytes =
    entry === undefined
      ? Buffer.alloc(0)
      : await readSnapshotBlob({
          snapshotDirectory,
          entry,
          io: makeEffectiveLedgerIo(),
        });
  await writeFile(join(folder, DIFF_SIDE_NAMES.before), bytes, {
    mode: PRIVATE_FILE_MODE,
  });
  return entry?.mode;
}

/** Copies the current version of a file without following a link. */
async function _writeAfter(
  options: Readonly<{ source: DiffSource; change: Readonly<TreeChange> }>,
): Promise<string | undefined> {
  const { source, change } = options;
  const destinationHandle = await open(
    join(source.folder, DIFF_SIDE_NAMES.after),
    "w",
    PRIVATE_FILE_MODE,
  );
  try {
    if (change.change === "deleted") {
      return undefined;
    }
    const { mode } = await inspectRegularFileAndHash({
      workspace: source.scope,
      relativePath: change.path,
      remainingBytes: MAX_CHECKPOINT_BYTES,
      destinationHandle,
    });
    return mode;
  } finally {
    await destinationHandle.close();
  }
}

/** Writes both versions of a file, and names the file in every error. */
async function _writeSides(
  options: Readonly<{ source: DiffSource; change: Readonly<TreeChange> }>,
): Promise<FileModes> {
  try {
    const before = await _writeBefore(options);
    return { before, after: await _writeAfter(options) };
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Magpie could not read ${options.change.path} for the review: ${detail}`,
      { cause: error },
    );
  }
}

/** Lists the header lines that say how the file's mode changed. */
function _formatModeLines(modes: Readonly<FileModes>): string[] {
  const { before, after } = modes;
  if (before === undefined) {
    return [`new file mode 10${after}`];
  }
  if (after === undefined) {
    return [`deleted file mode 10${before}`];
  }
  return before === after
    ? []
    : [`old mode 10${before}`, `new mode 10${after}`];
}

/** Formats one file's part of the diff under its path in the project. */
function _formatFileDiff(
  options: Readonly<{ path: string; modes: FileModes; hunks: string }>,
): string {
  const { modes, hunks } = options;
  const path = escapeForDisplay(options.path);
  const sideLines =
    hunks === ""
      ? []
      : [
          `--- ${modes.before === undefined ? "/dev/null" : `a/${path}`}`,
          `+++ ${modes.after === undefined ? "/dev/null" : `b/${path}`}`,
        ];
  const headerLines = [
    `diff --git a/${path} b/${path}`,
    ..._formatModeLines(modes),
    ...sideLines,
  ];
  return `${headerLines.join("\n")}\n${hunks}`;
}

/** Compares one file, and says so if it does not fit into `maxBytes`. */
async function _compareFile(
  options: Readonly<{
    source: DiffSource;
    change: Readonly<TreeChange>;
    maxBytes: number;
  }>,
): Promise<{ text: string } | { kind: keyof typeof _LEFT_OUT_REASONS }> {
  const { source, change, maxBytes } = options;
  const modes = await _writeSides(options);
  const result = await compareDiffSides({ folder: source.folder, maxBytes });
  if (result.kind !== "compared") {
    return { kind: result.kind };
  }
  const { path } = change;
  const text = _formatFileDiff({ path, modes, hunks: result.hunks });
  return Buffer.byteLength(text, "utf8") <= maxBytes
    ? { text }
    : { kind: "too-large" };
}

/** Adds one file after another until the next one does not fit. */
async function _joinFileDiffs(
  options: Readonly<{
    source: DiffSource;
    changes: readonly TreeChange[];
    maxBytes: number;
  }>,
): Promise<ReviewDiff> {
  const { source, changes, maxBytes } = options;
  const diff: ReviewDiff = { text: "", includedPaths: [], leftOut: [] };
  let endReason: string | undefined;
  for (const change of changes) {
    const { path } = change;
    if (endReason !== undefined) {
      diff.leftOut.push({ path, reason: endReason });
      continue;
    }
    const result = await _compareFile({
      source,
      change,
      maxBytes: maxBytes - Buffer.byteLength(diff.text, "utf8"),
    });
    if ("text" in result) {
      diff.text += result.text;
      diff.includedPaths.push(path);
      continue;
    }
    const reason = _LEFT_OUT_REASONS[result.kind];
    diff.leftOut.push({ path, reason });
    endReason = result.kind === "binary" ? undefined : reason;
  }
  return diff;
}

/**
 * Builds the diff between the start of a build and its current files.
 *
 * It compares verified copies, never the project's own files, so no filter or
 * setting of the project runs. The diff holds whole files in path order and
 * ends before the first that would pass `maxBytes`. Files that it cannot show
 * are in `leftOut` with a reason. A damaged snapshot or a file that is no longer
 * a plain file throws, because a review of other files would prove nothing.
 */
export async function createReviewDiff(
  options: Readonly<CreateReviewDiffOptions>,
): Promise<ReviewDiff> {
  const { scope, buildId, maxBytes = MAX_REVIEW_DIFF_BYTES } = options;
  const snapshot = await _openStartSnapshot(options);
  const changes = [...options.changes].sort((left, right) => {
    return compareCodeUnits(left.path, right.path);
  });
  return _withDiffFolder({
    scope,
    buildId,
    use: (folder) => {
      return _joinFileDiffs({
        source: { scope, ...snapshot, folder },
        changes,
        maxBytes,
      });
    },
  });
}
