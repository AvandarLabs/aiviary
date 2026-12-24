import type { Resolution } from "../applyAnswers/applyAnswers.ts";
import type { Baseline } from "../baseline/baseline.types.ts";
import type { Finding, Question } from "../records/records.types.ts";
import { PLANNING_RECORD_VERSION } from "../records/recordsPathHelpers.ts";
import {
  createAssumptionsFromProgress,
  createSelectedApproachFromProgress,
} from "../sharedHelpers/progressDerivationHelpers.ts";
import type { SavedPlan } from "../store/store.types.ts";
import { collectDraftTargetFiles } from "../store/storeDraftDecisionSemanticsHelpers.ts";
import type {
  PlanningCliResult,
  Review,
  ReviewAnswer,
  ReviewBaseline,
  ReviewFinding,
} from "./review.types.ts";

export type {
  FormatReviewForTerminalOptions,
  HistoricalReviewBaseline,
  PlanningCliResult,
  Review,
  ReviewAnswer,
  ReviewBaseline,
  ReviewFinding,
  ReviewScopeLimits,
} from "./review.types.ts";

/** Exact message displayed when no historical baseline was supplied. */
export const NO_BASELINE_MESSAGE =
  "No baseline supplied. Checks unverified." as const;

const _SCOPE_LIMIT_NOTES: readonly string[] = [
  "Planning scans eligible working files up to 10,000 files and 100 MiB cumulative bytes.",
  "Ignored, protected (.git, .env, credentials), symlinked, and dependency paths are excluded.",
  "Point-in-time scans cannot freeze external writers or detect every transient edit and revert.",
  "Manual verification methods remain unverified, and planning never starts a build.",
];

/** Creates structured display citations directly from validated findings. */
function _createReviewFindings(findings: readonly Finding[]): ReviewFinding[] {
  return findings.map((finding) => {
    return {
      observation: finding.observation,
      path: finding.path,
      line: finding.line,
      excerpt: finding.excerpt,
      citation: `${finding.path}:${finding.line}`,
    };
  });
}

/** Joins saved resolutions with their full question and option details. */
function _createReviewAnswers(
  options: Readonly<{
    questions: readonly Question[];
    resolutions: readonly Resolution[];
  }>,
): ReviewAnswer[] {
  const questionById = new Map<string, Question>();
  options.questions.forEach((question) => {
    questionById.set(question.id, question);
  });
  return options.resolutions.flatMap((resolution) => {
    const question = questionById.get(resolution.questionId);
    const option = question?.options.find((entry) => {
      return entry.id === resolution.optionId;
    });
    if (question === undefined || option === undefined) {
      return [];
    }
    return [
      {
        questionId: question.id,
        kind: question.kind,
        prompt: question.prompt,
        optionId: option.id,
        label: option.label,
        consequences: option.consequences,
        source: resolution.source,
      },
    ];
  });
}

/** Projects optional historical baseline data into a `ReviewBaseline`. */
function _createReviewBaseline(
  baseline: Readonly<Baseline> | undefined,
): ReviewBaseline {
  if (baseline === undefined) {
    return { status: "none", message: NO_BASELINE_MESSAGE };
  }
  return {
    status: "historical",
    sourceId: baseline.sourceId,
    treeDigest: baseline.treeDigest,
    startedAt: baseline.startedAt,
    endedAt: baseline.endedAt,
    rows: baseline.rows.map((row) => {
      return {
        id: row.id,
        exitCode: row.exitCode,
        recordedAt: row.recordedAt,
      };
    }),
  };
}

/** Clones validated draft spec, plan, targets, and coverage for `Review`. */
function _createDraftReviewFields(plan: Readonly<SavedPlan>): Partial<Review> {
  if (plan.draft === undefined) {
    return {};
  }
  return {
    criteria: plan.draft.spec.criteria.map((criterion) => {
      return { id: criterion.id, statement: criterion.statement };
    }),
    exclusions: [...plan.draft.spec.exclusions],
    tasks: plan.draft.plan.tasks.map((task) => {
      return {
        id: task.id,
        action: task.action,
        files: [...task.files],
        links: task.links.map((link) => {
          return "checkId" in link
            ? { criterionId: link.criterionId, checkId: link.checkId }
            : {
                criterionId: link.criterionId,
                manual: {
                  steps: link.manual.steps,
                  expected: link.manual.expected,
                },
              };
        }),
      };
    }),
    targets: collectDraftTargetFiles(plan.draft),
    ...(plan.coverage !== undefined
      ? {
          coverage: plan.coverage.map((row) => {
            return row.method === "check"
              ? { ...row }
              : { ...row, manual: { ...row.manual } };
          }),
        }
      : {}),
    ...(plan.draftSha256 !== undefined
      ? { draftSha256: plan.draftSha256 }
      : {}),
  };
}

