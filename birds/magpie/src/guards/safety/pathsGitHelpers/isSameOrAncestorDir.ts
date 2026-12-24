import { lstat } from "node:fs/promises";
import { sep } from "node:path";
import { makePrefixesFromNormalizedPath } from "./fsProbeHelpers.ts";

/** Checks whether `ancestorDir` equals `targetDir` or an ancestor of it. */
export async function isSameOrAncestorDir(
  options: Readonly<{ ancestorDir: string; targetDir: string }>,
): Promise<boolean> {
  const { ancestorDir, targetDir } = options;
  const prefix = ancestorDir.endsWith(sep)
    ? ancestorDir
    : `${ancestorDir}${sep}`;
  if (targetDir === ancestorDir || targetDir.startsWith(prefix)) {
    return true;
  }
  const ancestorStats = await lstat(ancestorDir, { bigint: true });
  const prefixes = makePrefixesFromNormalizedPath(targetDir).reverse();
  for (const candidate of prefixes) {
    try {
      const stats = await lstat(candidate, { bigint: true });
      if (stats.dev === ancestorStats.dev && stats.ino === ancestorStats.ino) {
        return true;
      }
    } catch {
      continue;
    }
  }
  return false;
}
