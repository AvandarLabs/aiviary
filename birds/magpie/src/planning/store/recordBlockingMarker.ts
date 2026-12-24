import { constants as fsConstants } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { assertPrivateRegularFileStats } from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { PLANNING_RECORD_VERSION } from "../records/recordsPathHelpers.ts";
import type {
  EffectivePlanStoreIo,
  VerifiedPlanDirectories,
} from "./store.types.ts";
import {
  BLOCKING_MARKER_FILENAME,
  PRIVATE_FILE_MODE,
} from "./store.constants.ts";
import {
  assertPlanDirectoryChain,
  syncPrivateDirectory,
  writeAllFileBytes,
} from "./storeDirectoryHelpers.ts";

/** Best-effort opens, verifies, writes, and syncs `.publication-blocked`. */
async function _writeBlockingMarkerFile(
  options: Readonly<{
    markerPath: string;
    payload: Buffer;
    io: EffectivePlanStoreIo;
  }>,
): Promise<boolean> {
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW;
  let handle: FileHandle | undefined;
  try {
    handle = await options.io.open(
      options.markerPath,
      flags,
      PRIVATE_FILE_MODE,
    );
    assertPrivateRegularFileStats({
      stats: await handle.stat({ bigint: true }),
      label: "planning blocking marker",
    });
    await writeAllFileBytes({ fileHandle: handle, payload: options.payload });
    await handle.sync();
    return true;
  } catch {
    return false;
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => {
        return undefined;
      });
    }
  }
}

/** Encodes the JSON payload written into `.publication-blocked`. */
function _buildBlockingMarkerPayload(
  options: Readonly<{ runId: string; stage: string }>,
): Buffer {
  return Buffer.from(
    `${JSON.stringify({
      version: PLANNING_RECORD_VERSION,
      runId: options.runId,
      stage: options.stage,
      recordedAt: new Date().toISOString(),
    })}\n`,
    "utf8",
  );
}

/** Verifies `directories` still match expected identities without throwing. */
async function _isPlanDirectoryChainIntact(
  options: Readonly<{
    scope: WorkspaceScope;
    directories: VerifiedPlanDirectories;
    runId: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<boolean> {
  try {
    await assertPlanDirectoryChain({
      scope: options.scope,
      runId: options.runId,
      expectedPlansIdentity: options.directories.plansDirectoryIdentity,
      expectedRunIdentity: options.directories.runDirectoryIdentity,
      io: options.io,
    });
    return true;
  } catch {
    return false;
  }
}

/** Syncs `runDirectory` and confirms `.publication-blocked` is intact. */
async function _syncAndVerifyBlockingMarker(
  options: Readonly<{
    scope: WorkspaceScope;
    directories: VerifiedPlanDirectories;
    runId: string;
    markerPath: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<boolean> {
  try {
    await syncPrivateDirectory({
      directoryPath: options.directories.runDirectory,
      expectedIdentity: options.directories.runDirectoryIdentity,
      label: "plan run directory",
      io: options.io,
    });
  } catch {
    return false;
  }
  if (!(await _isPlanDirectoryChainIntact(options))) {
    return false;
  }
  try {
    const markerStats = await options.io.lstat(options.markerPath, {
      bigint: true,
    });
    assertPrivateRegularFileStats({
      stats: markerStats,
      label: "planning blocking marker",
    });
    return true;
  } catch {
    return false;
  }
}

/** Verifies parent dir chain, writes, and fsyncs `.publication-blocked`. */
export async function recordBlockingMarker(
  options: Readonly<{
    scope: WorkspaceScope;
    directories: VerifiedPlanDirectories;
    runId: string;
    stage: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<boolean> {
  if (!(await _isPlanDirectoryChainIntact(options))) {
    return false;
  }
  const markerPath = join(
    options.directories.runDirectory,
    BLOCKING_MARKER_FILENAME,
  );
  const wroteAndSynced = await _writeBlockingMarkerFile({
    markerPath,
    payload: _buildBlockingMarkerPayload({
      runId: options.runId,
      stage: options.stage,
    }),
    io: options.io,
  });
  if (!wroteAndSynced) {
    return false;
  }
  return _syncAndVerifyBlockingMarker({ ...options, markerPath });
}