/**
 * Builds the canonical read-back `Review` from a verified `SavedPlan`,
 * shared identically by terminal rendering and stdout JSON output.
 */
export function createReviewFromSavedPlan(plan: Readonly<SavedPlan>): Review {
  const source = plan.draft ?? plan.progress;
  const assumptions =
    plan.draft !== undefined
      ? plan.draft.assumptions.map((entry) => {
          return { ...entry };
        })
      : createAssumptionsFromProgress({ progress: plan.progress });
  const selectedApproach =
    plan.draft !== undefined
      ? plan.draft.selectedApproach !== undefined
        ? { ...plan.draft.selectedApproach }
        : undefined
      : createSelectedApproachFromProgress({ progress: plan.progress });
  return {
    goal: plan.draft !== undefined ? plan.draft.spec.goal : source.inputs.goal,
    depth: source.inputs.depth,
    assumptions,
    findings: _createReviewFindings(source.findings),
    answers: _createReviewAnswers({
      questions: source.questions,
      resolutions: source.resolutions,
    }),
    ...(selectedApproach !== undefined ? { selectedApproach } : {}),
    baseline: _createReviewBaseline(source.baseline),
    checks: source.declarations.checks.map((check) => {
      return { id: check.id, command: check.command };
    }),
    scopeLimits: {
      sourceMode: source.tree.sourceMode,
      cwd: source.tree.cwd,
      treeDigest: source.tree.digest,
      eligiblePathCount: source.tree.pathListing.totalCount,
      omittedListingCount: source.tree.pathListing.omittedCount,
      excludedListingCount: source.tree.pathListing.excludedCount,
      omissions: { ...source.tree.omissions },
      notes: [..._SCOPE_LIMIT_NOTES],
    },
    ..._createDraftReviewFields(plan),
  };
}

/** Returns unresolved questions in order for a saved planning run. */
export function getOutstandingQuestionsFromSavedPlan(
  plan: Readonly<SavedPlan>,
): Question[] {
  if (plan.state !== "questions") {
    return [];
  }
  const resolvedIds = new Set(
    plan.progress.resolutions.map((resolution) => {
      return resolution.questionId;
    }),
  );
  return plan.progress.questions
    .filter((question) => {
      return !resolvedIds.has(question.id);
    })
    .map((question) => {
      return {
        ...question,
        options: question.options.map((option) => {
          return { ...option };
        }),
      };
    });
}

/** Builds the next valid non-interactive CLI command when action is pending. */
export function buildNextCommandFromSavedPlan(
  plan: Readonly<SavedPlan>,
): string | undefined {
  if (plan.state === "questions") {
    const outstanding = getOutstandingQuestionsFromSavedPlan(plan);
    if (outstanding.length === 0) {
      return `magpie --magpie-plan --resume ${plan.runId}`;
    }
    const exampleMap = Object.fromEntries(
      outstanding.map(({ id, recommendedOptionId }) => {
        return [id, recommendedOptionId];
      }),
    );
    return `magpie --magpie-plan --resume ${plan.runId} --answers '${JSON.stringify(exampleMap)}'`;
  }
  if (plan.state === "pending" && plan.draftSha256 !== undefined) {
    return `magpie --magpie-plan --resume ${plan.runId} --approve ${plan.draftSha256}`;
  }
  return undefined;
}

/**
 * Creates the single version-1 stdout JSON payload for a verified `SavedPlan`,
 * including `receipt` strictly when `state === "approved"`.
 */
export function createCliResultFromSavedPlan(
  plan: Readonly<SavedPlan>,
): PlanningCliResult {
  const review = createReviewFromSavedPlan(plan);
  const nextCommand = buildNextCommandFromSavedPlan(plan);
  return {
    version: PLANNING_RECORD_VERSION,
    runId: plan.runId,
    state: plan.state,
    ...(plan.state === "questions"
      ? { questions: getOutstandingQuestionsFromSavedPlan(plan) }
      : {}),
    ...(nextCommand !== undefined ? { nextCommand } : {}),
    ...(plan.draftSha256 !== undefined
      ? { draftSha256: plan.draftSha256 }
      : {}),
    ...(plan.state === "approved" && plan.receipt !== undefined
      ? { receipt: { ...plan.receipt } }
      : {}),
    review,
  };
}
