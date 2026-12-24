import { generateStorageHexId } from "../../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { createFileIdentityFromDecimalIdentity } from "../sharedHelpers/fileIdentityHelpers.ts";
import type {
  PublishDraftOptions,
  ReadPlanOptions,
  SaveProgressOptions,
  SavedPlan,
} from "./store.types.ts";
import { NEW_RUN_REMEDY } from "./store.constants.ts";
import {
  assertEligibleForDraftPublication,
  publishDraftUnderLock,
} from "./storeDraftHelpers.ts";
import { withPlanRunLock } from "./storeLockHelpers.ts";
import {
  assertValidPlanRunId,
  getPlanTimestamp,
  makeEffectivePlanStoreIo,
} from "./storePrimitivesHelpers.ts";
import {
  assertProgressUpdateValid,
  createProgressRecordFromInput,
  encodeProgressRecord,
  saveInitialProgress,
  updateExistingProgress,
} from "./storeProgressHelpers.ts";
import { readPlanWithIo } from "./readPlanWithIo.ts";
import { PLAN_PROGRESS_INPUT_SCHEMA } from "./storeSchemaHelpers.ts";
import { validateDraftAgainstChecks } from "./storeDraftDecisionSemanticsHelpers.ts";
import {
  assertProgressSemantics,
  assertScopeMatchesPlanCwd,
} from "./storeSemanticsHelpers.ts";

export type {
  ApprovalReceipt,
  DecisionKind,
  DecisionSource,
  DecisionWorkspace,
  EffectivePlanStoreIo,
  FrozenDraftRecord,
  HeldPlanLock,
  PinnedFileRef,
  PlanDecisionRecord,
  PlanDeclarations,
  PlanInputs,
  PlanProgressInput,
  PlanProgressRecord,
  PlanState,
  PlanStoreIo,
  PublishDraftOptions,
  ReadPlanOptions,
  SaveProgressOptions,
  SavedPlan,
  StoredTreeBinding,
} from "./store.types.ts";

/** Allocates a fresh 32-hex planning run ID before the first tree scan. */
export function allocatePlanRunId(): string {
  return assertValidPlanRunId(generateStorageHexId());
}

/**
 * Reads, validates, and returns a private Magpie planning run from disk under
 * `<MAGPIE_HOME>/plans/<id>/` without creating directories or modifying state.
 */
export async function readPlan(
  options: Readonly<ReadPlanOptions>,
): Promise<SavedPlan> {
  return readPlanWithIo({
    scope: options.scope,
    id: options.id,
    allowLock: false,
    io: makeEffectivePlanStoreIo(options.io),
  });
}

/**
 * Persists initial planning progress after exploration (`expected` omitted) or
 * advances saved resolutions (`expected` supplied) under an exclusive per-run
 * lock, verifying read-back from disk before returning.
 */
export async function saveProgress(
  options: Readonly<SaveProgressOptions>,
): Promise<SavedPlan> {
  const io = makeEffectivePlanStoreIo(options.io);
  const parsedInput = PLAN_PROGRESS_INPUT_SCHEMA.parse(options.progress);
  const timestamp = getPlanTimestamp(options.now);
  if (options.expected === undefined) {
    return saveInitialProgress({
      scope: options.scope,
      parsedInput,
      timestamp,
      io,
      gitEnv: options.gitEnv,
    });
  }
  const expected = options.expected;
  if (expected.state !== "questions" || expected.runId !== parsedInput.runId) {
    throw new Error(
      `Cannot update progress for run ${expected.runId} in state ${expected.state}. ${NEW_RUN_REMEDY}`,
    );
  }
  assertScopeMatchesPlanCwd({
    scope: options.scope,
    tree: expected.progress.tree,
  });
  const nextRecord = createProgressRecordFromInput({
    parsedInput,
    createdAt: expected.progress.createdAt,
    updatedAt: timestamp,
  });
  assertProgressSemantics({
    progress: nextRecord,
    expectedRunId: expected.runId,
  });
  assertProgressUpdateValid({ current: expected.progress, next: nextRecord });
  return updateExistingProgress({
    scope: options.scope,
    expected,
    nextRecord,
    payload: encodeProgressRecord(nextRecord),
    io,
    gitEnv: options.gitEnv,
  });
}

/**
 * Revalidates workspace, targets, and optional baseline under the per-run lock,
 * publishes one immutable `draft.json` exclusively, pins its `(dev, ino)` and
 * exact UTF-8 SHA-256 in `progress.json`, and returns read-back `SavedPlan`.
 */
export async function publishDraft(
  options: Readonly<PublishDraftOptions>,
): Promise<SavedPlan> {
  const { scope, expected, draft, gitEnv } = options;
  assertEligibleForDraftPublication(expected);
  assertScopeMatchesPlanCwd({ scope, tree: expected.progress.tree });
  const validatedDraft = validateDraftAgainstChecks({
    draft,
    checks: expected.progress.declarations.checks,
  });
  const publishedAt = getPlanTimestamp(options.now);
  const io = makeEffectivePlanStoreIo(options.io);
  return withPlanRunLock({
    scope,
    runId: expected.runId,
    expectedPlansIdentity: createFileIdentityFromDecimalIdentity(
      expected.directories.plansDirectoryIdentity,
    ),
    expectedRunIdentity: createFileIdentityFromDecimalIdentity(
      expected.directories.runDirectoryIdentity,
    ),
    io,
    operation: (lock) => {
      return publishDraftUnderLock({
        scope,
        expected,
        validatedDraft,
        publishedAt,
        lock,
        io,
        gitEnv,
      });
    },
  });
}
