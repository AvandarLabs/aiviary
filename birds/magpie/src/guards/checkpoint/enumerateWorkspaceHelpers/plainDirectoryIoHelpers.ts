import type { OpenDirOptions } from "node:fs";
import type { lstat } from "node:fs/promises";
import { opendir } from "node:fs/promises";
import { areIdentitiesEqual } from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../safety/safety.types.ts";
import type {
  PlainDirectoryHandle,
  PlainOpenDirOptions,
  PlainWalkIo,
} from "../checkpoint.types.ts";
import { assertSafeParentChain } from "../fileCaptureHelpers.ts";
import { validateRelativePathSegments } from "./enumeratePathHelpers.ts";
import { decodeStrictUtf8Bytes } from "./gitSubprocessHelpers.ts";

/** Queued subdirectory awaiting traversal during a plain-folder walk. */
export type PlainDirectoryQueueItem = {
  relativeDirectory: string;
  depth: number;
  identity: FileIdentity;
};

/**
 * Calls Node's `opendir` with `"buffer"` encoding and normalizes EOF to
 * `undefined` at the Node boundary.
 *
 * Called by `enumerateDetailed` and plain-walk unit tests.
 */
export async function openPlainDirectory(
  directoryPath: string,
  options?: Readonly<PlainOpenDirOptions>,
): Promise<PlainDirectoryHandle> {
  // `@types/node` OpenDirOptions omits the documented `"buffer"` encoding mode.
  const directoryHandle = await opendir(
    directoryPath,
    options as OpenDirOptions | undefined,
  );
  return {
    path: directoryHandle.path,
    read: async () => {
      const entry = await directoryHandle.read();
      return entry ?? undefined;
    },
    close: () => {
      return directoryHandle.close();
    },
  };
}

/** Decodes a raw buffer-mode directory entry name strictly as UTF-8. */
function _decodeDirectoryEntryName(rawName: Buffer | string): string {
  if (!(rawName instanceof Uint8Array)) {
    throw new Error(
      "Plain directory entry must be decoded from raw UTF-8 bytes.",
    );
  }
  return decodeStrictUtf8Bytes(rawName);
}

/**
 * Reads sorted direct entry names of one directory within remaining budget.
 *
 * Called by `enumeratePlainWorkspace` on each queued subdirectory.
 */
export async function readSortedDirectoryEntries(
  options: Readonly<{
    absoluteDirectory: string;
    remainingEntryBudget: number;
    opendirFunction: PlainWalkIo["opendir"];
  }>,
): Promise<string[]> {
  const directoryHandle = await options.opendirFunction(
    options.absoluteDirectory,
    { encoding: "buffer" },
  );
  const entryNames: string[] = [];
  try {
    while (true) {
      const entry = await directoryHandle.read();
      if (entry === undefined) {
        break;
      }
      if (entryNames.length >= options.remainingEntryBudget) {
        throw new Error("Plain directory walk exceeded entry scan bound.");
      }
      entryNames.push(_decodeDirectoryEntryName(entry.name));
    }
  } finally {
    await directoryHandle.close();
  }
  entryNames.sort();
  return entryNames;
}

/**
 * Verifies a queued plain directory and parents stay real and unchanged.
 *
 * Called by `enumeratePlainWorkspace` before and after reading directory items.
 */
export async function assertQueuedPlainDirectoryIntact(
  options: Readonly<{
    workspace: WorkspaceScope;
    queueEntry: PlainDirectoryQueueItem;
    absoluteDirectory: string;
    lstatFunction: typeof lstat;
  }>,
): Promise<void> {
  const { workspace, queueEntry, absoluteDirectory, lstatFunction } = options;
  if (queueEntry.relativeDirectory !== "") {
    const segments = validateRelativePathSegments(queueEntry.relativeDirectory);
    await assertSafeParentChain({ workspace, segments, lstatFunction });
  }
  const liveStats = await lstatFunction(absoluteDirectory, { bigint: true });
  if (liveStats.isSymbolicLink() || !liveStats.isDirectory()) {
    throw new Error(
      "Queued workspace directory changed to a symlink or non-directory.",
    );
  }
  const liveIdentity: FileIdentity = {
    dev: liveStats.dev,
    ino: liveStats.ino,
  };
  if (!areIdentitiesEqual({ left: liveIdentity, right: queueEntry.identity })) {
    throw new Error("Queued workspace directory identity changed during walk.");
  }
}
