import { createHash, type Hash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Checkpoint } from "../../checkpoint/checkpoint.types.ts";
import {
  assertPrivateRealDirectory,
  assertPrivateRegularFileStats,
  assertValidatedPrivateRunDirectory,
} from "../../checkpoint/storageHelpers/storageHelpers.ts";
import type { FileIdentity, Workspace } from "../../safety/safety.types.ts";
import {
  MANIFEST_RELATIVE_PATH,
  SPILL_RELATIVE_PATH_PATTERN,
  type CheckSpillStatus,
  type RetainedSpillRef,
} from "../recordsHelpers/recordsHelpers.ts";
import type { EffectiveLedgerIo } from "./ledgerIoHelpers.ts";

const _READ_CHUNK_BYTES = 65_536;
const _SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

type VerifyHandleAndPathStatsOptions = {
  filePath: string;
  fileHandle: FileHandle;
  label: string;
  identity: Readonly<FileIdentity>;
  expectedSize: bigint;
  io: EffectiveLedgerIo;
};

type VerifyOneRetainedSpillOptions = {
  runDirectory: string;
  spillsDirectory: string;
  spill: Readonly<RetainedSpillRef>;
  io: EffectiveLedgerIo;
};

type StreamHashChunksOptions = {
  fileHandle: FileHandle;
  expectedSize: bigint;
  label: string;
  chunkBuffer: Buffer;
  hasher: Hash;
  totalRead: bigint;
};

type VerifyOpenStreamedHandleOptions = {
  fileHandle: FileHandle;
  filePath: string;
  label: string;
  expectedIdentity: Readonly<FileIdentity>;
  expectedSize: bigint;
  expectedSha256: string;
  io: EffectiveLedgerIo;
};

type VerifyStreamedPrivateFileOptions = {
  filePath: string;
  label: string;
  expectedIdentity: Readonly<FileIdentity>;
  expectedSize: bigint;
  expectedSha256: string;
  io: EffectiveLedgerIo;
};

type VerifyRetainedSpillsOptions = {
  runDirectory: string;
  spills: readonly RetainedSpillRef[];
  expectedSpillsIdentity?: Readonly<FileIdentity>;
  io: EffectiveLedgerIo;
};

/** Inputs for verifying published private evidence files and digests. */
export type VerifyPublishedArtifactsOptions = {
  workspace: Workspace;
  checkpoint: Checkpoint;
  expectedGuardsIdentity: Readonly<FileIdentity>;
  manifestByteLength: bigint;
  ledgerPath: string;
  ledgerIdentity: Readonly<FileIdentity>;
  ledgerByteLength: bigint;
  ledgerSha256: string;
  results: ReadonlyArray<Readonly<{ spill: CheckSpillStatus }>>;
  expectedSpillsIdentity?: Readonly<FileIdentity>;
  io: EffectiveLedgerIo;
};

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

/** Streams an open handle in 64 KiB chunks, rejecting any size drift. */
async function _streamHashHandleChunks(
  options: Readonly<StreamHashChunksOptions>,
): Promise<string> {
  const { bytesRead } = await options.fileHandle.read(
    options.chunkBuffer,
    0,
    _READ_CHUNK_BYTES,
    null,
  );
  if (bytesRead === 0) {
    if (options.totalRead !== options.expectedSize) {
      throw new Error(
        `${options.label} shrank concurrently during verification.`,
      );
    }
    return options.hasher.digest("hex");
  }
  const nextTotal = options.totalRead + BigInt(bytesRead);
  if (nextTotal > options.expectedSize) {
    throw new Error(
      `${options.label} exceeded expected byte count during verification.`,
    );
  }
  options.hasher.update(options.chunkBuffer.subarray(0, bytesRead));
  return _streamHashHandleChunks({
    ...options,
    totalRead: nextTotal,
  });
}

