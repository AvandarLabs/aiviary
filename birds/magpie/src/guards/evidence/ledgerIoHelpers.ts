import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CHECKPOINT_MANIFEST_SCHEMA,
  type Checkpoint,
} from "../checkpoint/checkpoint.types.ts";
import {
  assertPrivateRealDirectory,
  assertPrivateRegularFileStats,
} from "../checkpoint/storageHelpers.ts";
import type { FileIdentity, Workspace } from "../safety/safety.types.ts";
import { MANIFEST_RELATIVE_PATH, type ResultRecord } from "./records.ts";
import { areOmissionsEqual } from "./recordValidationHelpers.ts";

/** Maximum byte size accepted when reading a private evidence ledger. */
export const MAX_LEDGER_BYTES = 16 * 1024 * 1024;

const _MAX_MANIFEST_BYTES = 16 * 1024 * 1024;
const _READ_CHUNK_BYTES = 65_536;

const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

/** Optional filesystem probes injected for deterministic ledger fault tests. */
export type LedgerIo = {
  open?: typeof open;
  lstat?: typeof lstat;
  realpath?: typeof realpath;
};

/** Fully defaulted filesystem operations used internally by `ledger.ts`. */
export type EffectiveLedgerIo = {
  open: typeof open;
  lstat: typeof lstat;
  realpath: typeof realpath;
};

type VerifyOpenLedgerHandleOptions = {
  ledgerPath: string;
  fileHandle: FileHandle;
  ledgerIdentity: Readonly<FileIdentity>;
  expectedBytes: bigint;
  io: EffectiveLedgerIo;
};

type ReadHandleChunksOptions = {
  fileHandle: FileHandle;
  expectedSize: bigint;
  maxBytes: number;
  chunks: Buffer[];
  totalRead: number;
};

type VerifyHandleAndPathStatsOptions = {
  filePath: string;
  fileHandle: FileHandle;
  label: string;
  identity: Readonly<FileIdentity>;
  expectedSize: bigint;
  io: EffectiveLedgerIo;
};

type ReadOpenPrivateHandleOptions = {
  fileHandle: FileHandle;
  filePath: string;
  label: string;
  identity: FileIdentity;
  expectedSize: bigint;
  maxBytes: number;
  io: EffectiveLedgerIo;
};

type ReadBoundedPrivateFileOptions = {
  filePath: string;
  label: string;
  maxBytes: number;
  expectedIdentity?: Readonly<FileIdentity>;
  io: EffectiveLedgerIo;
};

type ReadAndVerifyManifestOptions = {
  runDirectory: string;
  workspace: Workspace;
  checkpoint: Checkpoint;
  io: EffectiveLedgerIo;
};

type VerifyOneRetainedSpillOptions = {
  runDirectory: string;
  spillsDirectory: string;
  relativePath: string;
  io: EffectiveLedgerIo;
};

/**
 * Fills omitted ledger I/O overrides with `node:fs/promises` defaults.
 *
 * Called by `openLedger` and `readEvidence`.
 */
export function makeEffectiveLedgerIo(
  io: Readonly<LedgerIo> = {},
): EffectiveLedgerIo {
  return {
    open: io.open ?? open,
    lstat: io.lstat ?? lstat,
    realpath: io.realpath ?? realpath,
  };
}

/**
 * Writes every byte of `payload` to `fileHandle` without dropping short writes.
 *
 * Called by `ledger.ts` before syncing each appended JSONL record.
 */
export async function writeAllHandleBytes(
  options: Readonly<{
    fileHandle: FileHandle;
    payload: Buffer;
    offset?: number;
  }>,
): Promise<void> {
  const { fileHandle, payload, offset = 0 } = options;
  if (offset >= payload.byteLength) {
    return;
  }
  const { bytesWritten } = await fileHandle.write(
    payload,
    offset,
    payload.byteLength - offset,
  );
  if (bytesWritten <= 0) {
    throw new Error("Short zero-byte write while appending evidence ledger.");
  }
  return writeAllHandleBytes({
    fileHandle,
    payload,
    offset: offset + bytesWritten,
  });
}

/**
 * Verifies an open `ledger.jsonl` handle and its path both remain regular,
 * owned, single-link, `0600`, matching `ledgerIdentity` and `expectedBytes`.
 *
 * Called before and after every write in `openLedger`, `append`, and `finish`.
 */
