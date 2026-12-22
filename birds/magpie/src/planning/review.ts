import type { Check } from "../guards/evidence/declarations/declarationsHelpers.ts";
import { escapeForDisplay } from "../guards/safety/safetyConfirmHelpers.ts";
import type { Resolution, ResolutionSource } from "./answers.ts";
import type { Baseline, BaselineRow } from "./baseline.ts";
import {
  PLANNING_RECORD_VERSION,
  type CoverageRow,
  type Criterion,
  type Finding,
  type OptionId,
  type PlanTask,
  type PlanningDepth,
  type Question,
  type QuestionId,
} from "./records.ts";
import {
  collectDraftTargetFiles,
  type ApprovalReceipt,
  type PlanAssumption,
  type PlanProgressRecord,
  type PlanState,
  type SavedPlan,
  type SelectedApproach,
} from "./store.ts";

/** Exact message displayed when no historical M5 baseline was supplied. */
export const NO_BASELINE_MESSAGE =
  "No baseline supplied. Checks unverified." as const;

const _SCOPE_LIMIT_NOTES: readonly string[] = [
  "Planning scans eligible working files up to 10,000 files and 100 MiB cumulative bytes.",
  "Ignored, protected (.git, .env, credentials), symlinked, and dependency paths are excluded.",
  "Point-in-time scans cannot freeze external writers or detect every transient edit and revert.",
  "Manual verification methods remain unverified, and planning never starts a build.",
];

/** One cited finding enriched with its structured display citation. */
export type ReviewFinding = {
  observation: string;
  path: string;
  line: number;
  excerpt: string;
  citation: string;
};

/** One resolved planning choice carrying its question text and provenance. */
export type ReviewAnswer = {
  questionId: QuestionId;
  kind: "approach" | "clarification";
  prompt: string;
  optionId: OptionId;
  label: string;
  consequences: string;
  source: ResolutionSource;
};

/** Historical M5 baseline record included in a review. */
export type HistoricalReviewBaseline = {
  status: "historical";
  sourceId: string;
  treeDigest: string;
  startedAt: string;
  endedAt: string;
  rows: BaselineRow[];
};

/** Historical M5 baseline summary or explicit absence notice. */
export type ReviewBaseline =
  | {
      status: "none";
      message: typeof NO_BASELINE_MESSAGE;
    }
  | HistoricalReviewBaseline;

/** Observed workspace bounds, omission counts, and scan limitations. */
export type ReviewScopeLimits = {
  sourceMode: "git" | "plain";
  cwd: string;
  treeDigest: string;
  eligiblePathCount: number;
  omittedListingCount: number;
  excludedListingCount: number;
  omissions: Record<string, number>;
  notes: string[];
};

/**
 * Unified read-back review structure rendered to both terminal stderr and
 * stdout JSON.
 */
export type Review = {
  goal: string;
  depth: PlanningDepth;
  assumptions: PlanAssumption[];
  findings: ReviewFinding[];
  answers: ReviewAnswer[];
  selectedApproach?: SelectedApproach;
  baseline: ReviewBaseline;
  criteria?: Criterion[];
  exclusions?: string[];
  tasks?: PlanTask[];
  targets?: string[];
  checks: Check[];
  coverage?: CoverageRow[];
  scopeLimits: ReviewScopeLimits;
  draftSha256?: string;
};

/** Single-JSON stdout payload emitted on successful planning runs. */
export type PlanningCliResult = {
  version: typeof PLANNING_RECORD_VERSION;
  runId: string;
  state: PlanState;
  questions?: Question[];
  nextCommand?: string;
  draftSha256?: string;
  receipt?: ApprovalReceipt;
  review: Review;
};

/** Options for rendering one read-back `Review` to terminal stderr. */
export type FormatReviewForTerminalOptions = {
  review: Readonly<Review>;
  runId: string;
  state: PlanState;
  nextCommand?: string;
};

/** Derives read-back assumptions from saved questions and resolutions. */
function _createAssumptionsFromProgress(
  progress: Readonly<PlanProgressRecord>,
): PlanAssumption[] {
  const questionById = new Map<string, Question>();
  progress.questions.forEach((question) => {
    questionById.set(question.id, question);
  });
  return progress.resolutions.flatMap((resolution) => {
    if (resolution.source === "explicit") {
      return [];
    }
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
        reason: resolution.reason,
        changeCondition: resolution.changeCondition,
      },
    ];
  });
}

/** Derives read-back `selectedApproach` for full-depth progress when set. */
function _createSelectedApproachFromProgress(
  progress: Readonly<PlanProgressRecord>,
): SelectedApproach | undefined {
  if (progress.inputs.depth !== "full") {
    return undefined;
  }
  const question = progress.questions[0];
  const resolution = progress.resolutions.find((entry) => {
    return entry.questionId === "Q1";
  });
  if (question === undefined || resolution === undefined) {
    return undefined;
  }
  const option = question.options.find((entry) => {
    return entry.id === resolution.optionId;
  });
  if (option === undefined) {
    return undefined;
  }
  return {
    questionId: "Q1",
    optionId: option.id,
    label: option.label,
    consequences: option.consequences,
    source: resolution.source,
  };
}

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

