import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import type { FileHandle, open } from "node:fs/promises";
import { join } from "node:path";
import {
  createReadToolDefinition,
  type AgentToolResult,
  type AgentToolUpdateCallback,
  type ExtensionToolContext,
  type ReadOperations,
  type ReadToolDetails,
  type ReadToolInput,
} from "@earendil-works/pi-coding-agent";
import type {
  AdmittedPlanningRead,
  GuardToolContext,
  PlanningGuardRuntime,
  Run,
} from "../guards/bindGuards/bindGuards.types.ts";
import { readContextCwd } from "../guards/bindGuards/createRun/runTimerHelpers.ts";
import { MAX_CHECKPOINT_BYTES } from "../guards/checkpoint/checkpoint.types.ts";
import {
  assertWorkspaceCwdIntact,
  createNestedRepoChecker,
  isProtectedWorkspacePathOrIdentity,
  type NestedRepoChecker,
} from "../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { areIdentitiesEqual } from "../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity, Workspace } from "../guards/safety/safety.types.ts";
import {
  assertBirdHomeIntact,
  assertSafeReadParent,
  checkPlanningLiveness,
  isStrictLeafInsideWorkspace,
} from "./readPolicy.ts";

const _IMAGE_TYPE_SNIFF_BYTES = 4_100;
const _READ_CHUNK_BYTES = 65_536;
const _ALLOWED_READ_KEYS = new Set(["path", "offset", "limit"]);
const _PNG_SIGNATURE = [
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
] as const;
const _JPEG_SIGNATURE = [0xff, 0xd8, 0xff] as const;
const _VALID_BMP_BITS_PER_PIXEL = new Set([1, 4, 8, 16, 24, 32]);

/** Options for constructing the planning-only handle-pinned `read` override. */
export type CreatePinnedPlanningReadToolOptions = {
  toolContext: GuardToolContext;
  fallbackCwd?: string;
};

type ConsumedPlanningRead = {
  planning: PlanningGuardRuntime;
  run: Run;
  workspace: Workspace;
  admitted: AdmittedPlanningRead;
  assertLive: () => void;
};

type ExecutePinnedPlanningReadOptions = {
  toolContext: GuardToolContext;
  toolCallId: string;
  params: ReadToolInput;
  signal: AbortSignal | undefined;
  onUpdate: AgentToolUpdateCallback<ReadToolDetails | undefined> | undefined;
  ctx: ExtensionToolContext;
};

type VerifyOpenedHandleOptions = {
  fileHandle: FileHandle;
  workspace: Workspace;
  ctx: ExtensionToolContext;
  planning: PlanningGuardRuntime;
  admitted: AdmittedPlanningRead;
  nestedRepoChecker: NestedRepoChecker;
  assertLive: () => void;
};

type PinnedReadOperationsBundle = {
  operations: ReadOperations;
  closeHandle: () => Promise<void>;
};

/** Reads an unsigned 16-bit little-endian integer from `buffer`. */
function _readUint16LE(buffer: Readonly<Uint8Array>, offset: number): number {
  return (buffer[offset] ?? 0) + ((buffer[offset + 1] ?? 0) << 8);
}

/** Reads an unsigned 32-bit big-endian integer from `buffer`. */
function _readUint32BE(buffer: Readonly<Uint8Array>, offset: number): number {
  return (
    (buffer[offset] ?? 0) * 0x1000000 +
    ((buffer[offset + 1] ?? 0) << 16) +
    ((buffer[offset + 2] ?? 0) << 8) +
    (buffer[offset + 3] ?? 0)
  );
}

/** Reads an unsigned 32-bit little-endian integer from `buffer`. */
function _readUint32LE(buffer: Readonly<Uint8Array>, offset: number): number {
  return (
    (buffer[offset] ?? 0) +
    ((buffer[offset + 1] ?? 0) << 8) +
    ((buffer[offset + 2] ?? 0) << 16) +
    (buffer[offset + 3] ?? 0) * 0x1000000
  );
}