export async function verifyOpenLedgerHandle(
  options: Readonly<VerifyOpenLedgerHandleOptions>,
): Promise<void> {
  const [handleStats, pathStats] = await Promise.all([
    options.fileHandle.stat({ bigint: true }),
    options.io.lstat(options.ledgerPath, { bigint: true }),
  ]);
  assertPrivateRegularFileStats({
    stats: handleStats,
    label: "evidence ledger handle",
    expectedIdentity: options.ledgerIdentity,
    expectedSize: options.expectedBytes,
  });
  assertPrivateRegularFileStats({
    stats: pathStats,
    label: "evidence ledger path",
    expectedIdentity: options.ledgerIdentity,
    expectedSize: options.expectedBytes,
  });
}

/** Streams an open handle in bounded chunks, rejecting size drift. */
async function _readHandleBoundedChunks(
  options: Readonly<ReadHandleChunksOptions>,
): Promise<Buffer> {
  const chunkBuffer = Buffer.allocUnsafe(_READ_CHUNK_BYTES);
  const { bytesRead } = await options.fileHandle.read(
    chunkBuffer,
    0,
    _READ_CHUNK_BYTES,
    null,
  );
  if (bytesRead === 0) {
    if (BigInt(options.totalRead) !== options.expectedSize) {
      throw new Error("Private file shrank concurrently during read.");
    }
    return Buffer.concat(options.chunks, options.totalRead);
  }
  const nextTotal = options.totalRead + bytesRead;
  if (
    nextTotal > options.maxBytes ||
    BigInt(nextTotal) > options.expectedSize
  ) {
    throw new Error("Private file exceeded bounded size during read.");
  }
  options.chunks.push(chunkBuffer.subarray(0, bytesRead));
  return _readHandleBoundedChunks({
    ...options,
    totalRead: nextTotal,
  });
}

/** Verifies open handle and path stats match identity, mode, and size. */
async function _verifyHandleAndPathStats(
  options: Readonly<VerifyHandleAndPathStatsOptions>,
): Promise<void> {
  const [afterHandleStats, afterPathStats] = await Promise.all([
    options.fileHandle.stat({ bigint: true }),
    options.io.lstat(options.filePath, { bigint: true }),
  ]);
  assertPrivateRegularFileStats({
    stats: afterHandleStats,
    label: options.label,
    expectedIdentity: options.identity,
    expectedSize: options.expectedSize,
  });
  assertPrivateRegularFileStats({
    stats: afterPathStats,
    label: options.label,
    expectedIdentity: options.identity,
    expectedSize: options.expectedSize,
  });
}

/** Reads all bounded bytes from an opened handle and rechecks stats. */
async function _readAndVerifyOpenPrivateHandle(
  options: Readonly<ReadOpenPrivateHandleOptions>,
): Promise<{ rawBytes: Buffer; sha256: string }> {
  const openedStats = await options.fileHandle.stat({ bigint: true });
  assertPrivateRegularFileStats({
    stats: openedStats,
    label: options.label,
    expectedIdentity: options.identity,
    expectedSize: options.expectedSize,
  });
  const rawBytes = await _readHandleBoundedChunks({
    fileHandle: options.fileHandle,
    expectedSize: openedStats.size,
    maxBytes: options.maxBytes,
    chunks: [],
    totalRead: 0,
  });
  await _verifyHandleAndPathStats({
    filePath: options.filePath,
    fileHandle: options.fileHandle,
    label: options.label,
    identity: options.identity,
    expectedSize: openedStats.size,
    io: options.io,
  });
  return {
    rawBytes,
    sha256: createHash("sha256").update(rawBytes).digest("hex"),
  };
}

/**
 * Reads a private `0600` single-link regular file through an `O_NOFOLLOW`
 * handle and verifies identity, mode, and exact byte count before and after.
 *
 * Shared by ledger read-back and checkpoint manifest verification.
 */
export async function readBoundedPrivateFile(
  options: Readonly<ReadBoundedPrivateFileOptions>,
): Promise<{ rawBytes: Buffer; sha256: string; identity: FileIdentity }> {
  const beforePathStats = await options.io.lstat(options.filePath, {
    bigint: true,
  });
  const identity = assertPrivateRegularFileStats({
    stats: beforePathStats,
    label: options.label,
    expectedIdentity: options.expectedIdentity,
  });
  if (beforePathStats.size > BigInt(options.maxBytes)) {
    throw new Error(`Unsafe ${options.label}: file exceeds maximum byte cap.`);
  }
  const openFlags =
    fsConstants.O_RDONLY |
    fsConstants.O_NOFOLLOW |
    (fsConstants.O_NONBLOCK ?? 0);
  const fileHandle = await options.io.open(options.filePath, openFlags);
  try {
    const readResult = await _readAndVerifyOpenPrivateHandle({
      fileHandle,
      filePath: options.filePath,
      label: options.label,
      identity,
      expectedSize: beforePathStats.size,
      maxBytes: options.maxBytes,
      io: options.io,
    });
    return { ...readResult, identity };
  } finally {
    await fileHandle.close();
  }
}

