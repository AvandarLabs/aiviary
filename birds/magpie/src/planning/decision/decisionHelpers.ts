import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { createFileIdentityFromDecimalIdentity } from "../sharedHelpers/fileIdentityHelpers.ts";
import type { EffectivePlanStoreIo, SavedPlan } from "../store/store.types.ts";
import {
  DECISION_FILENAME,
  MAX_DECISION_BYTES,
} from "../store/store.constants.ts";
import { withPlanRunLock } from "../store/storeLockHelpers.ts";
import {
  arePinnedFileRefsEqual,
  makeEffectivePlanStoreIo,
} from "../store/storePrimitivesHelpers.ts";
import { publishExclusivePlanFile } from "../store/storePublishHelpers.ts";
import { readPlanWithIo } from "../store/readPlanWithIo.ts";
import { revalidateWorkspaceAndBaseline } from "../store/revalidateWorkspaceAndBaseline.ts";
import { collectDraftTargetFiles } from "../store/storeDraftDecisionSemanticsHelpers.ts";
import type {
  DecidePlanOptions,
  DecideUnderLockOptions,
  RevalidatePlanOptions,
} from "./decision.types.ts";
import {
  assertDecisionNotAborted,
  assertDecisionReadBackMatches,
  assertReviewedFilesBeforeLink,
  encodeDecisionRecord,
  loadVerifiedPendingUnderLock,
  readAndMatchUnlockedPlan,
  validateDecideInputs,
} from "./decisionValidationHelpers.ts";

export type {
  DecidePlanOptions,
  RevalidatePlanOptions,
} from "./decision.types.ts";

type PublishDecisionOptions = Omit<DecideUnderLockOptions, "expected"> & {
  current: Readonly<SavedPlan & { draft: NonNullable<SavedPlan["draft"]> }>;
};

/**
 * Builds the post-commit interruption error naming the durable decision state
 * and directing the caller to inspect it via `--status`.
 */
export function createPostCommitInterruptError(
  options: Readonly<{ plan: Readonly<SavedPlan>; cause?: unknown }>,
): Error {
  const { plan, cause } = options;
  const outcomeLabel = plan.state === "approved" ? "approval" : "decline";
  const digestNote =
    plan.draftSha256 === undefined ? "" : ` (draft ${plan.draftSha256})`;
  return new Error(
    `Planning ${outcomeLabel} was interrupted after publication became durable for run ${plan.runId}${digestNote}. Inspect saved state with: magpie --magpie-plan --resume ${plan.runId} --status`,
    cause === undefined ? undefined : { cause },
  );
}

function _decisionMatchesSavedState(
  options: Readonly<{
    saved: Readonly<SavedPlan>;
    reconciled: Readonly<SavedPlan>;
  }>,
): boolean {
  const { saved, reconciled } = options;
  return (
    reconciled.state === saved.state &&
    reconciled.draftSha256 === saved.draftSha256 &&
    arePinnedFileRefsEqual({
      left: reconciled.files.decision,
      right: saved.files.decision,
    })
  );
}

/** Reconciles unlocked disk state after a post-commit abort and throws. */
async function _reconcileAndThrowPostCommitInterrupt(
  options: Readonly<{
    scope: WorkspaceScope;
    saved: Readonly<SavedPlan>;
    signal: AbortSignal;
    io: EffectivePlanStoreIo;
  }>,
): Promise<never> {
  const { scope, saved, signal, io } = options;
  let reconciled: SavedPlan;
  try {
    reconciled = await readPlanWithIo({
      scope,
      id: saved.runId,
      expectedPlansIdentity: createFileIdentityFromDecimalIdentity(
        saved.directories.plansDirectoryIdentity,
      ),
      expectedRunIdentity: createFileIdentityFromDecimalIdentity(
        saved.directories.runDirectoryIdentity,
      ),
      allowLock: false,
      io,
    });
  } catch (error: unknown) {
    throw new Error(
      `Planning decision was interrupted after the publication commit point for run ${saved.runId}; failed to reconcile final state. Inspect with: magpie --magpie-plan --resume ${saved.runId} --status`,
      { cause: error },
    );
  }
  if (!_decisionMatchesSavedState({ reconciled, saved })) {
    throw new Error(
      `Planning decision was interrupted after the publication commit point for run ${saved.runId}; durable state mismatch. Inspect with: magpie --magpie-plan --resume ${saved.runId} --status`,
      { cause: signal.reason },
    );
  }
  throw createPostCommitInterruptError({
    plan: reconciled,
    cause: signal.reason,
  });
}