/** Returns true when `buffer` begins with exact byte sequence `bytes`. */
function _startsWithBytes(
  buffer: Readonly<Uint8Array>,
  bytes: readonly number[],
): boolean {
  if (buffer.length < bytes.length) {
    return false;
  }
  return bytes.every((byte, index) => {
    return buffer[index] === byte;
  });
}

/** Returns true when `buffer` matches ASCII `text` starting at `offset`. */
function _matchesAsciiAt(
  buffer: Readonly<Uint8Array>,
  offset: number,
  text: string,
): boolean {
  if (buffer.length < offset + text.length) {
    return false;
  }
  return Array.from(text).every((character, index) => {
    return buffer[offset + index] === character.charCodeAt(0);
  });
}

/** Walks PNG chunks inside sniff bytes to detect an `acTL` APNG chunk. */
function _hasAnimatedPngChunk(
  buffer: Readonly<Uint8Array>,
  offset: number,
): boolean {
  if (offset + 8 > buffer.length) {
    return false;
  }
  const chunkLength = _readUint32BE(buffer, offset);
  const chunkTypeOffset = offset + 4;
  if (_matchesAsciiAt(buffer, chunkTypeOffset, "acTL")) {
    return true;
  }
  if (_matchesAsciiAt(buffer, chunkTypeOffset, "IDAT")) {
    return false;
  }
  const nextOffset = offset + 8 + chunkLength + 4;
  if (nextOffset <= offset || nextOffset > buffer.length) {
    return false;
  }
  return _hasAnimatedPngChunk(buffer, nextOffset);
}

/** Validates a static (non-animated) PNG header matching pi 1.8.0's sniffer. */
function _isNonAnimatedPng(buffer: Readonly<Uint8Array>): boolean {
  const isValidHeader =
    buffer.length >= 16 &&
    _readUint32BE(buffer, _PNG_SIGNATURE.length) === 13 &&
    _matchesAsciiAt(buffer, 12, "IHDR");
  return isValidHeader && !_hasAnimatedPngChunk(buffer, _PNG_SIGNATURE.length);
}

/** Validates a BMP header matching pi 1.8.0's image MIME sniffer. */
function _isValidBmp(buffer: Readonly<Uint8Array>): boolean {
  if (buffer.length < 26) {
    return false;
  }
  const declaredFileSize = _readUint32LE(buffer, 2);
  const pixelDataOffset = _readUint32LE(buffer, 10);
  const dibHeaderSize = _readUint32LE(buffer, 14);
  if (
    (declaredFileSize !== 0 && declaredFileSize < 26) ||
    pixelDataOffset < 14 + dibHeaderSize ||
    (declaredFileSize !== 0 && pixelDataOffset >= declaredFileSize)
  ) {
    return false;
  }
  if (dibHeaderSize === 12) {
    return (
      _readUint16LE(buffer, 22) === 1 &&
      _VALID_BMP_BITS_PER_PIXEL.has(_readUint16LE(buffer, 24))
    );
  }
  if (dibHeaderSize >= 40 && dibHeaderSize <= 124 && buffer.length >= 30) {
    return (
      _readUint16LE(buffer, 26) === 1 &&
      _VALID_BMP_BITS_PER_PIXEL.has(_readUint16LE(buffer, 28))
    );
  }
  return false;
}

/**
 * Sniffs supported image MIME types from leading file bytes using the exact
 * format rules of pinned pi 1.8.0 without opening any filesystem pathname.
 */
export function detectSupportedImageMimeTypeFromBuffer(
  buffer: Readonly<Uint8Array>,
): string | null {
  if (_startsWithBytes(buffer, _JPEG_SIGNATURE)) {
    return buffer[3] === 0xf7 ? null : "image/jpeg";
  }
  if (_startsWithBytes(buffer, _PNG_SIGNATURE)) {
    return _isNonAnimatedPng(buffer) ? "image/png" : null;
  }
  if (
    _matchesAsciiAt(buffer, 0, "GIF87a") ||
    _matchesAsciiAt(buffer, 0, "GIF89a")
  ) {
    return "image/gif";
  }
  if (
    _matchesAsciiAt(buffer, 0, "RIFF") &&
    _matchesAsciiAt(buffer, 8, "WEBP")
  ) {
    return "image/webp";
  }
  if (_matchesAsciiAt(buffer, 0, "BM") && _isValidBmp(buffer)) {
    return "image/bmp";
  }
  return null;
}

