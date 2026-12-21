import type { OpenDirOptions } from "node:fs";
import { opendir } from "node:fs/promises";
import { join } from "node:path";
import { decodeStrictUtf8Bytes } from "../pathsGitHelpers/fsProbeHelpers.ts";
import { inspectGitAdminRoot } from "../pathsGitHelpers/pathsGitHelpers.ts";
import { isProtectedComponent } from "./pathLexicalHelpers.ts";

const _MAX_DESCENDANT_SCAN = 10_000;

/** Options accepted by raw-byte `opendir` calls during descendant scans. */
export type DescendantOpenDirOptions = {
  encoding?: BufferEncoding | "buffer";
  bufferSize?: number;
  recursive?: boolean;
};

/** Minimal directory entry returned by raw-byte `opendir` handles. */
export type DescendantDirectoryEntry = {
  name: Buffer | string;
  isDirectory: () => boolean;
  isSymbolicLink: () => boolean;
};

/** Directory handle returning raw-byte `Dirent` entries for scans. */
export type DescendantDirectoryHandle = {
  read: () => Promise<DescendantDirectoryEntry | undefined>;
  close: () => Promise<void>;
};

/** Injectable directory-open primitive for descendant scan tests. */
export type DescendantScanIo = {
  opendir: (
    directoryPath: string,
    options?: Readonly<DescendantOpenDirOptions>,
  ) => Promise<DescendantDirectoryHandle>;
};

/** Result of bounded read-only descendant scan for protected entries. */
export type ProtectedDescendantResult =
  | { status: "complete" }
  | { status: "protected"; protectedName: string }
  | { status: "indeterminate"; reason: string };

/** Options for bounded read-only descendant scans under a directory. */
export type FindProtectedDescendantOptions = {
  dirPath: string;
  isCaseInsensitive: boolean;
  maxEntries?: number;
  io?: Partial<DescendantScanIo>;
  gitEnv?: Record<string, string>;
};

type ScanDirectoryEntriesOptions = {
  currentDir: string;
  isCaseInsensitive: boolean;
  queue: string[];
  remainingBudget: number;
  opendirFunction: DescendantScanIo["opendir"];
  gitEnv: Record<string, string> | undefined;
};

type ScanDirectoryEntriesResult =
  | { status: "complete"; scanned: number }
  | { status: "protected"; scanned: number; protectedName: string }
  | { status: "indeterminate"; scanned: number; reason: string };

/** Calls Node's `opendir` while normalizing end-of-stream `null` to `undefined`. */
async function _openDescendantDirectory(
  directoryPath: string,
  options?: Readonly<DescendantOpenDirOptions>,
): Promise<DescendantDirectoryHandle> {
  // `@types/node` omits `"buffer"` from `OpenDirOptions.encoding` even though Node supports it at runtime.
  const handle = await opendir(
    directoryPath,
    options as OpenDirOptions | undefined,
  );
  return {
    read: async (): Promise<DescendantDirectoryEntry | undefined> => {
      const entry = await handle.read();
      return entry ?? undefined;
    },
    close: (): Promise<void> => {
      return handle.close();
    },
  };
}

/** Decodes a raw buffer-mode directory entry name strictly as UTF-8. */
function _decodeDescendantEntryName(
  rawName: Buffer | string,
): { ok: true; value: string } | { ok: false; reason: string } {
  if (!(rawName instanceof Uint8Array)) {
    return {
      ok: false,
      reason: "Directory entry name must be decoded from raw UTF-8 bytes.",
    };
  }
  try {
    const decodedName = decodeStrictUtf8Bytes(rawName);
    if (
      decodedName === "" ||
      decodedName === "." ||
      decodedName === ".." ||
      decodedName.includes("\0") ||
      decodedName.includes("/")
    ) {
      return {
        ok: false,
        reason: "Directory entry name is not representable safely.",
      };
    }
    return { ok: true, value: decodedName };
  } catch {
    return {
      ok: false,
      reason: "Directory contains an entry name with invalid UTF-8 encoding.",
    };
  }
}

