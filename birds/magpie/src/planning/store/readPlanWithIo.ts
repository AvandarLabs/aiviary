import { join } from "node:path";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import { createDecimalIdentityFromFileIdentity } from "../sharedHelpers/fileIdentityHelpers.ts";
import type {
  ApprovalReceipt,
  EffectivePlanStoreIo,
  PinnedFileRef,
  PlanProgressRecord,
  PlanState,
  ReadPlanWithIoOptions,
  SavedPlan,
  VerifiedDecisionRead,
  VerifiedDraftRead,
  VerifiedPlanDirectories,
} from "./store.types.ts";
import {
  DECISION_FILENAME,
  DRAFT_FILENAME,
  PROGRESS_FILENAME,
} from "./store.constants.ts";
import {
  assertCleanRunDirectoryEntries,
  assertNoBlockingMarker,
  assertPlanDirectoryChain,
  assertPrivatePlanFileOnDisk,
} from "./storeDirectoryHelpers.ts";
import { assertValidPlanRunId } from "./storePrimitivesHelpers.ts";
import {
  readOptionalDraftAndDecision,
  readValidatedProgressFile,
} from "./storeReadRecordHelpers.ts";

type PostReadIntegrityOptions = {
  scope: WorkspaceScope;
  runId: string;
  directories: VerifiedPlanDirectories;
  progressRef: PinnedFileRef;
  progressBytes: bigint;
  draftResult: VerifiedDraftRead | undefined;
  decisionResult: VerifiedDecisionRead | undefined;
  allowLock: boolean;
  io: EffectivePlanStoreIo;
};

type AssembleSavedPlanOptions = {
  runId: string;
  directories: VerifiedPlanDirectories;
  progress: PlanProgressRecord;
  progressRef: PinnedFileRef;
  draftResult: VerifiedDraftRead | undefined;
  decisionResult: VerifiedDecisionRead | undefined;
};

/** Verifies directory chain, marker absence, and clean directory entries. */
async function _assertRunDirectoryClean(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    expectedPlansIdentity?: Readonly<FileIdentity>;
    expectedRunIdentity?: Readonly<FileIdentity>;
    allowLock: boolean;
    io: EffectivePlanStoreIo;
  }>,
): Promise<VerifiedPlanDirectories> {
  const directories = await assertPlanDirectoryChain({
    scope: options.scope,
    runId: options.runId,
    expectedPlansIdentity: options.expectedPlansIdentity,
    expectedRunIdentity: options.expectedRunIdentity,
    io: options.io,
  });
  await assertNoBlockingMarker({
    runDirectory: directories.runDirectory,
    runId: options.runId,
    io: options.io,
  });
  await assertCleanRunDirectoryEntries({
    runDirectory: directories.runDirectory,
    runId: options.runId,
    allowLock: options.allowLock,
    io: options.io,
  });
  return directories;
}

/** Rechecks private dirs, clean entries, and file path stats after reading. */
async function _assertPostReadIntegrity(
  options: Readonly<PostReadIntegrityOptions>,
): Promise<void> {
  await _assertRunDirectoryClean({
    scope: options.scope,
    runId: options.runId,
    expectedPlansIdentity: options.directories.plansDirectoryIdentity,
    expectedRunIdentity: options.directories.runDirectoryIdentity,
    allowLock: options.allowLock,
    io: options.io,
  });
  await assertPrivatePlanFileOnDisk({
    filePath: join(options.directories.runDirectory, PROGRESS_FILENAME),
    label: "planning progress",
    expectedIdentity: options.progressRef.identity,
    expectedSize: options.progressBytes,
    io: options.io,
  });
  if (options.draftResult !== undefined) {
    await assertPrivatePlanFileOnDisk({
      filePath: join(options.directories.runDirectory, DRAFT_FILENAME),
      label: "planning draft",
      expectedIdentity: options.draftResult.fileRef.identity,
      expectedSize: options.draftResult.byteLength,
      io: options.io,
    });
  }
  if (options.decisionResult !== undefined) {
    await assertPrivatePlanFileOnDisk({
      filePath: join(options.directories.runDirectory, DECISION_FILENAME),
      label: "planning decision",
      expectedIdentity: options.decisionResult.fileRef.identity,
      expectedSize: options.decisionResult.byteLength,
      io: options.io,
    });
  }
}

