import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { access, constants, lstat, readlink } from "node:fs/promises";
import { join } from "node:path";
import {
  createIncompleteListingError,
  isMissingPathError,
  readGitText,
} from "./gitCommandHelpers.ts";
import type { GitReadOptions } from "./gitCommandHelpers.ts";

/** Keeps the arguments of one command below the limit of every system. */
const _HASH_BATCH_SIZE = 100;
const _HASH_TIMEOUT_MS = 60_000;

const _SUBMODULE_MODE = "160000";
const _LINK_MODE = "120000";
const _EXECUTABLE_MODE = "100755";

/** One entry of `git ls-files -v --stage`. */
const _INDEX_ENTRY_PATTERN =
  /^(?<tag>[A-Za-z]) (?<mode>[0-7]{6}) (?<objectId>[0-9a-f]+) [0-3]\t(?<path>.+)$/s;

type RepositoryOptions = Omit<GitReadOptions, "scope">;

/** A file as Git stored it, to compare with the one on the disk. */
export type StoredFile = {
  /** Path relative to the repository root. */
  path: string;
  mode: string;
  objectId: string;
  /** Whether it is left out of a sparse checkout, so that it may be missing. */
  isOptional: boolean;
};

/** `unknown` means that only the content is left to compare. */
type StoredFileState = "same" | "changed" | "unknown";

/** The bytes to hash: those of the file, or what `git add` makes of them. */
type HashedContent = "raw" | "converted";

/**
 * Reads one index entry, or returns nothing if `git status` reports the file.
 *
 * The tag is `S` for `--skip-worktree`, and in lower case for
 * `--assume-unchanged`.
 */
function _parseHiddenFile(entry: string): StoredFile[] {
  const { tag, mode, objectId, path } =
    _INDEX_ENTRY_PATTERN.exec(entry)?.groups ?? {};
  if (
    tag === undefined ||
    mode === undefined ||
    objectId === undefined ||
    path === undefined
  ) {
    throw new Error("Git ls-files printed an unknown line.");
  }
  const isOptional = tag.toUpperCase() === "S";
  return isOptional || tag !== tag.toUpperCase()
    ? [{ path, mode, objectId, isOptional }]
    : [];
}

/** Looks up a path without following a link, or returns `undefined`. */
async function _lookUp(
  options: Readonly<{ topLevel: string; path: string }>,
): Promise<Stats | undefined> {
  const { topLevel, path } = options;
  try {
    return await lstat(join(topLevel, path));
  } catch (error: unknown) {
    if (isMissingPathError(error)) {
      return undefined;
    }
    throw createIncompleteListingError({
      topLevel,
      warningLine: error instanceof Error ? error.message : path,
      cause: error,
    });
  }
}

/** Compares a link with the target that Git stored as its content. */
async function _hasSameTarget(
  options: Readonly<{ absolutePath: string; objectId: string }>,
): Promise<boolean> {
  const { absolutePath, objectId } = options;
  const target = await readlink(absolutePath, { encoding: "buffer" });
  const algorithm = objectId.length === 40 ? "sha1" : "sha256";
  const targetId = createHash(algorithm)
    .update(`blob ${target.length}\0`)
    .update(target)
    .digest("hex");
  return targetId === objectId;
}

/** Compares everything about a stored file except the content. */
async function _compareStoredFile(
  options: Readonly<{
    topLevel: string;
    file: StoredFile;
    areModesTracked: boolean;
  }>,
): Promise<StoredFileState> {
  const { topLevel, file, areModesTracked } = options;
  const absolutePath = join(topLevel, file.path);
  const stats = await _lookUp({ topLevel, path: file.path });
  if (stats === undefined) {
    return file.isOptional ? "same" : "changed";
  }
  if (file.mode === _SUBMODULE_MODE) {
    const gitPath = join(file.path, ".git");
    const isUnused =
      stats.isDirectory() &&
      (await _lookUp({ topLevel, path: gitPath })) === undefined;
    return isUnused ? "same" : "changed";
  }
  if (file.mode === _LINK_MODE) {
    const isSame =
      stats.isSymbolicLink() &&
      (await _hasSameTarget({ absolutePath, objectId: file.objectId }));
    return isSame ? "same" : "changed";
  }
  const isExecutable = (stats.mode & constants.S_IXUSR) !== 0;
  if (
    !stats.isFile() ||
    (areModesTracked && isExecutable !== (file.mode === _EXECUTABLE_MODE))
  ) {
    return "changed";
  }
  return access(absolutePath, constants.R_OK).then(
    () => {
      return "unknown";
    },
    () => {
      return "changed";
    },
  );
}

