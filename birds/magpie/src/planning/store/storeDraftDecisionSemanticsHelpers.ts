import type { Check } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type { Resolution } from "../applyAnswers/applyAnswers.ts";
import type { Baseline } from "../baseline/baseline.types.ts";
import type { Draft, Finding, Question } from "../records/records.types.ts";
import { PLANNING_RECORD_VERSION } from "../records/recordsPathHelpers.ts";
import { DRAFT_SCHEMA } from "../records/recordsSchemaHelpers.ts";
import {
  createAssumptionsFromProgress,
  createSelectedApproachFromProgress,
  type PlanAssumption,
  type SelectedApproach,
} from "../sharedHelpers/progressDerivationHelpers.ts";
import type {
  DecisionWorkspace,
  FrozenDraftRecord,
  PinnedFileRef,
  PlanDecisionRecord,
  PlanDeclarations,
  PlanInputs,
  PlanProgressRecord,
  StoredTreeBinding,
} from "./store.types.ts";

/** Validates a `Draft` against `DRAFT_SCHEMA` and declared check IDs. */
export function validateDraftAgainstChecks(
  options: Readonly<{ draft: Readonly<Draft>; checks: readonly Check[] }>,
): Draft {
  const validated = DRAFT_SCHEMA.parse(options.draft);
  const allowedCheckIds = new Set(
    options.checks.map((check) => {
      return check.id;
    }),
  );
  validated.plan.tasks.forEach((task) => {
    task.links.forEach((linkEntry) => {
      if ("checkId" in linkEntry && !allowedCheckIds.has(linkEntry.checkId)) {
        throw new Error(
          `Draft task ${task.id} references undeclared check ${linkEntry.checkId}.`,
        );
      }
    });
  });
  return validated;
}

type SharedFrozenSnapshotSource = {
  runId: string;
  inputs: PlanInputs;
  tree: StoredTreeBinding;
  declarations: PlanDeclarations;
  baseline?: Baseline;
  findings: Finding[];
  questions: Question[];
  resolutions: Resolution[];
  selectedApproach?: SelectedApproach;
  assumptions: PlanAssumption[];
};

/** Builds a canonical comparison snapshot of progress/draft shared fields. */
function _buildSharedFrozenSnapshot(
  source: Readonly<SharedFrozenSnapshotSource>,
): string {
  return JSON.stringify({
    runId: source.runId,
    inputs: source.inputs,
    tree: source.tree,
    declarations: source.declarations,
    baseline: source.baseline,
    findings: source.findings,
    questions: source.questions,
    resolutions: source.resolutions,
    selectedApproach: source.selectedApproach,
    assumptions: source.assumptions,
  });
}

/** Cross-validates a frozen `draft.json` against `progress.json`. */
export function assertFrozenDraftMatchesProgress(
  options: Readonly<{
    progress: Readonly<PlanProgressRecord>;
    draft: Readonly<FrozenDraftRecord>;
  }>,
): void {
  const { progress, draft } = options;
  validateDraftAgainstChecks({
    draft: {
      version: PLANNING_RECORD_VERSION,
      spec: draft.spec,
      plan: draft.plan,
    },
    checks: progress.declarations.checks,
  });
  if (draft.spec.goal !== progress.inputs.goal) {
    throw new Error("Frozen draft spec goal does not match controller goal.");
  }
  const expectedSnapshot = _buildSharedFrozenSnapshot({
    ...progress,
    selectedApproach: createSelectedApproachFromProgress({
      progress,
      strict: true,
    }),
    assumptions: createAssumptionsFromProgress({ progress, strict: true }),
  });
  if (_buildSharedFrozenSnapshot(draft) !== expectedSnapshot) {
    throw new Error("Frozen draft contents do not match pinned progress.");
  }
}

/** Creates expected `DecisionWorkspace` from a `StoredTreeBinding`. */
export function createDecisionWorkspaceFromTree(
  tree: Readonly<StoredTreeBinding>,
): DecisionWorkspace {
  return {
    cwd: tree.cwd,
    cwdIdentity: { ...tree.cwdIdentity },
    sourceMode: tree.sourceMode,
    ...(tree.git !== undefined
      ? {
          git: {
            topLevel: tree.git.topLevel,
            gitDir: tree.git.gitDir,
            gitCommonDir: tree.git.gitCommonDir,
            identities: tree.git.identities.map((identity) => {
              return { dev: identity.dev, ino: identity.ino };
            }),
          },
        }
      : {}),
  };
}

/** Cross-validates a `decision.json` record against progress and draft pin. */
export function assertDecisionMatchesPlan(
  options: Readonly<{
    progress: Readonly<PlanProgressRecord>;
    draftPin: Readonly<PinnedFileRef>;
    decision: Readonly<PlanDecisionRecord>;
  }>,
): void {
  const { progress, draftPin, decision } = options;
  if (decision.runId !== progress.runId) {
    throw new Error("Decision record runId does not match planning run.");
  }
  if (decision.draftSha256 !== draftPin.sha256) {
    throw new Error(
      "Decision record draftSha256 does not match pinned draft bytes.",
    );
  }
  if (decision.treeDigest !== progress.tree.digest) {
    throw new Error(
      "Decision record treeDigest does not match pinned workspace tree.",
    );
  }
  const expectedWorkspace = createDecisionWorkspaceFromTree(progress.tree);
  if (
    JSON.stringify(decision.workspace) !== JSON.stringify(expectedWorkspace)
  ) {
    throw new Error(
      "Decision record workspace identity does not match pinned tree.",
    );
  }
}

/** Collects all unique file targets listed across a draft's tasks. */
export function collectDraftTargetFiles(
  draft: Readonly<Pick<Draft, "plan">>,
): string[] {
  return Array.from(
    new Set(
      draft.plan.tasks.flatMap((task) => {
        return task.files;
      }),
    ),
  );
}
