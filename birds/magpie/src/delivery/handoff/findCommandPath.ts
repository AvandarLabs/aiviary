import { access, constants, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";

/** Checks that a path is a file that this person may run. */
async function _isRunnableFile(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

/**
 * Finds a command on `PATH` without running it.
 *
 * Relative folders on `PATH` are skipped, because they could name a file that
 * the build itself wrote.
 */
export async function findCommandPath(
  options: Readonly<{ command: string; searchPath: string | undefined }>,
): Promise<string | undefined> {
  const { command, searchPath = "" } = options;
  const candidates = searchPath
    .split(delimiter)
    .filter(isAbsolute)
    .map((folder) => {
      return join(folder, command);
    });
  const areRunnable = await Promise.all(candidates.map(_isRunnableFile));
  return candidates[areRunnable.indexOf(true)];
}