/** Returns the object ID that Git would give to each file, in order. */
async function _hashFiles(
  options: Readonly<
    RepositoryOptions & { paths: readonly string[]; content: HashedContent }
  >,
): Promise<string[]> {
  const { topLevel, gitEnv, personEnv, paths, content } = options;
  const filterArguments = content === "raw" ? ["--no-filters"] : [];
  try {
    const text = await readGitText({
      topLevel,
      gitEnv,
      personEnv,
      gitArguments: ["hash-object", ...filterArguments, "--", ...paths],
      timeoutMs: _HASH_TIMEOUT_MS,
    });
    return text?.split("\n") ?? [];
  } catch (error: unknown) {
    const stderr =
      error instanceof Error && "stderr" in error ? String(error.stderr) : "";
    const reason = stderr.trim().split("\n").at(-1) || "it did not finish";
    throw new Error(
      `Git could not compare the files in the repository ${topLevel}: ${reason}`,
      { cause: error },
    );
  }
}

/** Finds the files whose hash differs from the one in the index. */
async function _findMismatches(
  options: Readonly<
    RepositoryOptions & {
      files: readonly StoredFile[];
      content: HashedContent;
    }
  >,
): Promise<StoredFile[]> {
  const { topLevel, gitEnv, personEnv, files, content } = options;
  const mismatches: StoredFile[] = [];
  for (let start = 0; start < files.length; start += _HASH_BATCH_SIZE) {
    const batch = files.slice(start, start + _HASH_BATCH_SIZE);
    const paths = batch.map((file) => {
      return file.path;
    });
    const objectIds = await _hashFiles({
      topLevel,
      gitEnv,
      personEnv,
      paths,
      content,
    });
    mismatches.push(
      ...batch.filter((file, index) => {
        return objectIds[index] !== file.objectId;
      }),
    );
  }
  return mismatches;
}

/**
 * Finds the files whose content differs from the stored one.
 *
 * A file with the same bytes is unedited, even if Git would convert them now.
 * Git keeps CRLF, for example, in a file that was committed with it. The others
 * are compared again after the conversion of line endings and clean filters.
 */
async function _findEditedFiles(
  options: Readonly<RepositoryOptions & { files: readonly StoredFile[] }>,
): Promise<StoredFile[]> {
  const files = await _findMismatches({ ...options, content: "raw" });
  return _findMismatches({ ...options, files, content: "converted" });
}

/**
 * Lists the files that a commit would store differently.
 *
 * It compares type, mode, and content, not the sizes and times that let
 * `git status` report a file whose content is the same.
 */
export async function listEditedFiles(
  options: Readonly<RepositoryOptions & { files: readonly StoredFile[] }>,
): Promise<StoredFile[]> {
  const { topLevel, gitEnv, personEnv, files } = options;
  if (files.length === 0) {
    return [];
  }
  const fileModeSetting = await readGitText({
    topLevel,
    gitEnv,
    personEnv,
    gitArguments: ["config", "--type=bool", "core.fileMode"],
  });
  const areModesTracked = fileModeSetting !== "false";
  const states = await Promise.all(
    files.map((file) => {
      return _compareStoredFile({ topLevel, file, areModesTracked });
    }),
  );
  const editedFiles = await _findEditedFiles({
    topLevel,
    gitEnv,
    personEnv,
    files: files.filter((_file, index) => {
      return states[index] === "unknown";
    }),
  });
  const changedFiles = files.filter((_file, index) => {
    return states[index] === "changed";
  });
  return [...changedFiles, ...editedFiles];
}

/**
 * Lists changed files that Git is told to hide, relative to the repository root.
 *
 * `git status` says nothing about a file marked `--assume-unchanged` or
 * `--skip-worktree`, yet a commit can still include it. A hidden submodule is
 * listed whenever it is checked out, without looking for changes in it.
 */
export async function listHiddenChanges(
  options: Readonly<RepositoryOptions & { indexEntries: readonly string[] }>,
): Promise<string[]> {
  const editedFiles = await listEditedFiles({
    ...options,
    files: options.indexEntries.flatMap(_parseHiddenFile),
  });
  return editedFiles.map((file) => {
    return file.path;
  });
}
