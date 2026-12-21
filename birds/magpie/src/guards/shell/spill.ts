import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { isPathWithin } from "../safety/paths.ts";
import {
  getErrnoCode,
  resolveSafeRealDirectory,
} from "../safety/pathsGitHelpers.ts";
import { areIdentitiesEqual } from "../safety/pathsResolverHelpers.ts";
import type { FileIdentity, Workspace } from "../safety/safety.types.ts";
import type { RetainSpillIo, RetainSpillOptions } from "./shell.types.ts";

export type { RetainSpillIo, RetainSpillOptions } from "./shell.types.ts";

/** Exact filename pattern for pi bash output spill files. */
export const SPILL_FILENAME_PATTERN = /^pi-bash-[0-9a-f]{16}\.log$/;

const _SPILL_STREAM_CHUNK_BYTES = 65_536;
const _PRIVATE_DIRECTORY_MODE = 0o700;
const _PRIVATE_FILE_MODE = 0o600;
const _MAX_COLLISION_ATTEMPTS = 8;
const _SAFE_SPILL_ID_PATTERN = /^[0-9a-f]{16,64}$/;

const _RETAIN_SPILL_INPUT_SCHEMA = z.object({
  source: z.string().min(1),
  directory: z.string().min(1),
});

type ResolvedSpillIo = {
  lstat: typeof lstat;
  open: typeof open;
  mkdir: typeof mkdir;
  unlink: typeof unlink;
  realpath: typeof realpath;
  generateId: () => string;
};

type ValidatedSourceLocation = {
  canonicalTempDirectory: string;
  tempDirectoryIdentity: FileIdentity;
  canonicalSourcePath: string;
};

type OpenedSpillDestination = {
  destinationPath: string;
  fileHandle: FileHandle;
  identity: FileIdentity;
};

type PrivateDirectoryCheckOptions = {
  directoryPath: string;
  label: string;
  lstatFunction: typeof lstat;
  realpathFunction: typeof realpath;
};

type ResolveSourcePathOptions = {
  workspace: Readonly<Workspace>;
  sourceDirectory: string;
  fileName: string;
  lstatFunction: typeof lstat;
};

type CreateSpillSinkOptions = {
  destinationHandle: FileHandle;
  expectedSize: bigint;
  onBytesRead: (chunkLength: bigint) => bigint;
  onBytesWritten: (writtenLength: bigint) => void;
  onActiveWrite: (pendingWrite: Promise<void>) => void;
};

type WriteSpillChunkOptions = {
  stream: Writable;
  chunk: Buffer;
  destinationHandle: FileHandle;
  onBytesWritten: (writtenLength: bigint) => void;
  callback: (error?: Error | null) => void;
};

type StreamSpillBytesOptions = {
  sourceHandle: FileHandle;
  destinationHandle: FileHandle;
  expectedSize: bigint;
};

type SpillStreamPair = {
  readStream: Readable;
  sinkStream: Writable;
  getByteCounts: () => { totalBytesRead: bigint; totalBytesWritten: bigint };
  waitForInFlightOperations: () => Promise<void>;
};

type VerifyPostStreamOptions = {
  sourceLocation: Readonly<ValidatedSourceLocation>;
  sourceHandle: FileHandle;
  openedStats: BigIntStats;
  destination: Readonly<OpenedSpillDestination>;
  lstatFunction: typeof lstat;
};

type CopyValidatedSpillOptions = {
  sourceLocation: Readonly<ValidatedSourceLocation>;
  sourceHandle: FileHandle;
  openedStats: BigIntStats;
  spillsDirectory: string;
  io: Readonly<ResolvedSpillIo>;
};

/** Generates a 32-character lowercase hexadecimal spill identifier. */
function _generateSpillId(): string {
  return randomBytes(16).toString("hex");
}

/** Validates a generated spill identifier before building a target path. */
function _assertValidSpillId(identifier: string): string {
  if (!_SAFE_SPILL_ID_PATTERN.test(identifier)) {
    throw new Error("Invalid retained spill identifier.");
  }
  return identifier;
}