/** Checks that tool execution `params` match the admitted `read` arguments. */
function _doesParamsMatchAdmission(
  options: Readonly<{
    params: unknown;
    admitted: Readonly<AdmittedPlanningRead>;
  }>,
): boolean {
  const { params, admitted } = options;
  if (typeof params !== "object" || params === null || Array.isArray(params)) {
    return false;
  }
  const record = params as Record<string, unknown>;
  const keysAllowed = Object.keys(record).every((key) => {
    return _ALLOWED_READ_KEYS.has(key);
  });
  return (
    keysAllowed &&
    record["path"] === admitted.rawPath &&
    record["offset"] === admitted.offset &&
    record["limit"] === admitted.limit
  );
}

/** Creates a per-call liveness assertion for pinned planning reads. */
function _createPinnedReadLivenessAsserter(
  options: Readonly<{
    toolContext: GuardToolContext;
    run: Run;
    ctx: ExtensionToolContext;
    planning: PlanningGuardRuntime;
    workspace: Workspace;
    signal: AbortSignal | undefined;
  }>,
): () => void {
  const { toolContext, run, ctx, planning, workspace, signal } = options;
  return (): void => {
    if (signal?.aborted) {
      throw new Error("Operation aborted");
    }
    if (toolContext.getActiveRun() !== run) {
      throw new Error("Blocked planning read: active run changed.");
    }
    const block = checkPlanningLiveness({
      toolContext,
      run,
      ctx,
      planning,
      expectedWorkspace: workspace,
    });
    if (block !== undefined) {
      throw new Error(
        block.reason ?? "Blocked planning read: planning session is inactive.",
      );
    }
  };
}

/** Validates active planning context and consumes one-shot read admission. */
function _resolveAndConsumeAdmittedRead(
  options: Readonly<ExecutePinnedPlanningReadOptions>,
): ConsumedPlanningRead {
  const { toolContext, toolCallId, params, signal, ctx } = options;
  if (signal?.aborted) {
    throw new Error("Operation aborted");
  }
  const planning = toolContext.planning;
  const run = toolContext.getActiveRun();
  const workspace = planning?.getWorkspace();
  if (planning === undefined || run === undefined || workspace === undefined) {
    throw new Error(
      "Blocked planning read: planning read-only policy is inactive.",
    );
  }
  const assertLive = _createPinnedReadLivenessAsserter({
    toolContext,
    run,
    ctx,
    planning,
    workspace,
    signal,
  });
  assertLive();
  const admitted = planning.consumeAdmittedRead({ run, toolCallId });
  if (
    admitted === undefined ||
    admitted.workspace !== workspace ||
    !_doesParamsMatchAdmission({ params, admitted })
  ) {
    throw new Error(
      "Blocked planning read: missing, expired, or mismatched read admission.",
    );
  }
  return { planning, run, workspace, admitted, assertLive };
}

/** Walks parent segments sequentially, validating safety and liveness. */
async function _assertSafeParentChainLive(
  options: Readonly<{
    workspace: Workspace;
    parentSegments: readonly string[];
    nestedRepoChecker: NestedRepoChecker;
    assertLive: () => void;
  }>,
): Promise<void> {
  const { workspace, parentSegments, nestedRepoChecker, assertLive } = options;
  const step = async (index: number, currentPath: string): Promise<void> => {
    const segment = parentSegments[index];
    if (segment === undefined) {
      return;
    }
    const nextPath = join(currentPath, segment);
    await assertSafeReadParent({
      workspace,
      parentPath: nextPath,
      nestedRepoChecker,
    });
    assertLive();
    return step(index + 1, nextPath);
  };
  await step(0, workspace.cwd);
}