/** Verifies open handle stats, streamed SHA-256, and post-read stats. */
async function _verifyOpenStreamedHandle(
  options: Readonly<VerifyOpenStreamedHandleOptions>,
): Promise<void> {
  const openedStats = await options.fileHandle.stat({ bigint: true });
  assertPrivateRegularFileStats({
    stats: openedStats,
    label: `${options.label} handle`,
    expectedIdentity: options.expectedIdentity,
    expectedSize: options.expectedSize,
  });
  const actualSha256 = await _streamHashHandleChunks({
    fileHandle: options.fileHandle,
    expectedSize: options.expectedSize,
    label: options.label,
    chunkBuffer: Buffer.allocUnsafe(_READ_CHUNK_BYTES),
    hasher: createHash("sha256"),
    totalRead: 0n,
  });
  if (actualSha256 !== options.expectedSha256) {
    throw new Error(`${options.label} SHA-256 digest does not match record.`);
  }
  await _verifyHandleAndPathStats({
    filePath: options.filePath,
    fileHandle: options.fileHandle,
    label: options.label,
    identity: options.expectedIdentity,
    expectedSize: options.expectedSize,
    io: options.io,
  });
}

/** Verifies a private `0600` file via `O_NOFOLLOW | O_NONBLOCK` and SHA-256. */
async function _verifyStreamedPrivateFile(
  options: Readonly<VerifyStreamedPrivateFileOptions>,
): Promise<void> {
  if (!_SHA256_HEX_PATTERN.test(options.expectedSha256)) {
    throw new Error(`${options.label} SHA-256 reference is invalid.`);
  }
  const pathStats = await options.io.lstat(options.filePath, { bigint: true });
  assertPrivateRegularFileStats({
    stats: pathStats,
    label: options.label,
    expectedIdentity: options.expectedIdentity,
    expectedSize: options.expectedSize,
  });
  const openFlags =
    fsConstants.O_RDONLY |
    fsConstants.O_NOFOLLOW |
    (fsConstants.O_NONBLOCK ?? 0);
  const fileHandle = await options.io.open(options.filePath, openFlags);
  try {
    await _verifyOpenStreamedHandle({
      fileHandle,
      filePath: options.filePath,
      label: options.label,
      expectedIdentity: options.expectedIdentity,
      expectedSize: options.expectedSize,
      expectedSha256: options.expectedSha256,
      io: options.io,
    });
  } finally {
    await fileHandle.close();
  }
}

/** Validates and converts one `RetainedSpillRef` into path, inode, size. */
function _buildSpillVerificationTarget(
  options: Readonly<{
    runDirectory: string;
    spillsDirectory: string;
    spill: Readonly<RetainedSpillRef>;
  }>,
): { spillPath: string; expectedIdentity: FileIdentity; expectedSize: bigint } {
  const { runDirectory, spillsDirectory, spill } = options;
  if (
    !SPILL_RELATIVE_PATH_PATTERN.test(spill.path) ||
    !_SHA256_HEX_PATTERN.test(spill.sha256) ||
    !Number.isSafeInteger(spill.byteLength) ||
    spill.byteLength < 0
  ) {
    throw new Error("Retained spill integrity reference is malformed.");
  }
  const spillPath = join(runDirectory, spill.path);
  if (dirname(spillPath) !== spillsDirectory) {
    throw new Error("Retained spill path escapes private spills directory.");
  }
  return {
    spillPath,
    expectedIdentity: {
      dev: BigInt(spill.identity.dev),
      ino: BigInt(spill.identity.ino),
    },
    expectedSize: BigInt(spill.byteLength),
  };
}

/** Verifies one retained spill matches exact inode, mode, size, and SHA-256. */
async function _verifyOneRetainedSpill(
  options: Readonly<VerifyOneRetainedSpillOptions>,
): Promise<void> {
  const { spill, io } = options;
  const { spillPath, expectedIdentity, expectedSize } =
    _buildSpillVerificationTarget(options);
  await _verifyStreamedPrivateFile({
    filePath: spillPath,
    label: "retained spill",
    expectedIdentity,
    expectedSize,
    expectedSha256: spill.sha256,
    io,
  });
}

/** Deduplicates identical spill integrity refs while preserving conflicts. */
function _deduplicateSpillRefs(
  spills: readonly RetainedSpillRef[],
): RetainedSpillRef[] {
  const uniqueByKey = new Map<string, RetainedSpillRef>();
  spills.forEach((spill) => {
    const key = [
      spill.path,
      spill.identity.dev,
      spill.identity.ino,
      String(spill.byteLength),
      spill.sha256,
    ].join("\0");
    if (!uniqueByKey.has(key)) {
      uniqueByKey.set(key, spill);
    }
  });
  return Array.from(uniqueByKey.values());
}

