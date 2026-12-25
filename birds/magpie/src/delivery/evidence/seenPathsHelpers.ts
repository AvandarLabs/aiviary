import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  MAX_CHECKPOINT_FILES,
  type Checkpoint,
} from "../../guards/checkpoint/checkpoint.types.ts";
import {
  readBoundedPrivateFile,
  type EffectiveLedgerIo,
} from "../../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import { getErrnoCodeFromError } from "../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import { decodeStrictJsonObject } from "../../planning/sharedHelpers/jsonObjectHelpers.ts";

/** Name of the file in a run's private folder that lists what it scanned. */
export const SEEN_PATHS_FILE_NAME = "seen-paths.json";

const _MAX_SEEN_PATHS_BYTES = 16 * 1024 * 1024;

const _SEEN_PATHS_SCHEMA = z.strictObject({
  version: z.literal(1),
  paths: z.array(z.string()).max(MAX_CHECKPOINT_FILES),
});

/**
 * Saves every path that a run's scans saw, in its private folder.
 *
 * Called by the build child after a step. Its digests also cover files that
 * are gone or that Git ignores by now, and the parent could not know those.
 */
export async function saveSeenPaths(
  checkpoint: Readonly<Pick<Checkpoint, "directory" | "tree">>,
): Promise<void> {
  const list = { version: 1, paths: checkpoint.tree.getSeenPaths() };
  await writeFile(
    join(checkpoint.directory, SEEN_PATHS_FILE_NAME),
    `${JSON.stringify(list)}\n`,
    { flag: "wx", mode: 0o600 },
  );
}

/**
 * Reads the paths that the child saved, or none if it saved no list.
 *
 * They only add paths for the parent to look up itself. A wrong or missing
 * list can therefore make unchanged files look changed, but never the reverse.
 */
export async function readSeenPaths(
  options: Readonly<{ runDirectory: string; io: EffectiveLedgerIo }>,
): Promise<string[]> {
  const label = "list of paths that the step saw";
  try {
    const { rawBytes } = await readBoundedPrivateFile({
      filePath: join(options.runDirectory, SEEN_PATHS_FILE_NAME),
      label,
      maxBytes: _MAX_SEEN_PATHS_BYTES,
      io: options.io,
    });
    return _SEEN_PATHS_SCHEMA.parse(
      decodeStrictJsonObject({
        rawBytes,
        label,
        maxBytes: _MAX_SEEN_PATHS_BYTES,
      }),
    ).paths;
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return [];
    }
    throw error;
  }
}
