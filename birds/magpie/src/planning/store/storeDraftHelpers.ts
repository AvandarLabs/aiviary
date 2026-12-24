import { join } from "node:path";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import type { Draft } from "../records/records.types.ts";
import { PLANNING_RECORD_VERSION } from "../records/recordsPathHelpers.ts";
import {
  createAssumptionsFromProgress,
  createSelectedApproachFromProgress,
} from "../sharedHelpers/progressDerivationHelpers.ts";
import type {
  EffectivePlanStoreIo,
  FrozenDraftRecord,
  HeldPlanLock,
  PlanProgressRecord,
  SavedPlan,
} from "./store.types.ts";
import {
  DECISION_FILENAME,
  DRAFT_FILENAME,
  MAX_DRAFT_BYTES,
  NEW_RUN_REMEDY,
  PROGRESS_FILENAME,
} from "./store.constants.ts";
import {
  assertPlanFileAbsent,
  assertPrivatePlanFileOnDisk,
} from "./storeDirectoryHelpers.ts";
import {
  arePinnedFileRefsEqual,
  createPinnedFileRefFromPublication,
} from "./storePrimitivesHelpers.ts";
import { encodeProgressRecord } from "./storeProgressHelpers.ts";
import {
  publishExclusivePlanFile,
  replaceProgressAtomically,
} from "./storePublishHelpers.ts";
import { readPlanWithIo } from "./readPlanWithIo.ts";
import { revalidateWorkspaceAndBaseline } from "./revalidateWorkspaceAndBaseline.ts";
import {
  FROZEN_DRAFT_RECORD_SCHEMA,
  PLAN_PROGRESS_RECORD_SCHEMA,
} from "./storeSchemaHelpers.ts";
import { collectDraftTargetFiles } from "./storeDraftDecisionSemanticsHelpers.ts";
import { assertMatchesExpectedPlan } from "./storeSemanticsHelpers.ts";

/** Options for publishing a validated draft under the held per-run lock. */
export type PublishDraftUnderLockOptions = {
  scope: WorkspaceScope;
  expected: Readonly<SavedPlan>;
  validatedDraft: Readonly<Draft>;
  publishedAt: string;
  lock: HeldPlanLock;
  io: EffectivePlanStoreIo;
  gitEnv?: Record<string, string>;
};

/** Creates a validated controller-bound `FrozenDraftRecord`. */
function _createFrozenDraftRecord(
  options: Readonly<{
    progress: Readonly<PlanProgressRecord>;
    draft: Readonly<Draft>;
    publishedAt: string;
  }>,
): FrozenDraftRecord {
  const { progress, draft, publishedAt } = options;
  const selectedApproach = createSelectedApproachFromProgress({
    progress,
    strict: true,
  });
  const assumptions = createAssumptionsFromProgress({
    progress,
    strict: true,
  });
  return FROZEN_DRAFT_RECORD_SCHEMA.parse({
    version: PLANNING_RECORD_VERSION,
    runId: progress.runId,
    publishedAt,
    inputs: progress.inputs,
    tree: progress.tree,
    declarations: progress.declarations,
    ...(progress.baseline !== undefined ? { baseline: progress.baseline } : {}),
    findings: progress.findings,
    questions: progress.questions,
    resolutions: progress.resolutions,
    ...(selectedApproach !== undefined ? { selectedApproach } : {}),
    assumptions,
    spec: {
      goal: progress.inputs.goal,
      criteria: draft.spec.criteria,
      exclusions: draft.spec.exclusions,
    },
    plan: draft.plan,
  });
}

/** Verifies a run is still in `questions` state with all answers filled. */
export function assertEligibleForDraftPublication(
  plan: Readonly<SavedPlan>,
): void {
  if (plan.state !== "questions" || plan.progress.draftPin !== undefined) {
    throw new Error(
      `Cannot publish draft for run ${plan.runId} in state ${plan.state}. ${NEW_RUN_REMEDY}`,
    );
  }
  if (plan.progress.resolutions.length !== plan.progress.questions.length) {
    throw new Error(
      "All planning questions must be resolved before publishing a draft.",
    );
  }
}

/** Verifies read-back `SavedPlan` after `publishDraft` is pending and exact. */
function _assertPublishedDraftReadBackMatches(
  options: Readonly<{
    saved: Readonly<SavedPlan>;
    publishedProgress: Readonly<{ identity: FileIdentity; sha256: string }>;
    publishedDraft: Readonly<{ identity: FileIdentity; sha256: string }>;
  }>,
): void {
  const { saved, publishedProgress, publishedDraft } = options;
  if (
    saved.state !== "pending" ||
    saved.files.decision !== undefined ||
    saved.decision !== undefined ||
    saved.receipt !== undefined ||
    saved.draftSha256 !== publishedDraft.sha256 ||
    !arePinnedFileRefsEqual({
      left: saved.files.progress,
      right: createPinnedFileRefFromPublication(publishedProgress),
    }) ||
    !arePinnedFileRefsEqual({
      left: saved.files.draft,
      right: createPinnedFileRefFromPublication(publishedDraft),
    })
  ) {
    throw new Error(
      "Read-back frozen draft state, identity, or SHA-256 mismatch.",
    );
  }
}