/** Resolves injected or default filesystem operations for spill retention. */
function _resolveSpillIo(io: Readonly<RetainSpillIo> = {}): ResolvedSpillIo {
  return {
    lstat: io.lstat ?? lstat,
    open: io.open ?? open,
    mkdir: io.mkdir ?? mkdir,
    unlink: io.unlink ?? unlink,
    realpath: io.realpath ?? realpath,
    generateId: io.generateId ?? _generateSpillId,
  };
}

/** Validates absolute spill source syntax and exact pi-bash basename. */
function _validateSourceSyntax(source: string): {
  sourceDirectory: string;
  fileName: string;
} {
  if (source.includes("\0") || !isAbsolute(source)) {
    throw new Error("Spill source must be a clean absolute path.");
  }
  const hasDotSegments = source.split(/[/\\]/).some((segment) => {
    return segment === "." || segment === "..";
  });
  if (hasDotSegments || normalize(source) !== source) {
    throw new Error("Spill source must not contain traversal or alias parts.");
  }
  const fileName = basename(source);
  if (!SPILL_FILENAME_PATTERN.test(fileName)) {
    throw new Error("Spill filename does not match pi-bash spill pattern.");
  }
  return { sourceDirectory: dirname(source), fileName };
}

/** Verifies a directory is real, owned by current user, 0700, canonical. */
async function _assertPrivateDirectory(
  options: Readonly<PrivateDirectoryCheckOptions>,
): Promise<FileIdentity> {
  const stats = await options.lstatFunction(options.directoryPath, {
    bigint: true,
  });
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Unsafe ${options.label}: must be a real directory.`);
  }
  if (typeof process.getuid === "function") {
    if (stats.uid !== BigInt(process.getuid())) {
      throw new Error(`Unsafe ${options.label}: unexpected owner.`);
    }
  }
  const modeBits = Number(stats.mode & 0o7777n);
  if ((modeBits & 0o6077) !== 0 || (modeBits & 0o700) !== 0o700) {
    throw new Error(`Unsafe ${options.label}: permissions must be 0700.`);
  }
  const resolvedPath = await options.realpathFunction(options.directoryPath);
  if (resolvedPath !== options.directoryPath) {
    throw new Error(`Unsafe ${options.label}: canonical path drifted.`);
  }
  return { dev: stats.dev, ino: stats.ino };
}

/** Resolves canonical launch, workspace temp, and source parent dirs. */
async function _resolveLaunchTempDirectories(
  workspace: Readonly<Workspace>,
  sourceDirectory: string,
): Promise<string> {
  const [
    canonicalLaunchRoot,
    canonicalTempDirectory,
    canonicalSourceDirectory,
  ] = await Promise.all([
    resolveSafeRealDirectory({ path: workspace.launchRoot, label: "launch" }),
    resolveSafeRealDirectory({ path: workspace.tmpDir, label: "tmpDir" }),
    resolveSafeRealDirectory({
      path: sourceDirectory,
      label: "spillSourceDirectory",
    }),
  ]);
  const expectedTempDirectory = join(canonicalLaunchRoot, "tmp");
  if (
    canonicalTempDirectory !== expectedTempDirectory ||
    canonicalTempDirectory !== workspace.tmpDir
  ) {
    throw new Error("Workspace temp directory drifted from launch layout.");
  }
  if (canonicalSourceDirectory !== canonicalTempDirectory) {
    throw new Error("Spill source is outside the verified launch temp dir.");
  }
  return canonicalTempDirectory;
}

/** Verifies `source` is a direct child of the validated launch temp dir. */
async function _resolveValidatedSourcePath(
  options: Readonly<ResolveSourcePathOptions>,
): Promise<ValidatedSourceLocation> {
  const canonicalTempDirectory = await _resolveLaunchTempDirectories(
    options.workspace,
    options.sourceDirectory,
  );
  const tempDirectoryStats = await options.lstatFunction(
    canonicalTempDirectory,
    { bigint: true },
  );
  if (
    tempDirectoryStats.isSymbolicLink() ||
    !tempDirectoryStats.isDirectory()
  ) {
    throw new Error("Launch temp directory is no longer a real directory.");
  }
  return {
    canonicalTempDirectory,
    tempDirectoryIdentity: {
      dev: tempDirectoryStats.dev,
      ino: tempDirectoryStats.ino,
    },
    canonicalSourcePath: join(canonicalTempDirectory, options.fileName),
  };
}

/** Validates bird home identity and private `<birdHome>/guards` directory. */
async function _resolveValidatedGuardsDirectory(
  workspace: Readonly<Workspace>,
  io: Readonly<ResolvedSpillIo>,
): Promise<string> {
  const canonicalBirdHome = await resolveSafeRealDirectory({
    path: workspace.birdHome,
    label: "birdHome",
  });
  const birdHomeStats = await io.lstat(canonicalBirdHome, { bigint: true });
  if (
    !areIdentitiesEqual(
      { dev: birdHomeStats.dev, ino: birdHomeStats.ino },
      workspace.birdHomeIdentity,
    )
  ) {
    throw new Error("Unsafe birdHome: directory identity drifted.");
  }
  const guardsDirectory = join(canonicalBirdHome, "guards");
  if (
    isPathWithin({
      parent: workspace.launchRoot,
      child: guardsDirectory,
      isCaseInsensitive: workspace.isCaseInsensitive,
    })
  ) {
    throw new Error("Unsafe guards storage inside launch root.");
  }
  await _assertPrivateDirectory({
    directoryPath: guardsDirectory,
    label: "guards directory",
    lstatFunction: io.lstat,
    realpathFunction: io.realpath,
  });
  return guardsDirectory;
}

/** Creates and validates `<runDirectory>/spills` at mode `0700`. */
async function _ensureSpillsSubdirectory(
  canonicalRunDirectory: string,
  io: Readonly<ResolvedSpillIo>,
): Promise<string> {
  const spillsDirectory = join(canonicalRunDirectory, "spills");
  try {
    await io.mkdir(spillsDirectory, { mode: _PRIVATE_DIRECTORY_MODE });
  } catch (error: unknown) {
    if (getErrnoCode(error) !== "EEXIST") {
      throw new Error("Failed to create private spills directory.", {
        cause: error,
      });
    }
  }
  const canonicalSpillsDirectory = await resolveSafeRealDirectory({
    path: spillsDirectory,
    label: "spillsDirectory",
  });
  if (canonicalSpillsDirectory !== spillsDirectory) {
    throw new Error("Unsafe spills directory: canonical path drifted.");
  }
  await _assertPrivateDirectory({
    directoryPath: spillsDirectory,
    label: "spills directory",
    lstatFunction: io.lstat,
    realpathFunction: io.realpath,
  });
  return spillsDirectory;
}

/** Validates `<birdHome>/guards/<run>/` and ensures private `spills/` dir. */
async function _ensureValidatedSpillsDirectory(
  options: Readonly<{
    workspace: Readonly<Workspace>;
    runDirectory: string;
    io: Readonly<ResolvedSpillIo>;
  }>,
): Promise<string> {
  const guardsDirectory = await _resolveValidatedGuardsDirectory(
    options.workspace,
    options.io,
  );
  const canonicalRunDirectory = await resolveSafeRealDirectory({
    path: options.runDirectory,
    label: "runDirectory",
  });
  if (dirname(canonicalRunDirectory) !== guardsDirectory) {
    throw new Error("Run directory must reside directly under bird guards.");
  }
  await _assertPrivateDirectory({
    directoryPath: canonicalRunDirectory,
    label: "run directory",
    lstatFunction: options.io.lstat,
    realpathFunction: options.io.realpath,
  });
  return _ensureSpillsSubdirectory(canonicalRunDirectory, options.io);
}

/** Validates that a spill source stat snapshot is a regular owned file. */
function _assertSourceStatsRegular(
  stats: BigIntStats,
  stageLabel: string,
): void {
  if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1n) {
    throw new Error(
      `Spill source is not an unlinked regular file (${stageLabel}).`,
    );
  }
  if (typeof process.getuid === "function") {
    if (stats.uid !== BigInt(process.getuid())) {
      throw new Error(`Spill source owner mismatch (${stageLabel}).`);
    }
  }
}

/** Verifies two spill source stat snapshots match in identity and metadata. */
function _assertSourceStatsMatch(
  beforeStats: BigIntStats,
  afterStats: BigIntStats,
  stageLabel: string,
): void {
  _assertSourceStatsRegular(afterStats, stageLabel);
  if (
    afterStats.dev !== beforeStats.dev ||
    afterStats.ino !== beforeStats.ino ||
    afterStats.size !== beforeStats.size ||
    afterStats.mode !== beforeStats.mode ||
    afterStats.mtimeNs !== beforeStats.mtimeNs ||
    afterStats.ctimeNs !== beforeStats.ctimeNs
  ) {
    throw new Error(
      `Spill source identity changed concurrently (${stageLabel}).`,
    );
  }
}

/** Verifies an opened exclusive destination handle has safe 0600 mode. */
async function _verifyOpenedDestinationHandle(
  destinationPath: string,
  fileHandle: FileHandle,
): Promise<OpenedSpillDestination> {
  try {
    const stats = await fileHandle.stat({ bigint: true });
    const permissionBits = Number(stats.mode & 0o777n);
    if (!stats.isFile() || (permissionBits & 0o077) !== 0) {
      throw new Error("Unsafe retained spill file permissions.");
    }
    return {
      destinationPath,
      fileHandle,
      identity: { dev: stats.dev, ino: stats.ino },
    };
  } catch (error: unknown) {
    await fileHandle.close();
    throw error;
  }
}

/** Opens an exclusive `0600` spill file without following symlinks. */
async function _openExclusiveSpillDestination(
  spillsDirectory: string,
  io: Readonly<ResolvedSpillIo>,
  remainingAttempts = _MAX_COLLISION_ATTEMPTS,
): Promise<OpenedSpillDestination> {
  if (remainingAttempts <= 0) {
    throw new Error("Failed to create unique spill file after collisions.");
  }
  const spillId = _assertValidSpillId(io.generateId());
  const destinationPath = join(spillsDirectory, `bash-${spillId}.log`);
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_NOFOLLOW;
  let fileHandle: FileHandle;
  try {
    fileHandle = await io.open(destinationPath, openFlags, _PRIVATE_FILE_MODE);
  } catch (error: unknown) {
    if (getErrnoCode(error) === "EEXIST") {
      return _openExclusiveSpillDestination(
        spillsDirectory,
        io,
        remainingAttempts - 1,
      );
    }
    throw new Error("Failed to create exclusive retained spill file.", {
      cause: error,
    });
  }
  return _verifyOpenedDestinationHandle(destinationPath, fileHandle);
}

/** Confirms a 0-byte spill source yields immediate EOF with no extra data. */
async function _verifyZeroByteSource(sourceHandle: FileHandle): Promise<void> {
  const probeBuffer = Buffer.allocUnsafe(1);
  const probeResult = await sourceHandle.read(probeBuffer, 0, 1, null);
  if (probeResult.bytesRead !== 0) {
    throw new Error("Spill source grew concurrently during zero-byte read.");
  }
}

/** Writes every byte of `chunk` to `destinationHandle` without short drops. */
async function _writeAllChunkBytes(
  destinationHandle: FileHandle,
  chunk: Buffer,
  offset = 0,
): Promise<bigint> {
  if (offset >= chunk.length) {
    return BigInt(offset);
  }
  const { bytesWritten } = await destinationHandle.write(
    chunk,
    offset,
    chunk.length - offset,
  );
  if (bytesWritten <= 0) {
    throw new Error("Short zero-byte write while retaining shell spill.");
  }
  return _writeAllChunkBytes(destinationHandle, chunk, offset + bytesWritten);
}

/** Reads one bounded chunk from `sourceHandle` and pushes it into `stream`. */
function _readNextChunkIntoStream(
  stream: Readable,
  sourceHandle: FileHandle,
  onFinished: () => void,
): Promise<void> {
  const chunkBuffer = Buffer.allocUnsafe(_SPILL_STREAM_CHUNK_BYTES);
  return sourceHandle
    .read(chunkBuffer, 0, _SPILL_STREAM_CHUNK_BYTES, null)
    .then(
      ({ bytesRead }) => {
        onFinished();
        if (stream.destroyed) {
          return;
        }
        stream.push(
          bytesRead === 0 ? null : chunkBuffer.subarray(0, bytesRead),
        );
      },
      (readError: unknown) => {
        onFinished();
        if (stream.destroyed) {
          return;
        }
        stream.destroy(
          readError instanceof Error
            ? readError
            : new Error("Failed reading shell spill source."),
        );
      },
    );
}

/** Builds an on-demand bounded Readable over an open spill FileHandle. */
function _createBoundedReadStream(
  sourceHandle: FileHandle,
  onActiveRead: (pendingRead: Promise<void>) => void,
): Readable {
  let isReading = false;
  return new Readable({
    read() {
      if (isReading) {
        return;
      }
      isReading = true;
      onActiveRead(
        _readNextChunkIntoStream(this, sourceHandle, () => {
          isReading = false;
        }),
      );
    },
  });
}

/** Writes one chunk to `destinationHandle` and settles `callback`. */
function _writeChunkToSpillSink(
  options: Readonly<WriteSpillChunkOptions>,
): Promise<void> {
  return _writeAllChunkBytes(options.destinationHandle, options.chunk).then(
    (writtenBytes) => {
      options.onBytesWritten(writtenBytes);
      if (!options.stream.destroyed) {
        options.callback();
      }
    },
    (writeError: unknown) => {
      if (!options.stream.destroyed) {
        options.callback(
          writeError instanceof Error
            ? writeError
            : new Error("Failed writing retained shell spill."),
        );
      }
    },
  );
}

/** Builds a bounded Writable sink copying chunks to `destinationHandle`. */
function _createSpillSinkStream(
  options: Readonly<CreateSpillSinkOptions>,
): Writable {
  return new Writable({
    write(chunk: Buffer, _encoding, callback) {
      const totalBytesRead = options.onBytesRead(BigInt(chunk.length));
      if (totalBytesRead > options.expectedSize) {
        callback(new Error("Spill source grew concurrently during copy."));
        return;
      }
      options.onActiveWrite(
        _writeChunkToSpillSink({
          stream: this,
          chunk,
          destinationHandle: options.destinationHandle,
          onBytesWritten: options.onBytesWritten,
          callback,
        }),
      );
    },
  });
}

/** Builds paired bounded read and write streams with in-flight tracking. */
function _createSpillStreamPair(
  options: Readonly<StreamSpillBytesOptions>,
): SpillStreamPair {
  let totalBytesRead = 0n;
  let totalBytesWritten = 0n;
  let activeRead: Promise<void> | undefined;
  let activeWrite: Promise<void> | undefined;
  const readStream = _createBoundedReadStream(
    options.sourceHandle,
    (pendingRead) => {
      activeRead = pendingRead;
    },
  );
  const sinkStream = _createSpillSinkStream({
    destinationHandle: options.destinationHandle,
    expectedSize: options.expectedSize,
    onBytesRead: (chunkLength) => {
      totalBytesRead += chunkLength;
      return totalBytesRead;
    },
    onBytesWritten: (writtenLength) => {
      totalBytesWritten += writtenLength;
    },
    onActiveWrite: (pendingWrite) => {
      activeWrite = pendingWrite;
    },
  });
  return {
    readStream,
    sinkStream,
    getByteCounts: () => {
      return { totalBytesRead, totalBytesWritten };
    },
    waitForInFlightOperations: async () => {
      await Promise.allSettled([activeRead, activeWrite]);
    },
  };
}

/** Streams raw bytes from source to destination and verifies byte counts. */
async function _streamSpillBytes(
  options: Readonly<StreamSpillBytesOptions>,
): Promise<void> {
  if (options.expectedSize === 0n) {
    await _verifyZeroByteSource(options.sourceHandle);
    return;
  }
  const streamPair = _createSpillStreamPair(options);
  try {
    await pipeline(streamPair.readStream, streamPair.sinkStream);
  } finally {
    await streamPair.waitForInFlightOperations();
  }
  const { totalBytesRead, totalBytesWritten } = streamPair.getByteCounts();
  if (
    totalBytesRead !== options.expectedSize ||
    totalBytesWritten !== options.expectedSize
  ) {
    throw new Error("Incomplete byte copy while retaining shell spill.");
  }
}

/** Validates destination handle permissions, identity, and exact byte size. */
function _assertDestinationStatsValid(
  destinationStats: BigIntStats,
  expectedIdentity: Readonly<FileIdentity>,
  expectedSize: bigint,
  stageLabel: string,
): void {
  const destinationModeBits = Number(destinationStats.mode & 0o777n);
  if (
    destinationStats.isSymbolicLink() ||
    !destinationStats.isFile() ||
    (destinationModeBits & 0o077) !== 0 ||
    !areIdentitiesEqual(
      { dev: destinationStats.dev, ino: destinationStats.ino },
      expectedIdentity,
    ) ||
    destinationStats.size !== expectedSize
  ) {
    throw new Error(
      `Retained spill size or identity mismatch (${stageLabel}).`,
    );
  }
}

/** Verifies temp dir, source identity, and destination size after streaming. */
async function _verifyPostStreamIdentity(
  options: Readonly<VerifyPostStreamOptions>,
): Promise<void> {
  const [
    tempDirectoryStats,
    afterHandleStats,
    afterPathStats,
    destinationStats,
  ] = await Promise.all([
    options.lstatFunction(options.sourceLocation.canonicalTempDirectory, {
      bigint: true,
    }),
    options.sourceHandle.stat({ bigint: true }),
    options.lstatFunction(options.sourceLocation.canonicalSourcePath, {
      bigint: true,
    }),
    options.destination.fileHandle.stat({ bigint: true }),
  ]);
  if (
    tempDirectoryStats.isSymbolicLink() ||
    !tempDirectoryStats.isDirectory() ||
    !areIdentitiesEqual(
      { dev: tempDirectoryStats.dev, ino: tempDirectoryStats.ino },
      options.sourceLocation.tempDirectoryIdentity,
    )
  ) {
    throw new Error("Launch temp directory identity drifted during copy.");
  }
  _assertSourceStatsMatch(options.openedStats, afterHandleStats, "handle");
  _assertSourceStatsMatch(options.openedStats, afterPathStats, "path");
  _assertDestinationStatsValid(
    destinationStats,
    options.destination.identity,
    options.openedStats.size,
    "before close",
  );
}

/** Best-effort removal of an uncommitted partial destination file. */
async function _cleanupUncommittedSpill(
  options: Readonly<{
    destinationPath: string;
    identity: Readonly<FileIdentity>;
    io: Readonly<ResolvedSpillIo>;
  }>,
): Promise<void> {
  try {
    const stats = await options.io.lstat(options.destinationPath, {
      bigint: true,
    });
    if (
      !stats.isSymbolicLink() &&
      stats.isFile() &&
      areIdentitiesEqual({ dev: stats.dev, ino: stats.ino }, options.identity)
    ) {
      await options.io.unlink(options.destinationPath);
    }
  } catch {
    // Best-effort cleanup after retention already failed.
  }
}

/** Closes the destination handle and verifies on-disk identity and size. */
async function _finalizeDestinationFile(
  destination: Readonly<OpenedSpillDestination>,
  expectedSize: bigint,
  lstatFunction: typeof lstat,
): Promise<string> {
  await destination.fileHandle.close();
  const finalStats = await lstatFunction(destination.destinationPath, {
    bigint: true,
  });
  _assertDestinationStatsValid(
    finalStats,
    destination.identity,
    expectedSize,
    "after close",
  );
  return destination.destinationPath;
}

/** Copies a verified open spill source into an exclusive private file. */
async function _copyValidatedSourceToDestination(
  options: Readonly<CopyValidatedSpillOptions>,
): Promise<string> {
  const destination = await _openExclusiveSpillDestination(
    options.spillsDirectory,
    options.io,
  );
  let openDestinationHandle: FileHandle | undefined = destination.fileHandle;
  try {
    await _streamSpillBytes({
      sourceHandle: options.sourceHandle,
      destinationHandle: destination.fileHandle,
      expectedSize: options.openedStats.size,
    });
    await _verifyPostStreamIdentity({
      sourceLocation: options.sourceLocation,
      sourceHandle: options.sourceHandle,
      openedStats: options.openedStats,
      destination,
      lstatFunction: options.io.lstat,
    });
    openDestinationHandle = undefined;
    return await _finalizeDestinationFile(
      destination,
      options.openedStats.size,
      options.io.lstat,
    );
  } catch (error: unknown) {
    if (openDestinationHandle !== undefined) {
      await openDestinationHandle.close().catch(() => {
        return undefined;
      });
    }
    await _cleanupUncommittedSpill({
      destinationPath: destination.destinationPath,
      identity: destination.identity,
      io: options.io,
    });
    throw error;
  }
}

/** Opens a validated source file with no-follow and verifies live stats. */
async function _openValidatedSourceFile(
  canonicalSourcePath: string,
  io: Readonly<ResolvedSpillIo>,
): Promise<{ sourceHandle: FileHandle; openedStats: BigIntStats }> {
  const beforeStats = await io.lstat(canonicalSourcePath, { bigint: true });
  _assertSourceStatsRegular(beforeStats, "before open");
  const sourceHandle = await io.open(
    canonicalSourcePath,
    fsConstants.O_RDONLY |
      fsConstants.O_NOFOLLOW |
      (fsConstants.O_NONBLOCK ?? 0),
  );
  try {
    const openedStats = await sourceHandle.stat({ bigint: true });
    _assertSourceStatsMatch(beforeStats, openedStats, "opened handle");
    return { sourceHandle, openedStats };
  } catch (error: unknown) {
    await sourceHandle.close();
    throw error;
  }
}

/**
 * Validates that `source` is a direct `pi-bash-<16 hex>.log` regular file in
 * the launch temp directory, streams its raw bytes to an exclusive `0600` file
 * under `<directory>/spills/`, verifies before/after identity and byte count,
 * and returns the durable private path.
 */
export async function retainSpill(
  options: Readonly<RetainSpillOptions>,
): Promise<string> {
  const parsedOptions = _RETAIN_SPILL_INPUT_SCHEMA.safeParse(options);
  if (!parsedOptions.success) {
    throw new Error("Spill retention requires valid source and directory.");
  }
  const io = _resolveSpillIo(options.io);
  const { sourceDirectory, fileName } = _validateSourceSyntax(
    parsedOptions.data.source,
  );
  const sourceLocation = await _resolveValidatedSourcePath({
    workspace: options.workspace,
    sourceDirectory,
    fileName,
    lstatFunction: io.lstat,
  });
  const { sourceHandle, openedStats } = await _openValidatedSourceFile(
    sourceLocation.canonicalSourcePath,
    io,
  );
  try {
    const spillsDirectory = await _ensureValidatedSpillsDirectory({
      workspace: options.workspace,
      runDirectory: parsedOptions.data.directory,
      io,
    });
    return await _copyValidatedSourceToDestination({
      sourceLocation,
      sourceHandle,
      openedStats,
      spillsDirectory,
      io,
    });
  } finally {
    await sourceHandle.close();
  }
}
