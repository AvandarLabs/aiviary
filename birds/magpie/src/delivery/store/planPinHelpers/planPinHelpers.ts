import { getErrnoCodeFromError } from "../../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import { revalidatePlan } from "../../../planning/decision/decisionHelpers.ts";
import { buildNextCommandFromSavedPlan } from "../../../planning/review/reviewHelpers.ts";
import { NEW_RUN_REMEDY } from "../../../planning/store/store.constants.ts";
import type {
  ApprovalReceipt,
  FrozenDraftRecord,
  PlanState,
  SavedPlan,
} from "../../../planning/store/store.types.ts";
import { readPlan } from "../../../planning/store/storeHelpers.ts";
import { arePinnedFileRefsEqual } from "../../../planning/store/storePrimitivesHelpers.ts";
import type { BuildRecord } from "../../records/delivery.types.ts";
import { NEW_BUILD_REMEDY } from "../storeHelpers/storeHelpers.ts";

/** A saved plan that a person approved, with its draft and receipt. */
export type ApprovedPlan = {
  plan: SavedPlan;
  draft: FrozenDraftRecord;
  receipt: ApprovalReceipt;
};

const _UNAPPROVED_REASONS: Readonly<
  Record<Exclude<PlanState, "approved">, string>
> = {
  questions: "still has open questions",
  pending: "is waiting for your decision",
  declined: "was declined",
};

/** Builds the advice for a plan that cannot be built yet. */
function _buildUnapprovedFix(plan: Readonly<SavedPlan>): string {
  const nextCommand = buildNextCommandFromSavedPlan(plan);
  if (nextCommand === undefined) {
    return NEW_RUN_REMEDY;
  }
  return plan.state === "pending"
    ? `Review it with --status, then run: ${nextCommand}`
    : `Continue with: ${nextCommand}`;
}

/** Returns the draft and receipt of an approved plan, or refuses it. */
function _createApprovedPlan(plan: SavedPlan): ApprovedPlan {
  const { state, draft, receipt } = plan;
  if (state !== "approved") {
    throw Object.assign(
      new Error(
        `Plan ${plan.runId} ${_UNAPPROVED_REASONS[state]}. Only an approved plan can be built.`,
      ),
      { fix: _buildUnapprovedFix(plan) },
    );
  }
  if (draft === undefined || receipt === undefined) {
    throw new Error(
      `Plan ${plan.runId} has no intact approval receipt. ${NEW_RUN_REMEDY}`,
    );
  }
  return { plan, draft, receipt };
}

/** Reads a plan and requires its approval. */
async function _readApprovedPlan(
  options: Readonly<{ scope: WorkspaceScope; planId: string }>,
): Promise<ApprovedPlan> {
  const { scope, planId } = options;
  try {
    return _createApprovedPlan(await readPlan({ scope, id: planId }));
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      throw new Error(`No saved plan ${planId} exists. ${NEW_RUN_REMEDY}`, {
        cause: error,
      });
    }
    throw error;
  }
}

/**
 * Opens a plan to start a build.
 *
 * Also requires the workspace files to be exactly those that were approved.
 */
export async function openApprovedPlan(
  options: Readonly<{ scope: WorkspaceScope; planId: string }>,
): Promise<ApprovedPlan> {
  const approvedPlan = await _readApprovedPlan(options);
  await revalidatePlan({ scope: options.scope, plan: approvedPlan.plan });
  return approvedPlan;
}

/**
 * Rereads the plan of a saved build and requires the pinned plan files.
 *
 * It does not compare the workspace files, because the build changes them.
 */
export async function assertPlanPins(
  options: Readonly<{ scope: WorkspaceScope; build: BuildRecord }>,
): Promise<ApprovedPlan> {
  const { scope, build } = options;
  const { draft, decision, draftSha256 } = build.planPins;
  const approvedPlan = await _readApprovedPlan({ scope, planId: build.planId });
  const { files, draftSha256: liveDraftSha256 } = approvedPlan.plan;
  if (
    !arePinnedFileRefsEqual({ left: files.draft, right: draft }) ||
    !arePinnedFileRefsEqual({ left: files.decision, right: decision }) ||
    liveDraftSha256 !== draftSha256
  ) {
    throw new Error(
      `Plan ${build.planId} was replaced since build ${build.buildId} started. ${NEW_BUILD_REMEDY}`,
    );
  }
  return approvedPlan;
}