/** Verifies `ctx.cwd`, workspace root, bird home, and parent directories. */
async function _verifyLiveCwdAndParents(
  options: Readonly<{
    workspace: Workspace;
    ctx: ExtensionToolContext;
    planning: PlanningGuardRuntime;
    parentSegments: readonly string[];
    nestedRepoChecker: NestedRepoChecker;
    assertLive: () => void;
  }>,
): Promise<string> {
  const { workspace, ctx, planning, parentSegments, nestedRepoChecker } =
    options;
  const rawCwd = readContextCwd(ctx);
  if (rawCwd.trim() === "" || rawCwd.includes("\0")) {
    throw new Error("Blocked planning read: working directory is unavailable.");
  }
  const canonicalCwd = await planning.resolveRealCwdFn(rawCwd);
  options.assertLive();
  if (canonicalCwd !== workspace.cwd || readContextCwd(ctx) !== rawCwd) {
    throw new Error("Blocked planning read: working directory drifted.");
  }
  await assertWorkspaceCwdIntact(workspace);
  await assertBirdHomeIntact(workspace);
  await _assertSafeParentChainLive({
    workspace,
    parentSegments,
    nestedRepoChecker,
    assertLive: options.assertLive,
  });
  return rawCwd;
}

/** Verifies `fstat` regular type, single link, size cap, and identity. */
function _assertHandleStatsMatchAdmission(
  options: Readonly<{
    openedStats: BigIntStats;
    workspace: Workspace;
    admitted: Readonly<AdmittedPlanningRead>;
  }>,
): void {
  const { openedStats, workspace, admitted } = options;
  if (
    openedStats.isSymbolicLink() ||
    !openedStats.isFile() ||
    openedStats.nlink !== 1n
  ) {
    throw new Error(
      "Blocked planning read: opened target is not a single-link regular file.",
    );
  }
  if (
    openedStats.size < 0n ||
    openedStats.size > BigInt(MAX_CHECKPOINT_BYTES)
  ) {
    throw new Error(
      "Blocked planning read: target exceeds planning file size limit.",
    );
  }
  const openedIdentity: FileIdentity = {
    dev: openedStats.dev,
    ino: openedStats.ino,
  };
  if (
    !areIdentitiesEqual({ left: openedIdentity, right: admitted.identity }) ||
    isProtectedWorkspacePathOrIdentity({
      workspace,
      absolutePath: admitted.canonicalPath,
      identity: openedIdentity,
    })
  ) {
    throw new Error(
      "Blocked planning read: opened file identity disagreed with admission.",
    );
  }
}

/** Verifies open handle identity, link count, containment, and live leaf. */
async function _verifyOpenedHandleBeforeRead(
  options: Readonly<VerifyOpenedHandleOptions>,
): Promise<BigIntStats> {
  const { fileHandle, workspace, ctx, planning, admitted, assertLive } =
    options;
  const openedStats = await fileHandle.stat({ bigint: true });
  assertLive();
  _assertHandleStatsMatchAdmission({ openedStats, workspace, admitted });
  const liveRawCwd = await _verifyLiveCwdAndParents({
    workspace,
    ctx,
    planning,
    parentSegments: admitted.segments.slice(0, -1),
    nestedRepoChecker: options.nestedRepoChecker,
    assertLive,
  });
  const liveLeafStats = await lstat(admitted.canonicalPath, { bigint: true });
  const liveCanonicalPath = await realpath(admitted.canonicalPath);
  assertLive();
  const matchesLiveLeaf =
    readContextCwd(ctx) === liveRawCwd &&
    isStrictLeafInsideWorkspace({
      workspace,
      leafPath: admitted.canonicalPath,
      canonicalPath: liveCanonicalPath,
    }) &&
    !liveLeafStats.isSymbolicLink() &&
    liveLeafStats.isFile() &&
    liveLeafStats.nlink === 1n &&
    areIdentitiesEqual({
      left: { dev: liveLeafStats.dev, ino: liveLeafStats.ino },
      right: { dev: openedStats.dev, ino: openedStats.ino },
    });
  if (!matchesLiveLeaf) {
    throw new Error(
      "Blocked planning read: target containment or identity changed on open.",
    );
  }
  return openedStats;
}

