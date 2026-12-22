import { assertQuestionsMatchDepth } from "../sharedHelpers/depthQuestionHelpers.ts";
import { parseStrictJsonObject } from "../sharedHelpers/jsonObjectHelpers.ts";
import type {
  CoverageRow,
  Draft,
  Exploration,
  PlanningDepth,
} from "./records.types.ts";
import { formatZodIssue } from "./recordsDiagnosticHelpers.ts";
import {
  CHECK_ID_PATTERN,
  MAX_PLANNING_RESPONSE_BYTES,
} from "./recordsPathHelpers.ts";
import {
  DRAFT_SCHEMA,
  EXPLORATION_SCHEMA,
  PLANNING_DEPTH_SCHEMA,
} from "./recordsSchemaHelpers.ts";

export type {
  CoverageRow,
  Criterion,
  CriterionId,
  Draft,
  Exploration,
  Finding,
  ManualVerification,
  OptionId,
  PlanTask,
  PlanningDepth,
  Question,
  QuestionId,
  QuestionOption,
  TaskId,
  VerificationLink,
} from "./records.types.ts";

/**
 * Parses and validates one exploration stage JSON response for `depth`.
 *
 * Enforces response bounds, well-formed Unicode, strict fields, ordered IDs,
 * findings bounds, option recommendations, and depth-specific question rules.
 */
export function parseExploration(
  options: Readonly<{ text: string; depth: PlanningDepth }>,
): Exploration {
  const depthResult = PLANNING_DEPTH_SCHEMA.safeParse(options.depth);
  if (!depthResult.success) {
    throw new Error("Invalid planning depth.");
  }
  const rawObject = parseStrictJsonObject({
    text: options.text,
    label: "exploration response",
    maxBytes: MAX_PLANNING_RESPONSE_BYTES,
  });
  const parsed = EXPLORATION_SCHEMA.safeParse(rawObject);
  if (!parsed.success) {
    const issueMessage = formatZodIssue(parsed.error.issues[0]);
    throw new Error(`Invalid exploration response: ${issueMessage}`);
  }
  assertQuestionsMatchDepth({
    questions: parsed.data.questions,
    depth: depthResult.data,
  });
  return parsed.data;
}

/** Verifies caller check IDs are valid and all draft check links match. */
function _assertDeclaredCheckLinks(
  options: Readonly<{ draft: Readonly<Draft>; checkIds: readonly string[] }>,
): void {
  const allowedCheckIds = new Set<string>();
  options.checkIds.forEach((checkId) => {
    if (!CHECK_ID_PATTERN.test(checkId)) {
      throw new Error("Declared check IDs must match ^[A-Za-z0-9_-]{1,48}$.");
    }
    allowedCheckIds.add(checkId);
  });
  options.draft.plan.tasks.forEach((task) => {
    task.links.forEach((link) => {
      if ("checkId" in link && !allowedCheckIds.has(link.checkId)) {
        throw new Error(
          `Task ${task.id} references undeclared check ID ${link.checkId}.`,
        );
      }
    });
  });
}

/**
 * Parses and validates one joint spec and plan JSON response against
 * caller-declared `checkIds`.
 *
 * Enforces response bounds, well-formed Unicode, strict fields, ordered IDs,
 * safe lexical paths, criterion coverage, and declared-check membership.
 */
export function parseDraft(
  options: Readonly<{ text: string; checkIds: readonly string[] }>,
): Draft {
  const rawObject = parseStrictJsonObject({
    text: options.text,
    label: "draft response",
    maxBytes: MAX_PLANNING_RESPONSE_BYTES,
  });
  const parsed = DRAFT_SCHEMA.safeParse(rawObject);
  if (!parsed.success) {
    const issueMessage = formatZodIssue(parsed.error.issues[0]);
    throw new Error(`Invalid draft response: ${issueMessage}`);
  }
  _assertDeclaredCheckLinks({
    draft: parsed.data,
    checkIds: options.checkIds,
  });
  return parsed.data;
}

/**
 * Derives the ordered criterion-to-task verification coverage table from a
 * validated `Draft`, leaving manual verification methods unverified.
 *
 * Rows follow criterion order (`C1..Cn`), then task order (`T1..Tn`), then
 * link order within each task.
 */
export function deriveCoverage(draft: Readonly<Draft>): CoverageRow[] {
  const validated = DRAFT_SCHEMA.safeParse(draft);
  if (!validated.success) {
    const issueMessage = formatZodIssue(validated.error.issues[0]);
    throw new Error(
      `Cannot derive coverage from invalid draft: ${issueMessage}`,
    );
  }
  const rows: CoverageRow[] = [];
  validated.data.spec.criteria.forEach((criterion) => {
    validated.data.plan.tasks.forEach((task) => {
      task.links.forEach((link) => {
        if (link.criterionId !== criterion.id) {
          return;
        }
        if ("checkId" in link) {
          rows.push({
            criterionId: criterion.id,
            statement: criterion.statement,
            taskId: task.id,
            method: "check",
            checkId: link.checkId,
            verified: false,
          });
          return;
        }
        rows.push({
          criterionId: criterion.id,
          statement: criterion.statement,
          taskId: task.id,
          method: "manual",
          manual: {
            steps: link.manual.steps,
            expected: link.manual.expected,
          },
          verified: false,
        });
      });
    });
  });
  return rows;
}