/**
 * Validates `manifest.json` inside `runDirectory` and confirms it matches the
 * expected workspace `cwd`, `sourceMode`, and `omissions`.
 *
 * Called by `openLedger` and `readEvidence`.
 */
export async function readAndVerifyManifest(
  options: Readonly<ReadAndVerifyManifestOptions>,
): Promise<void> {
  const manifestPath = join(options.runDirectory, MANIFEST_RELATIVE_PATH);
  const { rawBytes } = await readBoundedPrivateFile({
    filePath: manifestPath,
    label: "checkpoint manifest",
    maxBytes: _MAX_MANIFEST_BYTES,
    io: options.io,
  });
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(_STRICT_UTF8_DECODER.decode(rawBytes));
  } catch (error: unknown) {
    throw new Error("Checkpoint manifest contains malformed JSON or UTF-8.", {
      cause: error,
    });
  }
  const manifest = CHECKPOINT_MANIFEST_SCHEMA.parse(parsedJson);
  if (
    manifest.cwd !== options.workspace.cwd ||
    manifest.sourceMode !== options.checkpoint.tree.sourceMode ||
    !areOmissionsEqual({
      left: manifest.omissions,
      right: options.checkpoint.tree.omissions,
    })
  ) {
    throw new Error(
      "Checkpoint manifest does not match expected workspace scope.",
    );
  }
}

/** Verifies one referenced `spills/bash-<hex>.log` file is intact and 0600. */
async function _verifyOneRetainedSpill(
  options: Readonly<VerifyOneRetainedSpillOptions>,
): Promise<void> {
  const spillPath = join(options.runDirectory, options.relativePath);
  if (dirname(spillPath) !== options.spillsDirectory) {
    throw new Error("Retained spill path escapes private spills directory.");
  }
  const pathStats = await options.io.lstat(spillPath, { bigint: true });
  const identity = assertPrivateRegularFileStats({
    stats: pathStats,
    label: "retained spill",
  });
  const openFlags =
    fsConstants.O_RDONLY |
    fsConstants.O_NOFOLLOW |
    (fsConstants.O_NONBLOCK ?? 0);
  const spillHandle = await options.io.open(spillPath, openFlags);
  try {
    const handleStats = await spillHandle.stat({ bigint: true });
    assertPrivateRegularFileStats({
      stats: handleStats,
      label: "retained spill handle",
      expectedIdentity: identity,
    });
  } finally {
    await spillHandle.close();
  }
}

/**
 * Verifies every retained spill file referenced in `results` exists as an
 * intact private `0600` regular file inside a private `0700` `spills/` dir.
 *
 * Called by `readEvidence` and `ledger.finish` read-back validation.
 */
export async function verifyRetainedSpills(
  options: Readonly<{
    runDirectory: string;
    results: readonly ResultRecord[];
    io: EffectiveLedgerIo;
  }>,
): Promise<void> {
  const spillPaths = Array.from(
    new Set(
      options.results.flatMap((row) => {
        return row.spill.status === "retained" ? [row.spill.path] : [];
      }),
    ),
  );
  if (spillPaths.length === 0) {
    return;
  }
  const spillsDirectory = join(options.runDirectory, "spills");
  const spillsIdentity = await assertPrivateRealDirectory({
    directoryPath: spillsDirectory,
    label: "spills directory",
    io: options.io,
  });
  await spillPaths.reduce<Promise<void>>((previous, relativePath) => {
    return previous.then(() => {
      return _verifyOneRetainedSpill({
        runDirectory: options.runDirectory,
        spillsDirectory,
        relativePath,
        io: options.io,
      });
    });
  }, Promise.resolve());
  await assertPrivateRealDirectory({
    directoryPath: spillsDirectory,
    label: "spills directory",
    expectedIdentity: spillsIdentity,
    io: options.io,
  });
}
