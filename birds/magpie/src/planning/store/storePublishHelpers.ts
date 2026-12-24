import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import {
  publishExclusiveRecordFile,
  replaceRecordFile,
} from "../../privateRecords/recordPublishHelpers.ts";
import {
  createPlanRecordRef,
  createRecordLockFromPlan,
} from "./planRecordHelpers.ts";
import type {
  EffectivePlanStoreIo,
  HeldPlanLock,
  PublishExclusivePlanFileOptions,
} from "./store.types.ts";
import { MAX_PROGRESS_BYTES, PROGRESS_FILENAME } from "./store.constants.ts";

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
  return replaceRecordFile({
    ref: createPlanRecordRef(options),
    lock: createRecordLockFromPlan(options.lock),
    fileName: PROGRESS_FILENAME,
    payload: options.payload,
    maxBytes: MAX_PROGRESS_BYTES,
    io: options.io,
  });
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
  return publishExclusiveRecordFile({
    ref: createPlanRecordRef(options),
    lock: createRecordLockFromPlan(options.lock),
    fileName: options.fileName,
    filePrefix: options.filePrefix,
    payload: options.payload,
    maxBytes: options.maxBytes,
    signal: options.signal,
    io: options.io,
    beforeLink: options.beforeLink,
  });
}