/**
 * Extracts `RetainedSpillRef` entries from check or ledger result rows.
 *
 * Shared by pass completion and ledger read-back validation.
 */
export function extractRetainedSpills(
  rows: ReadonlyArray<Readonly<{ spill: CheckSpillStatus }>>,
): RetainedSpillRef[] {
  return rows.flatMap((row) => {
    if (row.spill.status !== "retained") {
      return [];
    }
    return [
      {
        path: row.spill.path,
        identity: {
          dev: row.spill.identity.dev,
          ino: row.spill.identity.ino,
        },
        byteLength: row.spill.byteLength,
        sha256: row.spill.sha256,
      },
    ];
  });
}

/**
 * Verifies every retained spill reference exists as an intact private `0600`
 * regular file inside a private `0700` `spills/` dir matching exact `(dev,
 * ino)`, byte length, and streaming SHA-256 digest, returning the verified
 * `spills/` directory identity when at least one spill is present.
 *
 * Shared directly by pass completion, ledger read-back, and acceptance checks.
 */
export async function verifyRetainedSpills(
  options: Readonly<VerifyRetainedSpillsOptions>,
): Promise<FileIdentity | undefined> {
  const uniqueSpills = _deduplicateSpillRefs(options.spills);
  if (uniqueSpills.length === 0) {
    return undefined;
  }
  const spillsDirectory = join(options.runDirectory, "spills");
  const spillsIdentity = await assertPrivateRealDirectory({
    directoryPath: spillsDirectory,
    label: "spills directory",
    expectedIdentity: options.expectedSpillsIdentity,
    io: options.io,
  });
  await uniqueSpills.reduce<Promise<void>>((previous, spill) => {
    return previous.then(() => {
      return _verifyOneRetainedSpill({
        runDirectory: options.runDirectory,
        spillsDirectory,
        spill,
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
  return spillsIdentity;
}

/**
 * Confirms the private run directory chain, `manifest.json`, `ledger.jsonl`,
 * and every retained spill file still match their exact verified `(dev, ino)`
 * identities, `0600` modes, single links, sizes, and streamed SHA-256 digests.
 *
 * Called by `Ledger.verifyPublishedArtifacts()` right before owner acceptance.
 */
export async function verifyPublishedArtifacts(
  options: Readonly<VerifyPublishedArtifactsOptions>,
): Promise<void> {
  const runDirectory = options.checkpoint.directory;
  await assertValidatedPrivateRunDirectory({
    workspace: options.workspace,
    runDirectory,
    expectedRunDirectoryIdentity: options.checkpoint.tree.runDirectoryIdentity,
    expectedGuardsIdentity: options.expectedGuardsIdentity,
    io: options.io,
  });
  const manifestPath = join(runDirectory, MANIFEST_RELATIVE_PATH);
  await _verifyStreamedPrivateFile({
    filePath: manifestPath,
    label: "checkpoint manifest",
    expectedIdentity: options.checkpoint.tree.manifestIdentity,
    expectedSize: options.manifestByteLength,
    expectedSha256: options.checkpoint.tree.manifestSha256,
    io: options.io,
  });
  await _verifyStreamedPrivateFile({
    filePath: options.ledgerPath,
    label: "evidence ledger",
    expectedIdentity: options.ledgerIdentity,
    expectedSize: options.ledgerByteLength,
    expectedSha256: options.ledgerSha256,
    io: options.io,
  });
  const spills = extractRetainedSpills(options.results);
  await verifyRetainedSpills({
    runDirectory,
    spills,
    expectedSpillsIdentity: options.expectedSpillsIdentity,
    io: options.io,
  });
  await assertValidatedPrivateRunDirectory({
    workspace: options.workspace,
    runDirectory,
    expectedRunDirectoryIdentity: options.checkpoint.tree.runDirectoryIdentity,
    expectedGuardsIdentity: options.expectedGuardsIdentity,
    io: options.io,
  });
}