/** Wraps non-abort verification failures as sanitized blocked-read errors. */
function _toBlockedPlanningReadError(error: unknown): Error {
  if (error instanceof Error) {
    if (
      error.message === "Operation aborted" ||
      error.message.startsWith("Blocked planning read:")
    ) {
      return error;
    }
    return new Error(`Blocked planning read: ${error.message}`, {
      cause: error,
    });
  }
  return new Error(
    "Blocked planning read: target file verification could not be completed.",
    { cause: error },
  );
}

/** Opens `targetPath` strictly with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`. */
async function _openNoFollowHandle(
  options: Readonly<{ openReadFileFn: typeof open; targetPath: string }>,
): Promise<FileHandle> {
  const openFlags =
    fsConstants.O_RDONLY |
    fsConstants.O_NOFOLLOW |
    (fsConstants.O_NONBLOCK ?? 0);
  try {
    return await options.openReadFileFn(options.targetPath, openFlags);
  } catch (error: unknown) {
    throw new Error(
      "Blocked planning read: unable to open verified single-link regular file.",
      { cause: error },
    );
  }
}

/** Opens the admitted leaf with `O_NOFOLLOW | O_NONBLOCK` and verifies it. */
async function _openVerifiedPlanningReadHandle(
  options: Readonly<{
    workspace: Workspace;
    ctx: ExtensionToolContext;
    planning: PlanningGuardRuntime;
    admitted: Readonly<AdmittedPlanningRead>;
    assertLive: () => void;
  }>,
): Promise<{ fileHandle: FileHandle; openedStats: BigIntStats }> {
  const { workspace, ctx, planning, admitted, assertLive } = options;
  const nestedRepoChecker = createNestedRepoChecker(planning.gitEnv);
  try {
    await _verifyLiveCwdAndParents({
      workspace,
      ctx,
      planning,
      parentSegments: admitted.segments.slice(0, -1),
      nestedRepoChecker,
      assertLive,
    });
  } catch (error: unknown) {
    throw _toBlockedPlanningReadError(error);
  }
  const fileHandle = await _openNoFollowHandle({
    openReadFileFn: planning.openReadFileFn,
    targetPath: admitted.canonicalPath,
  });
  try {
    const openedStats = await _verifyOpenedHandleBeforeRead({
      fileHandle,
      workspace,
      ctx,
      planning,
      admitted,
      nestedRepoChecker,
      assertLive,
    });
    return { fileHandle, openedStats };
  } catch (error: unknown) {
    await fileHandle.close().catch(() => {
      return undefined;
    });
    throw _toBlockedPlanningReadError(error);
  }
}

/** Wraps handle I/O so `closeHandle` waits for any active read to settle. */
function _createSerializedHandleController(fileHandle: FileHandle): {
  runIo: <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;
  closeHandle: () => Promise<void>;
} {
  let isClosed = false;
  let activeIo: Promise<unknown> | undefined;
  return {
    runIo: async <TResult>(
      operation: () => Promise<TResult>,
    ): Promise<TResult> => {
      if (isClosed) {
        throw new Error("Operation aborted");
      }
      const work = operation();
      activeIo = work;
      try {
        return await work;
      } finally {
        if (activeIo === work) {
          activeIo = undefined;
        }
      }
    },
    closeHandle: async (): Promise<void> => {
      isClosed = true;
      if (activeIo !== undefined) {
        await activeIo.catch(() => {
          return undefined;
        });
      }
      await fileHandle.close();
    },
  };
}

