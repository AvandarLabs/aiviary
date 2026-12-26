import type { BigIntStats } from "node:fs";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { validateRelativePathSegments } from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { getErrnoCodeFromError } from "../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import { areIdentitiesEqual } from "../../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity } from "../../guards/safety/safety.types.ts";
import type { PinnedStats, UndoChange, UndoRun } from "./undo.types.ts";

/**
 * Reads a path without following a link, or `undefined` if nothing is there.
 */
export async function lstatIfPresent(
  options: Readonly<{ run: Pick<UndoRun, "io">; filePath: string }>,
): Promise<BigIntStats | undefined> {
  try {
    return await options.run.io.lstat(options.filePath, { bigint: true });
  } catch (error: unknown) {
    const code = getErrnoCodeFromError(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return undefined;
    }
    throw error;
  }
}

/** Lists the folders above a relative path, from the outermost one. */
export function listParentFolders(path: string): string[] {
  const names = validateRelativePathSegments(path).slice(0, -1);
  return names.map((_name, index) => {
    return names.slice(0, index + 1).join("/");
  });
}

/** Returns whether a path holds Git's ignore rules. */
export function isIgnoreFile(path: string): boolean {
  return basename(path).toLowerCase() === ".gitignore";
}

/**
 * Returns whether Git ignored a file before the fix that an older scan listed.
 *
 * It was there before the fix, so the undo must never remove it.
 */
export function wasIgnoredBeforeFix(
  options: Readonly<{ run: Readonly<UndoRun>; path: string }>,
): boolean {
  const { ignored = [] } = options.run.pending.before;
  return ignored.some((file) => {
    return file.path === options.path;
  });
}

/**
 * Reads which folders lead to a path, starting with the project folder.
 *
 * Returns `undefined` if one is missing or is a file by now. Refuses a link and
 * a project folder that was replaced.
 */
export async function readParentIdentities(
  options: Readonly<{ run: UndoRun; path: string }>,
): Promise<FileIdentity[] | undefined> {
  const { run, path } = options;
  const { cwd, cwdIdentity } = run.scope;
  const identities: FileIdentity[] = [];
  for (const folder of ["", ...listParentFolders(path)]) {
    const stats = await lstatIfPresent({ run, filePath: join(cwd, folder) });
    if (stats === undefined || stats.isFile()) {
      return undefined;
    }
    if (!stats.isDirectory()) {
      throw new Error(`${folder} is not a real folder any more.`);
    }
    identities.push({ dev: stats.dev, ino: stats.ino });
  }
  const [projectIdentity] = identities;
  if (
    projectIdentity === undefined ||
    !areIdentitiesEqual({ left: projectIdentity, right: cwdIdentity })
  ) {
    throw new Error("The project folder was replaced during the undo.");
  }
  return identities;
}

/** Refuses a path whose folders are no longer the ones that were read. */
export async function assertParentsUnchanged(
  options: Readonly<{
    run: UndoRun;
    path: string;
    parents: readonly FileIdentity[];
  }>,
): Promise<void> {
  const { run, path, parents } = options;
  const currentParents = await readParentIdentities({ run, path });
  if (!isDeepStrictEqual(currentParents, parents)) {
    throw new Error(`The folder of ${path} was replaced during the undo.`);
  }
}

/**
 * Keeps what shows that a file was touched.
 *
 * Every write, mode change, and new link moves `ctimeNs`, which no program can
 * set back.
 */
export function pickPinnedStats(stats: Readonly<BigIntStats>): PinnedStats {
  const { dev, ino, size, mode, nlink, mtimeNs, ctimeNs } = stats;
  return { dev, ino, size, mode, nlink, mtimeNs, ctimeNs };
}

/**
 * Refuses a path that is no longer as the fix left it.
 *
 * Call it directly before the path is replaced or removed. `pinned` is missing
 * for a file that the fix deleted, where nothing may be by now.
 */
export async function assertTargetUntouched(
  options: Readonly<{
    run: UndoRun;
    change: Readonly<UndoChange>;
    pinned: PinnedStats | undefined;
  }>,
): Promise<void> {
  const { run, change, pinned } = options;
  const { path, after } = change;
  const stats = await lstatIfPresent({
    run,
    filePath: join(run.scope.cwd, path),
  });
  const currentStats = stats && pickPinnedStats(stats);
  const isExpected =
    after === undefined || pinned !== undefined
      ? isDeepStrictEqual(currentStats, pinned)
      : false;
  if (!isExpected) {
    throw new Error(`${path} changed during the undo.`);
  }
}
