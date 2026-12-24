import { createHash } from "node:crypto";
import { join } from "node:path";
import { assertPrivateRegularFileStats } from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import type {
  EffectivePlanStoreIo,
  HeldPlanLock,
  PublishExclusivePlanFileOptions,
} from "./store.types.ts";
import { MAX_PROGRESS_BYTES, PROGRESS_FILENAME } from "./store.constants.ts";
import { syncPrivateDirectory } from "./storeDirectoryHelpers.ts";
import {
  assertStagedPlanTempFile,
  cleanupFailedPlanTempFile,
  unlinkPublishedPlanTempFile,
  writeSyncedPlanTempFile,
} from "./storeTempFileHelpers.ts";
import { assertHeldLockIntact } from "./storeLockHelpers.ts";

type SubmitExclusiveLinkOptions = {
  scope: WorkspaceScope;
  runId: string;
  lock: HeldPlanLock;
  tempPath: string;
  identity: FileIdentity;
  targetPath: string;
  filePrefix: string;
  payload: Buffer;
  maxBytes: number;
  beforeLink?: () => Promise<void> | void;
  signal?: AbortSignal;
  io: EffectivePlanStoreIo;
};

/** Syncs `runDirectory`, verifies published path stats, and hashes bytes. */
async function _syncAndVerifyPublishedFile(
  options: Readonly<{
    runDirectory: string;
    runDirectoryIdentity: FileIdentity;
    targetPath: string;
    label: string;
    identity: FileIdentity;
    payload: Buffer;
    io: EffectivePlanStoreIo;
  }>,
): Promise<{ identity: FileIdentity; sha256: string }> {
  await syncPrivateDirectory({
    directoryPath: options.runDirectory,
    expectedIdentity: options.runDirectoryIdentity,
    label: "plan run directory",
    io: options.io,
  });
  const publishedStats = await options.io.lstat(options.targetPath, {
    bigint: true,
  });
  assertPrivateRegularFileStats({
    stats: publishedStats,
    label: options.label,
    expectedIdentity: options.identity,
    expectedSize: BigInt(options.payload.byteLength),
  });
  return {
    identity: options.identity,
    sha256: createHash("sha256").update(options.payload).digest("hex"),
  };
}

/** Runs pre-publish checks and cleans up the temp file cleanly on failure. */
async function _assertReadyBeforePublish(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    lock: HeldPlanLock;
    tempPath: string;
    identity: FileIdentity;
    beforePublish?: () => Promise<void> | void;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  try {
    await options.beforePublish?.();
    await assertHeldLockIntact({
      scope: options.scope,
      runId: options.runId,
      lock: options.lock,
      io: options.io,
    });
  } catch (error: unknown) {
    await cleanupFailedPlanTempFile({
      scope: options.scope,
      runId: options.runId,
      identity: options.identity,
      tempPath: options.tempPath,
      wasCreated: true,
      lock: options.lock,
      io: options.io,
    });
    throw error;
  }
}

/** Atomically replaces `progress.json` via synced temp, rename, and sync. */
export async function replaceProgressAtomically(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    lock: HeldPlanLock;
    payload: Buffer;
    io: EffectivePlanStoreIo;
  }>,
): Promise<{ identity: FileIdentity; sha256: string }> {
  const { tempPath, identity } = await writeSyncedPlanTempFile({
    scope: options.scope,
    runId: options.runId,
    lock: options.lock,
    filePrefix: "progress",
    payload: options.payload,
    maxBytes: MAX_PROGRESS_BYTES,
    io: options.io,
  });
  await _assertReadyBeforePublish({
    scope: options.scope,
    runId: options.runId,
    lock: options.lock,
    tempPath,
    identity,
    io: options.io,
  });
  const targetPath = join(
    options.lock.directories.runDirectory,
    PROGRESS_FILENAME,
  );
  options.lock.markAmbiguous("progress-publish");
  await options.io.rename(tempPath, targetPath);
  return _syncAndVerifyPublishedFile({
    runDirectory: options.lock.directories.runDirectory,
    runDirectoryIdentity: options.lock.directories.runDirectoryIdentity,
    targetPath,
    label: "planning progress",
    identity,
    payload: options.payload,
    io: options.io,
  });
}

/**
 * Runs pre-link validations, samples `signal` synchronously inside temp-file
 * cleanup protection, and submits the exclusive `link()` commit point.
 */
async function _validateAndSubmitExclusiveLink(
  options: Readonly<SubmitExclusiveLinkOptions>,
): Promise<void> {
  let linkPromise: Promise<void>;
  let submitted = false;
  try {
    await options.beforeLink?.();
    await assertStagedPlanTempFile(options);
    await assertHeldLockIntact({
      scope: options.scope,
      runId: options.runId,
      lock: options.lock,
      io: options.io,
    });
    if (options.signal?.aborted) {
      throw new Error(
        `Planning ${options.filePrefix} cancelled before publication.`,
        { cause: options.signal.reason },
      );
    }
    options.lock.markAmbiguous(`${options.filePrefix}-publish`);
    submitted = true;
    linkPromise = options.io.link(options.tempPath, options.targetPath);
  } catch (error: unknown) {
    if (!submitted) {
      await cleanupFailedPlanTempFile({
        scope: options.scope,
        runId: options.runId,
        identity: options.identity,
        tempPath: options.tempPath,
        wasCreated: true,
        lock: options.lock,
        io: options.io,
      });
    }
    throw error;
  }
  await linkPromise;
}

/**
 * Publishes an immutable private file (`draft.json` or `decision.json`)
 * exclusively under the held lock via synced temp file, `link`, `unlink`, and
 * directory sync without ever overwriting an existing target.
 *
 * The synchronous `link()` submission after final lock validation is the
 * publication commit point: cancellations sampled before it clean up the temp
 * file without creating the target or blocking marker.
 */
export async function publishExclusivePlanFile(
  options: Readonly<PublishExclusivePlanFileOptions>,
): Promise<{ identity: FileIdentity; sha256: string }> {
  const { tempPath, identity } = await writeSyncedPlanTempFile({
    scope: options.scope,
    runId: options.runId,
    lock: options.lock,
    filePrefix: options.filePrefix,
    payload: options.payload,
    maxBytes: options.maxBytes,
    io: options.io,
  });
  const targetPath = join(
    options.lock.directories.runDirectory,
    options.fileName,
  );
  const publication = {
    ...options,
    tempPath,
    identity,
    targetPath,
  };
  await _validateAndSubmitExclusiveLink(publication);
  await unlinkPublishedPlanTempFile(publication);
  return _syncAndVerifyPublishedFile({
    runDirectory: options.lock.directories.runDirectory,
    runDirectoryIdentity: options.lock.directories.runDirectoryIdentity,
    targetPath,
    label: `planning ${options.filePrefix}`,
    identity,
    payload: options.payload,
    io: options.io,
  });
}
