import { z } from "zod";
import {
  CHECK_ID_PATTERN,
  MAX_CRITERIA,
  MAX_FINDINGS,
  MAX_QUESTIONS,
  MAX_TASKS,
  PLANNING_RECORD_VERSION,
  isSafePlanningRelativePath,
  isValidExcerpt,
  isValidOptionLabel,
  isValidProse,
} from "./recordsPathHelpers.ts";

const _MAX_EXCLUSIONS = 32;
const _MAX_TASK_FILES = 64;
const _MAX_TASK_LINKS = 64;
const _ORDERED_OPTION_IDS = ["A", "B", "C"] as const;
const _QUESTION_ID_PATTERN = /^Q[1-3]$/;
const _CRITERION_ID_PATTERN = /^C(?:[1-9]|[12][0-9]|3[0-2])$/;
const _TASK_ID_PATTERN = /^T(?:[1-9]|[12][0-9]|3[0-2])$/;

const _PROSE_SCHEMA = z.string().refine(isValidProse, {
  message: "Text must be nonblank well-formed Unicode within 2 KiB.",
});

const _EXCERPT_SCHEMA = z.string().refine(isValidExcerpt, {
  message: "Excerpt must be nonblank single-line Unicode within 2 KiB.",
});

const _OPTION_LABEL_SCHEMA = z.string().refine(isValidOptionLabel, {
  message: "Option label must be nonblank Unicode within 120 characters.",
});

const _SAFE_RELATIVE_PATH_SCHEMA = z
  .string()
  .refine(isSafePlanningRelativePath, {
    message: "Path must be a safe workspace-relative POSIX file path.",
  });

const _POSITIVE_SAFE_INT_SCHEMA = z
  .number()
  .int()
  .positive()
  .safe()
  .refine((value) => {
    return !Object.is(value, -0);
  });

/** Strict Zod schema for Magpie planning depth selection. */
export const PLANNING_DEPTH_SCHEMA = z.enum(["standard", "full"]);

/** Strict Zod schema for question option identifiers (`A`, `B`, or `C`). */
export const OPTION_ID_SCHEMA = z.enum(["A", "B", "C"]);

/** Strict Zod schema for question identifiers (`Q1` through `Q3`). */
export const QUESTION_ID_SCHEMA = z.string().regex(_QUESTION_ID_PATTERN);

/** Strict Zod schema for criterion identifiers (`C1` through `C32`). */
export const CRITERION_ID_SCHEMA = z.string().regex(_CRITERION_ID_PATTERN);

/** Strict Zod schema for task identifiers (`T1` through `T32`). */
export const TASK_ID_SCHEMA = z.string().regex(_TASK_ID_PATTERN);

const _CHECK_ID_SCHEMA = z.string().regex(CHECK_ID_PATTERN);

/** Strict Zod schema for one cited workspace finding. */
export const FINDING_SCHEMA = z.strictObject({
  observation: _PROSE_SCHEMA,
  path: _SAFE_RELATIVE_PATH_SCHEMA,
  line: _POSITIVE_SAFE_INT_SCHEMA,
  excerpt: _EXCERPT_SCHEMA,
});

/** Strict Zod schema for one labeled question option with consequences. */
export const QUESTION_OPTION_SCHEMA = z.strictObject({
  id: OPTION_ID_SCHEMA,
  label: _OPTION_LABEL_SCHEMA,
  consequences: _PROSE_SCHEMA,
});

type QuestionOptionSummary = {
  id: string;
  label: string;
};

/** Validates ordered option IDs, distinct labels, and valid recommendation. */
function _refineQuestion(
  question: Readonly<{
    options: readonly QuestionOptionSummary[];
    recommendedOptionId: string;
  }>,
  validationContext: z.RefinementCtx,
): void {
  const seenLabels = new Set<string>();
  question.options.forEach((option, index) => {
    const expectedId = _ORDERED_OPTION_IDS[index];
    if (option.id !== expectedId) {
      validationContext.addIssue({
        code: "custom",
        message: "Question options must use ordered IDs A, B, and optional C.",
      });
    }
    const normalizedLabel = option.label.trim();
    if (seenLabels.has(normalizedLabel)) {
      validationContext.addIssue({
        code: "custom",
        message: "Question option labels must be distinct.",
      });
    }
    seenLabels.add(normalizedLabel);
  });
  const hasRecommended = question.options.some((option) => {
    return option.id === question.recommendedOptionId;
  });
  if (!hasRecommended) {
    validationContext.addIssue({
      code: "custom",
      message: "recommendedOptionId must match one of the question options.",
    });
  }
}