/** Reads positional chunks from `fileHandle` up to `expectedSize`. */
async function _readHandleBufferToLimit(
  options: Readonly<{
    fileHandle: FileHandle;
    expectedSize: number;
    runIo: <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;
    assertLive: () => void;
    chunks: Buffer[];
    position: number;
  }>,
): Promise<Buffer> {
  const { fileHandle, expectedSize, runIo, assertLive, chunks, position } =
    options;
  assertLive();
  if (position >= expectedSize) {
    return Buffer.concat(chunks, position);
  }
  const bytesToRead = Math.min(_READ_CHUNK_BYTES, expectedSize - position);
  const chunkBuffer = Buffer.allocUnsafe(bytesToRead);
  const { bytesRead } = await runIo(() => {
    return fileHandle.read(chunkBuffer, 0, bytesToRead, position);
  });
  assertLive();
  if (bytesRead === 0) {
    return Buffer.concat(chunks, position);
  }
  const nextPosition = position + bytesRead;
  if (nextPosition > MAX_CHECKPOINT_BYTES || nextPosition > expectedSize) {
    throw new Error("Blocked planning read: file exceeded size bound.");
  }
  chunks.push(chunkBuffer.subarray(0, bytesRead));
  return _readHandleBufferToLimit({ ...options, position: nextPosition });
}

/** Builds a post-read `fstat` verifier for one opened regular file handle. */
function _createHandleIntactVerifier(
  options: Readonly<{
    fileHandle: FileHandle;
    openedStats: BigIntStats;
    runIo: <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;
    assertLive: () => void;
  }>,
): () => Promise<void> {
  const { fileHandle, openedStats, runIo, assertLive } = options;
  return async (): Promise<void> => {
    assertLive();
    const afterStats = await runIo(() => {
      return fileHandle.stat({ bigint: true });
    });
    assertLive();
    const intact =
      !afterStats.isSymbolicLink() &&
      afterStats.isFile() &&
      afterStats.nlink <= 1n &&
      afterStats.dev === openedStats.dev &&
      afterStats.ino === openedStats.ino;
    if (!intact) {
      throw new Error(
        "Blocked planning read: verified file handle changed during read.",
      );
    }
  };
}

/** Sniffs image MIME type from offset `0` of one already opened handle. */
async function _sniffHandleImageMimeType(
  options: Readonly<{
    fileHandle: FileHandle;
    expectedSize: number;
    runIo: <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;
    assertLive: () => void;
  }>,
): Promise<string | null> {
  const { fileHandle, expectedSize, runIo, assertLive } = options;
  assertLive();
  if (expectedSize === 0) {
    return null;
  }
  const sniffLength = Math.min(_IMAGE_TYPE_SNIFF_BYTES, expectedSize);
  const sniffBuffer = Buffer.allocUnsafe(sniffLength);
  const { bytesRead } = await runIo(() => {
    return fileHandle.read(sniffBuffer, 0, sniffLength, 0);
  });
  assertLive();
  return detectSupportedImageMimeTypeFromBuffer(
    sniffBuffer.subarray(0, bytesRead),
  );
}

/** Builds `ReadOperations` bound exclusively to one verified `FileHandle`. */
function _createPinnedReadOperations(
  options: Readonly<{
    fileHandle: FileHandle;
    openedStats: BigIntStats;
    assertLive: () => void;
  }>,
): PinnedReadOperationsBundle {
  const { fileHandle, openedStats, assertLive } = options;
  const expectedSize = Number(openedStats.size);
  const { runIo, closeHandle } = _createSerializedHandleController(fileHandle);
  const assertHandleIntact = _createHandleIntactVerifier({
    fileHandle,
    openedStats,
    runIo,
    assertLive,
  });
  const operations: ReadOperations = {
    access: async () => {
      assertLive();
    },
    detectImageMimeType: () => {
      return _sniffHandleImageMimeType({
        fileHandle,
        expectedSize,
        runIo,
        assertLive,
      });
    },
    readFile: async () => {
      const buffer = await _readHandleBufferToLimit({
        fileHandle,
        expectedSize,
        runIo,
        assertLive,
        chunks: [],
        position: 0,
      });
      await assertHandleIntact();
      return buffer;
    },
    createReadStream: (_absolutePath, streamOptions) => {
      return _createPinnedReadChunkStream({
        fileHandle,
        expectedSize,
        streamSignal: streamOptions.signal,
        runIo,
        assertLive,
        assertHandleIntact,
      });
    },
  };
  return { operations, closeHandle };
}

