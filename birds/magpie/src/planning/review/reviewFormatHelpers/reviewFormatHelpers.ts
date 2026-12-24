import { escapeForDisplay } from "../../../guards/safety/safetyConfirmHelpers.ts";
import type { Question } from "../../records/records.types.ts";
import type {
  PlanAssumption,
  SelectedApproach,
} from "../../sharedHelpers/progressDerivationHelpers.ts";
import type {
  FormatReviewForTerminalOptions,
  Review,
  ReviewAnswer,
  ReviewBaseline,
  ReviewFinding,
} from "../review.types.ts";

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
      `  - ${entry.questionId} (${entry.source}): ${escapeForDisplay(entry.prompt)} -> ${entry.optionId}: ${escapeForDisplay(entry.label)}`,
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
      `  - ${answer.questionId} (${answer.kind}, ${answer.source}): ${escapeForDisplay(answer.prompt)} -> ${answer.optionId} - ${escapeForDisplay(answer.label)}`,
    );
    lines.push(`    Consequences: ${escapeForDisplay(answer.consequences)}`);
  });
  return lines;
}

/** Formats baseline status or historical check exit rows for stderr. */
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
          .map(([key, omissionCount]) => {
            return `${escapeForDisplay(key)}=${omissionCount}`;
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