/** Strict Zod schema for one bounded planning question with recommendation. */
export const QUESTION_SCHEMA = z
  .strictObject({
    id: QUESTION_ID_SCHEMA,
    kind: z.enum(["approach", "clarification"]),
    prompt: _PROSE_SCHEMA,
    options: z.array(QUESTION_OPTION_SCHEMA).min(2).max(3),
    recommendedOptionId: OPTION_ID_SCHEMA,
    recommendationReason: _PROSE_SCHEMA,
    changeCondition: _PROSE_SCHEMA,
  })
  .superRefine(_refineQuestion);

/** Checks sequential IDs (`prefix + 1..n`) with no gaps or duplicates. */
function _refineOrderedIds(
  options: Readonly<{
    ids: readonly string[];
    prefix: string;
    label: string;
    ctx: z.RefinementCtx;
  }>,
): void {
  options.ids.forEach((id, index) => {
    const expectedId = `${options.prefix}${index + 1}`;
    if (id !== expectedId) {
      options.ctx.addIssue({
        code: "custom",
        message: `${options.label} IDs must be ordered without gaps or duplicates.`,
      });
    }
  });
}

/** Strict Zod schema for a version-1 exploration model response. */
export const EXPLORATION_SCHEMA = z
  .strictObject({
    version: z.literal(PLANNING_RECORD_VERSION),
    findings: z.array(FINDING_SCHEMA).min(1).max(MAX_FINDINGS),
    questions: z.array(QUESTION_SCHEMA).max(MAX_QUESTIONS),
  })
  .superRefine((exploration, validationContext) => {
    _refineOrderedIds({
      ids: exploration.questions.map((question) => {
        return question.id;
      }),
      prefix: "Q",
      label: "Question",
      ctx: validationContext,
    });
  });

/** Strict Zod schema for one acceptance criterion in the spec. */
export const CRITERION_SCHEMA = z.strictObject({
  id: CRITERION_ID_SCHEMA,
  statement: _PROSE_SCHEMA,
});

/** Strict Zod schema for one manual verification method. */
export const MANUAL_VERIFICATION_SCHEMA = z.strictObject({
  steps: _PROSE_SCHEMA,
  expected: _PROSE_SCHEMA,
});

const _CHECK_LINK_SCHEMA = z.strictObject({
  criterionId: CRITERION_ID_SCHEMA,
  checkId: _CHECK_ID_SCHEMA,
});

const _MANUAL_LINK_SCHEMA = z.strictObject({
  criterionId: CRITERION_ID_SCHEMA,
  manual: MANUAL_VERIFICATION_SCHEMA,
});

/** Strict Zod schema for one criterion-to-verification link on a task. */
export const VERIFICATION_LINK_SCHEMA = z.union([
  _CHECK_LINK_SCHEMA,
  _MANUAL_LINK_SCHEMA,
]);

/** Strict Zod schema for one ordered task in the implementation plan. */
export const PLAN_TASK_SCHEMA = z.strictObject({
  id: TASK_ID_SCHEMA,
  action: _PROSE_SCHEMA,
  files: z.array(_SAFE_RELATIVE_PATH_SCHEMA).min(1).max(_MAX_TASK_FILES),
  links: z.array(VERIFICATION_LINK_SCHEMA).min(1).max(_MAX_TASK_LINKS),
});

type VerificationLinkValue = z.infer<typeof VERIFICATION_LINK_SCHEMA>;
type PlanTaskValue = z.infer<typeof PLAN_TASK_SCHEMA>;

/** Builds a deduplication key for one link inside a single task. */
function _buildLinkDedupeKey(link: Readonly<VerificationLinkValue>): string {
  if ("checkId" in link) {
    return `check:${link.criterionId}:${link.checkId}`;
  }
  const normalizedManual = JSON.stringify([
    link.manual.steps.trim(),
    link.manual.expected.trim(),
  ]);
  return `manual:${link.criterionId}:${normalizedManual}`;
}