/** Projects optional historical M5 baseline data into a `ReviewBaseline`. */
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
export function buildReview(plan: Readonly<SavedPlan>): Review {
  const source = plan.draft ?? plan.progress;
  const assumptions =
    plan.draft !== undefined
      ? plan.draft.assumptions.map((entry) => {
          return { ...entry };
        })
      : _createAssumptionsFromProgress(plan.progress);
  const selectedApproach =
    plan.draft !== undefined
      ? plan.draft.selectedApproach !== undefined
        ? { ...plan.draft.selectedApproach }
        : undefined
      : _createSelectedApproachFromProgress(plan.progress);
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
export function getOutstandingQuestions(plan: Readonly<SavedPlan>): Question[] {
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
export function buildNextCommand(
  plan: Readonly<SavedPlan>,
): string | undefined {
  if (plan.state === "questions") {
    const outstanding = getOutstandingQuestions(plan);
    if (outstanding.length === 0) {
      return `magpie --magpie-plan --resume ${plan.runId}`;
    }
    const exampleMap: Record<string, OptionId> = {};
    outstanding.forEach((question) => {
      exampleMap[question.id] = question.recommendedOptionId;
    });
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
export function createPlanningResult(
  plan: Readonly<SavedPlan>,
): PlanningCliResult {
  const review = buildReview(plan);
  const nextCommand = buildNextCommand(plan);
  return {
    version: PLANNING_RECORD_VERSION,
    runId: plan.runId,
    state: plan.state,
    ...(plan.state === "questions"
      ? { questions: getOutstandingQuestions(plan) }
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

/** Formats read-back cited findings safely for stderr display. */
export function formatFindingsForTerminal(
  findings: readonly ReviewFinding[],
): string {
  const lines = ["Findings:"];
  findings.forEach((finding, index) => {
    lines.push(
      `  ${index + 1}. [${escapeForDisplay(finding.citation)}] ${escapeForDisplay(finding.observation)}`,
    );
    lines.push(`     Excerpt: "${escapeForDisplay(finding.excerpt)}"`);
  });
  return `${lines.join("\n")}\n`;
}

/** Formats assumptions first with reason and change condition escaped. */
function _formatAssumptionsLines(
  assumptions: readonly PlanAssumption[],
): string[] {
  const lines = ["Assumptions:"];
  if (assumptions.length === 0) {
    lines.push("  None.");
    return lines;
  }
  assumptions.forEach((entry) => {
    lines.push(
      `  - ${entry.questionId} (${entry.source}) -> ${entry.optionId}: ${escapeForDisplay(entry.label)}`,
    );
    lines.push(`    Reason: ${escapeForDisplay(entry.reason)}`);
    lines.push(
      `    Would change if: ${escapeForDisplay(entry.changeCondition)}`,
    );
  });
  return lines;
}

/** Formats answers and optional selected approach safely for stderr. */
function _formatAnswersLines(
  options: Readonly<{
    answers: readonly ReviewAnswer[];
    selectedApproach: Readonly<SelectedApproach> | undefined;
  }>,
): string[] {
  const lines = ["Answers:"];
  if (options.answers.length === 0) {
    lines.push("  None yet.");
    return lines;
  }
  if (options.selectedApproach !== undefined) {
    lines.push(
      `  Selected approach: ${options.selectedApproach.optionId} (${escapeForDisplay(options.selectedApproach.label)}, ${options.selectedApproach.source})`,
    );
  }
  options.answers.forEach((answer) => {
    lines.push(
      `  - ${answer.questionId} (${answer.kind}, ${answer.source}): ${answer.optionId} - ${escapeForDisplay(answer.label)}`,
    );
    lines.push(`    Consequences: ${escapeForDisplay(answer.consequences)}`);
  });
  return lines;
}

/** Formats baseline status or historical M5 check exit rows for stderr. */
function _formatBaselineLines(baseline: Readonly<ReviewBaseline>): string[] {
  const lines = ["Baseline:"];
  if (baseline.status === "none") {
    lines.push(`  ${baseline.message}`);
    return lines;
  }
  lines.push(
    `  Historical run ${baseline.sourceId} (tree=${baseline.treeDigest}, ${baseline.startedAt} -> ${baseline.endedAt})`,
  );
  baseline.rows.forEach((row) => {
    lines.push(
      `  - ${escapeForDisplay(row.id)}: exit ${row.exitCode} (${row.recordedAt})`,
    );
  });
  return lines;
}

/** Formats drafted criteria, exclusions, tasks, targets, and coverage. */
function _formatDraftDetailLines(review: Readonly<Review>): string[] {
  if (
    review.criteria === undefined ||
    review.exclusions === undefined ||
    review.tasks === undefined ||
    review.targets === undefined
  ) {
    return [];
  }
  const lines = ["Criteria:"];
  review.criteria.forEach((criterion) => {
    lines.push(`  - ${criterion.id}: ${escapeForDisplay(criterion.statement)}`);
  });
  lines.push("Exclusions:");
  review.exclusions.forEach((exclusion) => {
    lines.push(`  - ${escapeForDisplay(exclusion)}`);
  });
  lines.push("Tasks:");
  review.tasks.forEach((task) => {
    lines.push(`  - ${task.id}: ${escapeForDisplay(task.action)}`);
    lines.push(`    Files: ${task.files.map(escapeForDisplay).join(", ")}`);
  });
  lines.push("File targets:");
  review.targets.forEach((target) => {
    lines.push(`  - ${escapeForDisplay(target)}`);
  });
  return lines;
}

/** Formats exact declared checks and derived criterion coverage lines. */
function _formatChecksAndCoverageLines(review: Readonly<Review>): string[] {
  const lines = ["Declared checks:"];
  if (review.checks.length === 0) {
    lines.push("  None declared.");
  } else {
    review.checks.forEach((check) => {
      lines.push(
        `  - ${escapeForDisplay(check.id)}: ${escapeForDisplay(check.command)}`,
      );
    });
  }
  if (review.coverage !== undefined) {
    lines.push("Coverage:");
    review.coverage.forEach((row) => {
      const methodLabel =
        row.method === "check"
          ? `check ${escapeForDisplay(row.checkId)} (unverified)`
          : `manual: ${escapeForDisplay(row.manual.steps)} -> ${escapeForDisplay(row.manual.expected)} (unverified)`;
      lines.push(`  - ${row.criterionId} <- ${row.taskId}: ${methodLabel}`);
    });
  }
  return lines;
}

/** Formats scope limits, omissions, digest, and optional next command. */
function _formatScopeAndFooterLines(
  options: Readonly<{
    review: Readonly<Review>;
    nextCommand: string | undefined;
  }>,
): string[] {
  const { scopeLimits, draftSha256 } = options.review;
  const omissionEntries = Object.entries(scopeLimits.omissions);
  const omissionSummary =
    omissionEntries.length === 0
      ? "none"
      : omissionEntries
          .map(([key, count]) => {
            return `${escapeForDisplay(key)}=${count}`;
          })
          .join(", ");
  const lines = [
    "Scope limits:",
    `  Workspace (${scopeLimits.sourceMode}): ${escapeForDisplay(scopeLimits.cwd)}`,
    `  Tree digest: ${scopeLimits.treeDigest}`,
    `  Eligible files: ${scopeLimits.eligiblePathCount} (listing omitted: ${scopeLimits.omittedListingCount}, lexical exclusions: ${scopeLimits.excludedListingCount}, scan omissions: ${omissionSummary})`,
    ...scopeLimits.notes.map((note) => {
      return `  - ${note}`;
    }),
  ];
  if (draftSha256 !== undefined) {
    lines.push(`Draft SHA-256: ${draftSha256}`);
  }
  if (options.nextCommand !== undefined) {
    lines.push(`Next command: ${escapeForDisplay(options.nextCommand)}`);
  }
  return lines;
}

/**
 * Formats one complete read-back `Review` for stderr in canonical order:
 * assumptions first, then findings, answers, baseline, criteria, exclusions,
 * tasks, targets, declared checks, coverage, scope limits, and digest.
 */
export function formatReviewForTerminal(
  options: Readonly<FormatReviewForTerminalOptions>,
): string {
  const { review, runId, state, nextCommand } = options;
  const lines = [
    `Magpie plan ${runId} [${state}] (${review.depth})`,
    `Goal: ${escapeForDisplay(review.goal)}`,
    ..._formatAssumptionsLines(review.assumptions),
    formatFindingsForTerminal(review.findings).trimEnd(),
    ..._formatAnswersLines({
      answers: review.answers,
      selectedApproach: review.selectedApproach,
    }),
    ..._formatBaselineLines(review.baseline),
    ..._formatDraftDetailLines(review),
    ..._formatChecksAndCoverageLines(review),
    ..._formatScopeAndFooterLines({ review, nextCommand }),
  ];
  return `${lines.join("\n")}\n`;
}

/** Formats outstanding questions safely for non-interactive stderr preview. */
export function formatQuestionsForTerminal(
  questions: readonly Question[],
): string {
  if (questions.length === 0) {
    return "";
  }
  const lines = ["Outstanding questions:"];
  questions.forEach((question) => {
    lines.push(
      `  ${question.id} (${question.kind}): ${escapeForDisplay(question.prompt)}`,
    );
    const ordered = [
      ...question.options.filter((option) => {
        return option.id === question.recommendedOptionId;
      }),
      ...question.options.filter((option) => {
        return option.id !== question.recommendedOptionId;
      }),
    ];
    ordered.forEach((option) => {
      const marker =
        option.id === question.recommendedOptionId ? " (recommended)" : "";
      lines.push(
        `    ${option.id}${marker}: ${escapeForDisplay(option.label)} - ${escapeForDisplay(option.consequences)}`,
      );
    });
    lines.push(
      `    Why recommended: ${escapeForDisplay(question.recommendationReason)}`,
    );
    lines.push(
      `    Would change if: ${escapeForDisplay(question.changeCondition)}`,
    );
  });
  return `${lines.join("\n")}\n`;
}