/** Streams positional chunks from a verified open `FileHandle`. */
async function* _createPinnedReadChunkStream(
  options: Readonly<{
    fileHandle: FileHandle;
    expectedSize: number;
    streamSignal: AbortSignal | undefined;
    runIo: <TResult>(operation: () => Promise<TResult>) => Promise<TResult>;
    assertLive: () => void;
    assertHandleIntact: () => Promise<void>;
  }>,
): AsyncGenerator<Uint8Array> {
  const { fileHandle, expectedSize, streamSignal, runIo, assertLive } = options;
  let position = 0;
  while (position < expectedSize) {
    if (streamSignal?.aborted) {
      throw new Error("Operation aborted");
    }
    assertLive();
    const bytesToRead = Math.min(_READ_CHUNK_BYTES, expectedSize - position);
    const chunkBuffer = Buffer.allocUnsafe(bytesToRead);
    const { bytesRead } = await runIo(() => {
      return fileHandle.read(chunkBuffer, 0, bytesToRead, position);
    });
    if (streamSignal?.aborted) {
      throw new Error("Operation aborted");
    }
    assertLive();
    if (bytesRead === 0) {
      break;
    }
    position += bytesRead;
    yield chunkBuffer.subarray(0, bytesRead);
  }
  await options.assertHandleIntact();
}

/** Runs pi's stock `read` executor over `operations` and closes the handle. */
async function _runStockReaderAndCloseHandle(
  options: Readonly<{
    workspaceCwd: string;
    operations: ReadOperations;
    closeHandle: () => Promise<void>;
    assertLive: () => void;
    call: Readonly<ExecutePinnedPlanningReadOptions>;
  }>,
): Promise<AgentToolResult<ReadToolDetails | undefined>> {
  const { workspaceCwd, operations, closeHandle, assertLive, call } = options;
  let hasPrimaryError = false;
  try {
    const stockReader = createReadToolDefinition(workspaceCwd, { operations });
    const result = await stockReader.execute(
      call.toolCallId,
      call.params,
      call.signal,
      call.onUpdate,
      call.ctx,
    );
    assertLive();
    return result;
  } catch (error: unknown) {
    hasPrimaryError = true;
    throw error;
  } finally {
    if (hasPrimaryError) {
      await closeHandle().catch(() => {
        return undefined;
      });
    } else {
      await closeHandle();
    }
  }
}

/** Executes one stock `read` call strictly from a verified open handle. */
async function _executePinnedPlanningRead(
  options: Readonly<ExecutePinnedPlanningReadOptions>,
): Promise<AgentToolResult<ReadToolDetails | undefined>> {
  const { planning, run, workspace, admitted, assertLive } =
    _resolveAndConsumeAdmittedRead(options);
  return run.trackInFlight(
    (async (): Promise<AgentToolResult<ReadToolDetails | undefined>> => {
      const { fileHandle, openedStats } = await _openVerifiedPlanningReadHandle(
        {
          workspace,
          ctx: options.ctx,
          planning,
          admitted,
          assertLive,
        },
      );
      const { operations, closeHandle } = _createPinnedReadOperations({
        fileHandle,
        openedStats,
        assertLive,
      });
      return _runStockReaderAndCloseHandle({
        workspaceCwd: workspace.cwd,
        operations,
        closeHandle,
        assertLive,
        call: options,
      });
    })(),
  );
}

/**
 * Creates pi 1.8.0's stock `read` tool definition with execution bound to a
 * verified `O_NOFOLLOW` single-link regular-file handle for planning mode.
 *
 * Preserves pi's exact tool name, description, parameters, prompt snippet,
 * guidelines, output schema, paging, truncation, image processing, and
 * renderers while closing every handle on all outcomes.
 */
export function createPinnedPlanningReadTool(
  options: Readonly<CreatePinnedPlanningReadToolOptions>,
): ReturnType<typeof createReadToolDefinition> {
  const baseDefinition = createReadToolDefinition(options.fallbackCwd ?? "");
  return {
    ...baseDefinition,
    execute: (toolCallId, params, signal, onUpdate, ctx) => {
      return _executePinnedPlanningRead({
        toolContext: options.toolContext,
        toolCallId,
        params,
        signal,
        onUpdate,
        ctx,
      });
    },
  };
}