/** Validates uniqueness across a list of trimmed strings. */
function _refineUniqueTrimmedStrings(
  options: Readonly<{
    values: readonly string[];
    message: string;
    ctx: z.RefinementCtx;
  }>,
): void {
  const seen = new Set<string>();
  options.values.forEach((value) => {
    const normalized = value.trim();
    if (seen.has(normalized)) {
      options.ctx.addIssue({ code: "custom", message: options.message });
    }
    seen.add(normalized);
  });
}

/** Validates one task's file uniqueness, link uniqueness, and criterion IDs. */
function _refineOneTask(
  options: Readonly<{
    task: Readonly<PlanTaskValue>;
    criteriaIds: ReadonlySet<string>;
    coveredCriteria: Set<string>;
    ctx: z.RefinementCtx;
  }>,
): void {
  const {
    task,
    criteriaIds,
    coveredCriteria,
    ctx: validationContext,
  } = options;
  const seenFiles = new Set<string>();
  task.files.forEach((filePath) => {
    if (seenFiles.has(filePath)) {
      validationContext.addIssue({
        code: "custom",
        message: `Task ${task.id} contains duplicate file targets.`,
      });
    }
    seenFiles.add(filePath);
  });
  const seenLinks = new Set<string>();
  task.links.forEach((link) => {
    if (!criteriaIds.has(link.criterionId)) {
      validationContext.addIssue({
        code: "custom",
        message: `Task ${task.id} references unknown criterion ${link.criterionId}.`,
      });
    }
    const dedupeKey = _buildLinkDedupeKey(link);
    if (seenLinks.has(dedupeKey)) {
      validationContext.addIssue({
        code: "custom",
        message: `Task ${task.id} contains duplicate verification links.`,
      });
    }
    seenLinks.add(dedupeKey);
    coveredCriteria.add(link.criterionId);
  });
}

/** Validates task file uniqueness, link uniqueness, and criterion coverage. */
function _refineTasksAndCoverage(
  options: Readonly<{
    criteriaIds: ReadonlySet<string>;
    tasks: readonly PlanTaskValue[];
    ctx: z.RefinementCtx;
  }>,
): void {
  const coveredCriteria = new Set<string>();
  options.tasks.forEach((task) => {
    _refineOneTask({
      task,
      criteriaIds: options.criteriaIds,
      coveredCriteria,
      ctx: options.ctx,
    });
  });
  options.criteriaIds.forEach((criterionId) => {
    if (!coveredCriteria.has(criterionId)) {
      options.ctx.addIssue({
        code: "custom",
        message: `Criterion ${criterionId} is not covered by any task link.`,
      });
    }
  });
}

/** Strict Zod schema for a version-1 joint spec and implementation draft. */
export const DRAFT_SCHEMA = z
  .strictObject({
    version: z.literal(PLANNING_RECORD_VERSION),
    spec: z.strictObject({
      goal: _PROSE_SCHEMA,
      criteria: z.array(CRITERION_SCHEMA).min(1).max(MAX_CRITERIA),
      exclusions: z.array(_PROSE_SCHEMA).min(1).max(_MAX_EXCLUSIONS),
    }),
    plan: z.strictObject({
      tasks: z.array(PLAN_TASK_SCHEMA).min(1).max(MAX_TASKS),
    }),
  })
  .superRefine((draft, validationContext) => {
    const criterionIds = draft.spec.criteria.map((criterion) => {
      return criterion.id;
    });
    _refineOrderedIds({
      ids: criterionIds,
      prefix: "C",
      label: "Criterion",
      ctx: validationContext,
    });
    _refineUniqueTrimmedStrings({
      values: draft.spec.criteria.map((criterion) => {
        return criterion.statement;
      }),
      message: "Spec criteria statements must be unique.",
      ctx: validationContext,
    });
    _refineUniqueTrimmedStrings({
      values: draft.spec.exclusions,
      message: "Spec exclusions must be unique.",
      ctx: validationContext,
    });
    _refineOrderedIds({
      ids: draft.plan.tasks.map((task) => {
        return task.id;
      }),
      prefix: "T",
      label: "Task",
      ctx: validationContext,
    });
    _refineTasksAndCoverage({
      criteriaIds: new Set(criterionIds),
      tasks: draft.plan.tasks,
      ctx: validationContext,
    });
  });