/** Computes lifecycle state and optional approval receipt from disk state. */
function _getPlanStateAndReceipt(
  options: Readonly<{
    draftResult: VerifiedDraftRead | undefined;
    decisionResult: VerifiedDecisionRead | undefined;
  }>,
): { state: PlanState; receipt: ApprovalReceipt | undefined } {
  const { draftResult, decisionResult } = options;
  const state: PlanState =
    decisionResult !== undefined
      ? decisionResult.decision.decision
      : draftResult !== undefined
        ? "pending"
        : "questions";
  const receipt: ApprovalReceipt | undefined =
    state === "approved" &&
    decisionResult !== undefined &&
    decisionResult.decision.decision === "approved" &&
    draftResult !== undefined
      ? { ...decisionResult.decision, decision: "approved" }
      : undefined;
  return { state, receipt };
}

/** Assembles a verified `SavedPlan`, yielding `receipt` only when approved. */
function _assembleSavedPlan(
  options: Readonly<AssembleSavedPlanOptions>,
): SavedPlan {
  const { draftResult, decisionResult } = options;
  const { state, receipt } = _getPlanStateAndReceipt({
    draftResult,
    decisionResult,
  });
  return {
    runId: options.runId,
    state,
    directories: {
      plansDirectoryIdentity: createDecimalIdentityFromFileIdentity(
        options.directories.plansDirectoryIdentity,
      ),
      runDirectoryIdentity: createDecimalIdentityFromFileIdentity(
        options.directories.runDirectoryIdentity,
      ),
    },
    files: {
      progress: options.progressRef,
      ...(draftResult !== undefined ? { draft: draftResult.fileRef } : {}),
      ...(decisionResult !== undefined
        ? { decision: decisionResult.fileRef }
        : {}),
    },
    progress: options.progress,
    ...(draftResult !== undefined
      ? {
          draft: draftResult.draft,
          draftSha256: draftResult.fileRef.sha256,
          coverage: draftResult.coverage,
        }
      : {}),
    ...(decisionResult !== undefined
      ? { decision: decisionResult.decision }
      : {}),
    ...(receipt !== undefined ? { receipt } : {}),
  };
}

/**
 * Reads and verifies one saved planning run from disk without acquiring a lock.
 *
 * Shared by `readPlan`, lock-serialized update checks, and decision modules.
 */
export async function readPlanWithIo(
  options: Readonly<ReadPlanWithIoOptions>,
): Promise<SavedPlan> {
  const runId = assertValidPlanRunId(options.id);
  const allowLock = options.allowLock ?? false;
  const directories = await _assertRunDirectoryClean({
    scope: options.scope,
    runId,
    expectedPlansIdentity: options.expectedPlansIdentity,
    expectedRunIdentity: options.expectedRunIdentity,
    allowLock,
    io: options.io,
  });
  const { progress, progressRef, progressBytes } =
    await readValidatedProgressFile({
      scope: options.scope,
      runId,
      runDirectory: directories.runDirectory,
      io: options.io,
    });
  const { draftResult, decisionResult } = await readOptionalDraftAndDecision({
    runDirectory: directories.runDirectory,
    progress,
    io: options.io,
  });
  const readSummary = {
    runId,
    directories,
    progress,
    progressRef,
    draftResult,
    decisionResult,
  };
  await _assertPostReadIntegrity({
    scope: options.scope,
    progressBytes,
    allowLock,
    io: options.io,
    ...readSummary,
  });
  return _assembleSavedPlan(readSummary);
}