/** Revalidates the live workspace after staging and before the link gate. */
async function _revalidateBeforeDecisionLink(
  options: Readonly<PublishDecisionOptions>,
): Promise<void> {
  const { current, signal, lock, io } = options;
  assertDecisionNotAborted(signal);
  await revalidateWorkspaceAndBaseline({
    scope: options.scope,
    runId: current.runId,
    tree: current.progress.tree,
    declarations: current.progress.declarations,
    baseline: current.progress.baseline,
    targetFiles: collectDraftTargetFiles(current.draft),
    io: options.io,
    gitEnv: options.gitEnv,
  });
  await assertReviewedFilesBeforeLink({
    current,
    signal,
    runDirectory: lock.directories.runDirectory,
    io,
  });
}

/** Publishes `decision.json` exclusively, rereads from disk, and verifies. */
async function _publishAndVerifyDecision(
  options: Readonly<PublishDecisionOptions>,
): Promise<SavedPlan> {
  const { scope, current, validated, signal, lock, io } = options;
  const published = await publishExclusivePlanFile({
    scope,
    runId: current.runId,
    lock,
    fileName: DECISION_FILENAME,
    filePrefix: "decision",
    payload: encodeDecisionRecord({ current, validated }),
    maxBytes: MAX_DECISION_BYTES,
    signal,
    io,
    beforeLink: () => {
      return _revalidateBeforeDecisionLink(options);
    },
  });
  const saved = await readPlanWithIo({
    scope,
    id: current.runId,
    expectedPlansIdentity: lock.directories.plansDirectoryIdentity,
    expectedRunIdentity: lock.directories.runDirectoryIdentity,
    allowLock: true,
    io,
  });
  assertDecisionReadBackMatches({ saved, current, validated, published });
  return saved;
}

/** Rereads, revalidates, checks cancellation, and publishes one decision. */
async function _decideUnderLock(
  options: Readonly<DecideUnderLockOptions>,
): Promise<SavedPlan> {
  const current = await loadVerifiedPendingUnderLock(options);
  assertDecisionNotAborted(options.signal);
  return _publishAndVerifyDecision({
    scope: options.scope,
    current,
    validated: options.validated,
    signal: options.signal,
    lock: options.lock,
    io: options.io,
    gitEnv: options.gitEnv,
  });
}

/**
 * Revalidates a saved planning run's on-disk integrity, workspace cwd, live
 * retained tree digest, draft file targets (when drafted), and optional pinned
 * historical evidence-ledger baseline.
 *
 * Fails closed with a new-run remedy on any drift, tampering, or lost history.
 */
export async function revalidatePlan(
  options: Readonly<RevalidatePlanOptions>,
): Promise<void> {
  const io = makeEffectivePlanStoreIo(options.io);
  const current = await readAndMatchUnlockedPlan({
    scope: options.scope,
    expected: options.plan,
    io,
  });
  await revalidateWorkspaceAndBaseline({
    scope: options.scope,
    runId: current.runId,
    tree: current.progress.tree,
    declarations: current.progress.declarations,
    baseline: current.progress.baseline,
    targetFiles:
      current.draft === undefined
        ? undefined
        : collectDraftTargetFiles(current.draft),
    io,
    gitEnv: options.gitEnv,
  });
  await readAndMatchUnlockedPlan({
    scope: options.scope,
    expected: options.plan,
    io,
  });
}

/**
 * Serializes a single digest-bound approval or decline decision under the
 * per-run exclusive lock.
 *
 * Reopens the reviewed draft identity and bytes, checks cancellation, rescans
 * the retained workspace, targets, and optional baseline immediately before
 * exclusive `decision.json` publication, and returns the read-back `SavedPlan`.
 */
export async function decidePlan(
  options: Readonly<DecidePlanOptions>,
): Promise<SavedPlan> {
  const validated = validateDecideInputs(options);
  const io = makeEffectivePlanStoreIo(options.io);
  const saved = await withPlanRunLock({
    scope: options.scope,
    runId: options.expected.runId,
    expectedPlansIdentity: createFileIdentityFromDecimalIdentity(
      options.expected.directories.plansDirectoryIdentity,
    ),
    expectedRunIdentity: createFileIdentityFromDecimalIdentity(
      options.expected.directories.runDirectoryIdentity,
    ),
    io,
    operation: (lock) => {
      return _decideUnderLock({
        scope: options.scope,
        expected: options.expected,
        validated,
        signal: options.signal,
        lock,
        io,
        gitEnv: options.gitEnv,
      });
    },
  });
  if (options.signal?.aborted) {
    await _reconcileAndThrowPostCommitInterrupt({
      scope: options.scope,
      saved,
      signal: options.signal,
      io,
    });
  }
  return saved;
}