/** Inspects a subdirectory for nested Git admin roots before queuing. */
async function _enqueueSubdirectoryIfSafe(
  options: Readonly<{
    childPath: string;
    entryName: string;
    scanned: number;
    queue: string[];
    gitEnv: Record<string, string> | undefined;
  }>,
): Promise<ScanDirectoryEntriesResult | undefined> {
  const { childPath, entryName, scanned, queue, gitEnv } = options;
  const gitAdmin = await inspectGitAdminRoot(childPath, gitEnv);
  if (gitAdmin.status === "inside") {
    return { status: "protected", scanned, protectedName: entryName };
  }
  if (gitAdmin.status === "indeterminate") {
    return { status: "indeterminate", scanned, reason: gitAdmin.reason };
  }
  queue.push(childPath);
  return undefined;
}

/** Reads up to `remainingBudget` entries from an already open directory. */
async function _readOpenDirectoryWithinBudget(
  options: Readonly<{
    dir: DescendantDirectoryHandle;
    scan: ScanDirectoryEntriesOptions;
  }>,
): Promise<ScanDirectoryEntriesResult> {
  const { dir, scan } = options;
  let scanned = 0;
  while (scanned < scan.remainingBudget) {
    const entry = await dir.read();
    if (entry === undefined) {
      return { status: "complete", scanned };
    }
    scanned += 1;
    const decoded = _decodeDescendantEntryName(entry.name);
    if (!decoded.ok) {
      return { status: "indeterminate", scanned, reason: decoded.reason };
    }
    if (
      isProtectedComponent({
        component: decoded.value,
        isCaseInsensitive: scan.isCaseInsensitive,
      })
    ) {
      return { status: "protected", scanned, protectedName: decoded.value };
    }
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      const subdirResult = await _enqueueSubdirectoryIfSafe({
        childPath: join(scan.currentDir, decoded.value),
        entryName: decoded.value,
        scanned,
        queue: scan.queue,
        gitEnv: scan.gitEnv,
      });
      if (subdirResult !== undefined) {
        return subdirResult;
      }
    }
  }
  const extraEntry = await dir.read();
  return extraEntry === undefined
    ? { status: "complete", scanned }
    : {
        status: "indeterminate",
        scanned,
        reason: "Directory traversal exceeded descendant inspection limit.",
      };
}

/** Reads direct entries of `currentDir` in raw buffer mode without symlinks. */
async function _scanDirectoryEntries(
  options: Readonly<ScanDirectoryEntriesOptions>,
): Promise<ScanDirectoryEntriesResult> {
  try {
    const dir = await options.opendirFunction(options.currentDir, {
      encoding: "buffer",
    });
    try {
      return await _readOpenDirectoryWithinBudget({ dir, scan: options });
    } finally {
      await dir.close();
    }
  } catch {
    return {
      status: "indeterminate",
      scanned: 0,
      reason: "Directory read failed while checking for protected descendants.",
    };
  }
}

/**
 * Performs a bounded breadth-first scan over `dirPath` to detect protected
 * descendants or nested Git administration roots.
 *
 * Called by `classifyMutationTarget` before admitting destructive directory
 * operations.
 */
export async function findProtectedDescendant(
  options: Readonly<FindProtectedDescendantOptions>,
): Promise<ProtectedDescendantResult> {
  const {
    dirPath,
    isCaseInsensitive,
    maxEntries = _MAX_DESCENDANT_SCAN,
    io,
    gitEnv,
  } = options;
  const opendirFunction = io?.opendir ?? _openDescendantDirectory;
  const queue: string[] = [dirPath];
  let visited = 0;
  while (queue.length > 0) {
    if (visited >= maxEntries) {
      return {
        status: "indeterminate",
        reason: "Directory traversal exceeded descendant inspection limit.",
      };
    }
    const currentDir = queue.shift();
    if (currentDir === undefined) {
      break;
    }
    const outcome = await _scanDirectoryEntries({
      currentDir,
      isCaseInsensitive,
      queue,
      remainingBudget: maxEntries - visited,
      opendirFunction,
      gitEnv,
    });
    visited += outcome.scanned;
    if (outcome.status === "protected") {
      return { status: "protected", protectedName: outcome.protectedName };
    }
    if (outcome.status === "indeterminate") {
      return { status: "indeterminate", reason: outcome.reason };
    }
  }
  return { status: "complete" };
}