/** Pins a freshly published `draft.json` inside `progress.json` and rereads. */
async function _pinPublishedDraftAndReadBack(
  options: Readonly<{
    scope: WorkspaceScope;
    current: Readonly<SavedPlan>;
    publishedDraft: Readonly<{ identity: FileIdentity; sha256: string }>;
    publishedAt: string;
    lock: HeldPlanLock;
    io: EffectivePlanStoreIo;
  }>,
): Promise<SavedPlan> {
  const { scope, current, publishedDraft, publishedAt, lock, io } = options;
  lock.markAmbiguous("draft-pin-update");
  const pinnedProgress = PLAN_PROGRESS_RECORD_SCHEMA.parse({
    ...current.progress,
    updatedAt: publishedAt,
    draftPin: createPinnedFileRefFromPublication(publishedDraft),
  });
  const publishedProgress = await replaceProgressAtomically({
    scope,
    runId: current.runId,
    lock,
    payload: encodeProgressRecord(pinnedProgress),
    io,
  });
  const saved = await readPlanWithIo({
    scope,
    id: current.runId,
    expectedPlansIdentity: lock.directories.plansDirectoryIdentity,
    expectedRunIdentity: lock.directories.runDirectoryIdentity,
    allowLock: true,
    io,
  });
  _assertPublishedDraftReadBackMatches({
    saved,
    publishedProgress,
    publishedDraft,
  });
  return saved;
}

/** Rereads and revalidates workspace, targets, and baseline before draft. */
async function _loadAndRevalidateForDraftPublish(
  options: Readonly<PublishDraftUnderLockOptions>,
): Promise<SavedPlan> {
  const { scope, expected, validatedDraft, lock, io, gitEnv } = options;
  const current = await readPlanWithIo({
    scope,
    id: expected.runId,
    expectedPlansIdentity: lock.directories.plansDirectoryIdentity,
    expectedRunIdentity: lock.directories.runDirectoryIdentity,
    allowLock: true,
    io,
  });
  assertMatchesExpectedPlan({ current, expected });
  assertEligibleForDraftPublication(current);
  await revalidateWorkspaceAndBaseline({
    scope,
    runId: current.runId,
    tree: current.progress.tree,
    declarations: current.progress.declarations,
    baseline: current.progress.baseline,
    targetFiles: collectDraftTargetFiles(validatedDraft),
    io,
    gitEnv,
  });
  return current;
}

/** Verifies progress identity and absent decision right before draft link. */
async function _assertCleanBeforeDraftLink(
  options: Readonly<{
    runDirectory: string;
    current: Readonly<SavedPlan>;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  await assertPrivatePlanFileOnDisk({
    filePath: join(options.runDirectory, PROGRESS_FILENAME),
    label: "planning progress",
    expectedIdentity: options.current.files.progress.identity,
    io: options.io,
  });
  await assertPlanFileAbsent({
    filePath: join(options.runDirectory, DECISION_FILENAME),
    label: "decision.json",
    io: options.io,
  });
}

/** Publishes `draft.json` exclusively, pins it in `progress.json`, rereads. */
export async function publishDraftUnderLock(
  options: Readonly<PublishDraftUnderLockOptions>,
): Promise<SavedPlan> {
  const current = await _loadAndRevalidateForDraftPublish(options);
  const frozenDraft = _createFrozenDraftRecord({
    progress: current.progress,
    draft: options.validatedDraft,
    publishedAt: options.publishedAt,
  });
  const publishedDraft = await publishExclusivePlanFile({
    scope: options.scope,
    runId: current.runId,
    lock: options.lock,
    fileName: DRAFT_FILENAME,
    filePrefix: "draft",
    payload: Buffer.from(`${JSON.stringify(frozenDraft)}\n`, "utf8"),
    maxBytes: MAX_DRAFT_BYTES,
    io: options.io,
    beforeLink: () => {
      return _assertCleanBeforeDraftLink({
        runDirectory: options.lock.directories.runDirectory,
        current,
        io: options.io,
      });
    },
  });
  return _pinPublishedDraftAndReadBack({
    scope: options.scope,
    current,
    publishedDraft,
    publishedAt: options.publishedAt,
    lock: options.lock,
    io: options.io,
  });
}
