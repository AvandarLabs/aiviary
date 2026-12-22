import { isAbsolute } from "node:path";
import { z } from "zod";
import { isProtectedComponent } from "../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";

/** Current schema version for Magpie M6 planning records. */
export const PLANNING_RECORD_VERSION = 1 as const;

/** Maximum UTF-8 byte length permitted for one planning JSON payload. */
export const MAX_PLANNING_RESPONSE_BYTES = 65_536;

/** Maximum UTF-8 byte length permitted for one nonblank prose field. */
export const MAX_PROSE_BYTES = 2_048;

/** Maximum Unicode character count permitted for one question option label. */
export const MAX_OPTION_LABEL_CHARS = 120;

/** Maximum number of cited findings allowed in an exploration response. */
export const MAX_FINDINGS = 16;

/** Maximum number of questions allowed in an exploration response. */
export const MAX_QUESTIONS = 3;

/** Maximum number of acceptance criteria allowed in a draft spec. */
export const MAX_CRITERIA = 32;

/** Strict 32-character lowercase hexadecimal planning run identifier regex. */
export const PLAN_RUN_ID_PATTERN = /^[0-9a-f]{32}$/;

/** Strict 64-character lowercase hexadecimal SHA-256 digest regex. */
export const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** Maximum number of tasks allowed in a draft implementation plan. */
export const MAX_TASKS = 32;

const _MAX_EXCLUSIONS = 32;
const _MAX_TASK_FILES = 64;
const _MAX_TASK_LINKS = 64;
const _MAX_DIAGNOSTIC_PATH_SEGMENTS = 8;
const _MAX_DIAGNOSTIC_SEGMENT_CHARS = 48;
const _MAX_DIAGNOSTIC_PATH_CHARS = 120;
const _MAX_UNION_DETAIL_CHARS = 140;
const _MAX_DIAGNOSTIC_CHARS = 320;
const _VERIFICATION_LINK_ALTERNATIVES =
  "expected { criterionId, checkId } or { criterionId, manual: { steps, expected } }";
const _IDENTIFIER_SEGMENT_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const _ORDERED_OPTION_IDS = ["A", "B", "C"] as const;
const _CHECK_ID_PATTERN = /^[A-Za-z0-9_-]{1,48}$/;
const _QUESTION_ID_PATTERN = /^Q[1-3]$/;
const _CRITERION_ID_PATTERN = /^C(?:[1-9]|[12][0-9]|3[0-2])$/;
const _TASK_ID_PATTERN = /^T(?:[1-9]|[12][0-9]|3[0-2])$/;
const _WINDOWS_DRIVE_PATTERN = /^[A-Za-z]:/;
const _FILE_SCHEME_PATTERN = /^file:/i;
const _UNICODE_SPACES_PATTERN = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/;
const _UNPAIRED_SURROGATE_PATTERN =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const _JSON_TOKEN_PATTERN = /"(?:\\.|[^"\\])*"|[{}[\]:,]|[^\s{}[\]:,"]+/g;

type JsonContainerState =
  | { kind: "object"; expectKey: boolean; keys: Set<string> }
  | { kind: "array" };

/** Returns `true` when `text` contains no unpaired UTF-16 surrogates. */
export function isWellFormedUtf16(text: string): boolean {
  return !_UNPAIRED_SURROGATE_PATTERN.test(text);
}

/** Counts Unicode code points in a bounded well-formed string. */
function _countUnicodeCodePoints(text: string): number {
  return Array.from(text).length;
}

/** Checks that prose is nonblank, well-formed Unicode, and <= 2 KiB UTF-8. */
function _isValidProse(text: string): boolean {
  return (
    isWellFormedUtf16(text) &&
    text.trim().length > 0 &&
    Buffer.byteLength(text, "utf8") <= MAX_PROSE_BYTES
  );
}

/** Checks that a finding excerpt is nonblank single-line bounded Unicode. */
function _isValidExcerpt(text: string): boolean {
  return _isValidProse(text) && !text.includes("\n") && !text.includes("\r");
}

/** Checks that an option label is nonblank and at most 120 Unicode chars. */
function _isValidOptionLabel(text: string): boolean {
  return (
    _isValidProse(text) &&
    _countUnicodeCodePoints(text) <= MAX_OPTION_LABEL_CHARS
  );
}

/**
 * Checks lexical safety of a workspace-relative path for findings and targets.
 *
 * Rejects absolute paths, traversal, aliases, backslashes, Unicode spaces,
 * NUL/newline bytes, protected components, and `node_modules`.
 */
export function isSafePlanningRelativePath(relativePath: string): boolean {
  if (
    !_isValidExcerpt(relativePath) ||
    relativePath !== relativePath.trim() ||
    relativePath.includes("\0") ||
    relativePath.includes("\\") ||
    _UNICODE_SPACES_PATTERN.test(relativePath) ||
    isAbsolute(relativePath) ||
    relativePath.startsWith("/") ||
    relativePath.startsWith("@") ||
    relativePath === "~" ||
    relativePath.startsWith("~/") ||
    _WINDOWS_DRIVE_PATTERN.test(relativePath) ||
    _FILE_SCHEME_PATTERN.test(relativePath)
  ) {
    return false;
  }
  const segments = relativePath.split("/");
  return segments.every((segment) => {
    const normalized = segment.toLowerCase();
    return (
      segment.length > 0 &&
      segment !== "." &&
      segment !== ".." &&
      normalized !== "node_modules" &&
      !isProtectedComponent({ component: segment, isCaseInsensitive: true })
    );
  });
}

/** Decodes one JSON string token and validates it as well-formed Unicode. */
function _decodeJsonKeyToken(rawToken: string): string {
  const decoded: unknown = JSON.parse(rawToken);
  if (typeof decoded !== "string" || !isWellFormedUtf16(decoded)) {
    throw new Error("JSON object key must be well-formed Unicode.");
  }
  return decoded;
}

/** Detects duplicate decoded object keys anywhere in validated JSON text. */
function _assertNoDuplicateJsonKeys(text: string): void {
  const stack: JsonContainerState[] = [];
  Array.from(text.matchAll(_JSON_TOKEN_PATTERN)).forEach((match) => {
    const token = match[0];
    if (token === "{") {
      stack.push({ kind: "object", expectKey: true, keys: new Set() });
      return;
    }
    if (token === "[") {
      stack.push({ kind: "array" });
      return;
    }
    if (token === "}" || token === "]") {
      stack.pop();
      return;
    }
    const current = stack[stack.length - 1];
    if (current === undefined || current.kind !== "object") {
      return;
    }
    if (token === ",") {
      current.expectKey = true;
      return;
    }
    if (token === ":") {
      current.expectKey = false;
      return;
    }
    if (current.expectKey && token.startsWith('"')) {
      const decodedKey = _decodeJsonKeyToken(token);
      if (current.keys.has(decodedKey)) {
        throw new Error("Duplicate JSON object key is not permitted.");
      }
      current.keys.add(decodedKey);
      current.expectKey = false;
    }
  });
}

/**
 * Parses one bounded, well-formed UTF-8 JSON object without duplicate keys.
 *
 * Shared by planning response parsers and answer map resolution.
 */
export function parseStrictJsonObject(
  options: Readonly<{ text: string; label: string }>,
): Record<string, unknown> {
  const { text, label } = options;
  if (
    typeof text !== "string" ||
    Buffer.byteLength(text, "utf8") > MAX_PLANNING_RESPONSE_BYTES ||
    !isWellFormedUtf16(text)
  ) {
    throw new Error(
      `Invalid ${label}: must be well-formed UTF-8 within 64 KiB.`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(`Invalid ${label}: must be a single JSON object.`, {
      cause: error,
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid ${label}: top-level value must be a JSON object.`);
  }
  _assertNoDuplicateJsonKeys(text);
  return parsed as Record<string, unknown>;
}

const _PROSE_SCHEMA = z.string().refine(_isValidProse, {
  message: "Text must be nonblank well-formed Unicode within 2 KiB.",
});

const _EXCERPT_SCHEMA = z.string().refine(_isValidExcerpt, {
  message: "Excerpt must be nonblank single-line Unicode within 2 KiB.",
});

const _OPTION_LABEL_SCHEMA = z.string().refine(_isValidOptionLabel, {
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

const _CHECK_ID_SCHEMA = z.string().regex(_CHECK_ID_PATTERN);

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
  ctx: z.RefinementCtx,
): void {
  const seenLabels = new Set<string>();
  question.options.forEach((option, index) => {
    const expectedId = _ORDERED_OPTION_IDS[index];
    if (option.id !== expectedId) {
      ctx.addIssue({
        code: "custom",
        message: "Question options must use ordered IDs A, B, and optional C.",
      });
    }
    const normalizedLabel = option.label.trim();
    if (seenLabels.has(normalizedLabel)) {
      ctx.addIssue({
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
    ctx.addIssue({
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
  .superRefine((exploration, ctx) => {
    _refineOrderedIds({
      ids: exploration.questions.map((question) => {
        return question.id;
      }),
      prefix: "Q",
      label: "Question",
      ctx,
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

/** Builds a deduplication key for one link inside a single task. */
function _buildLinkDedupeKey(link: Readonly<VerificationLink>): string {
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
    task: Readonly<PlanTask>;
    criteriaIds: ReadonlySet<string>;
    coveredCriteria: Set<string>;
    ctx: z.RefinementCtx;
  }>,
): void {
  const { task, criteriaIds, coveredCriteria, ctx } = options;
  const seenFiles = new Set<string>();
  task.files.forEach((filePath) => {
    if (seenFiles.has(filePath)) {
      ctx.addIssue({
        code: "custom",
        message: `Task ${task.id} contains duplicate file targets.`,
      });
    }
    seenFiles.add(filePath);
  });
  const seenLinks = new Set<string>();
  task.links.forEach((link) => {
    if (!criteriaIds.has(link.criterionId)) {
      ctx.addIssue({
        code: "custom",
        message: `Task ${task.id} references unknown criterion ${link.criterionId}.`,
      });
    }
    const dedupeKey = _buildLinkDedupeKey(link);
    if (seenLinks.has(dedupeKey)) {
      ctx.addIssue({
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
    tasks: readonly PlanTask[];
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
  .superRefine((draft, ctx) => {
    const criterionIds = draft.spec.criteria.map((criterion) => {
      return criterion.id;
    });
    _refineOrderedIds({
      ids: criterionIds,
      prefix: "C",
      label: "Criterion",
      ctx,
    });
    _refineUniqueTrimmedStrings({
      values: draft.spec.criteria.map((criterion) => {
        return criterion.statement;
      }),
      message: "Spec criteria statements must be unique.",
      ctx,
    });
    _refineUniqueTrimmedStrings({
      values: draft.spec.exclusions,
      message: "Spec exclusions must be unique.",
      ctx,
    });
    _refineOrderedIds({
      ids: draft.plan.tasks.map((task) => {
        return task.id;
      }),
      prefix: "T",
      label: "Task",
      ctx,
    });
    _refineTasksAndCoverage({
      criteriaIds: new Set(criterionIds),
      tasks: draft.plan.tasks,
      ctx,
    });
  });

/** Planning depth (`standard` or `full`). */
export type PlanningDepth = z.infer<typeof PLANNING_DEPTH_SCHEMA>;

/** Question option identifier (`A`, `B`, or `C`). */
export type OptionId = z.infer<typeof OPTION_ID_SCHEMA>;

/** Question identifier (`Q1` through `Q3`). */
export type QuestionId = z.infer<typeof QUESTION_ID_SCHEMA>;

/** Acceptance criterion identifier (`C1` through `C32`). */
export type CriterionId = z.infer<typeof CRITERION_ID_SCHEMA>;

/** Plan task identifier (`T1` through `T32`). */
export type TaskId = z.infer<typeof TASK_ID_SCHEMA>;

/** One cited workspace finding in an exploration response. */
export type Finding = z.infer<typeof FINDING_SCHEMA>;

/** One labeled option with consequences in a planning question. */
export type QuestionOption = z.infer<typeof QUESTION_OPTION_SCHEMA>;

/** One bounded planning question with recommendation and change condition. */
export type Question = z.infer<typeof QUESTION_SCHEMA>;

/** Validated version-1 exploration model response. */
export type Exploration = z.infer<typeof EXPLORATION_SCHEMA>;

/** One observable acceptance criterion in the spec. */
export type Criterion = z.infer<typeof CRITERION_SCHEMA>;

/** One manual verification procedure and expected observation. */
export type ManualVerification = z.infer<typeof MANUAL_VERIFICATION_SCHEMA>;

/** One verification link pairing a criterion with a check ID or manual test. */
export type VerificationLink = z.infer<typeof VERIFICATION_LINK_SCHEMA>;

/** One ordered implementation task in a draft plan. */
export type PlanTask = z.infer<typeof PLAN_TASK_SCHEMA>;

/** Validated version-1 joint spec and implementation plan draft. */
export type Draft = z.infer<typeof DRAFT_SCHEMA>;

/** One derived criterion-to-task verification coverage row. */
export type CoverageRow =
  | {
      criterionId: CriterionId;
      statement: string;
      taskId: TaskId;
      method: "check";
      checkId: string;
      verified: false;
    }
  | {
      criterionId: CriterionId;
      statement: string;
      taskId: TaskId;
      method: "manual";
      manual: ManualVerification;
      verified: false;
    };

/** Enforces depth-specific question count and approach/clarification order. */
function _assertQuestionsMatchDepth(
  options: Readonly<{ questions: readonly Question[]; depth: PlanningDepth }>,
): void {
  const { questions, depth } = options;
  if (depth === "standard") {
    const hasApproach = questions.some((question) => {
      return question.kind !== "clarification";
    });
    if (hasApproach) {
      throw new Error(
        "Standard depth permits only clarification questions, not approach comparisons.",
      );
    }
    return;
  }
  const firstQuestion = questions[0];
  if (firstQuestion === undefined || firstQuestion.kind !== "approach") {
    throw new Error(
      "Full depth requires Q1 to be an approach comparison question.",
    );
  }
  const hasExtraApproach = questions.slice(1).some((question) => {
    return question.kind !== "clarification";
  });
  if (hasExtraApproach) {
    throw new Error(
      "Full depth allows only clarifications after the initial approach comparison.",
    );
  }
}

type ZodIssueItem = z.ZodError["issues"][number];

/** Bounds a diagnostic string to `maxChars` code units. */
function _boundDiagnostic(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  return `${text.slice(0, maxChars - 3)}...`;
}

/** Replaces ASCII and C1 control code points with `?` in path segments. */
function _replaceControlChars(text: string): string {
  return Array.from(text)
    .map((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? "?" : character;
    })
    .join("");
}

/** Formats one bounded schema path segment safely without control characters. */
function _formatPathSegment(segment: PropertyKey, isFirst: boolean): string {
  if (typeof segment === "number") {
    return `[${segment}]`;
  }
  const rawKey = typeof segment === "symbol" ? segment.toString() : segment;
  const cleaned = _replaceControlChars(rawKey);
  const bounded = _boundDiagnostic(cleaned, _MAX_DIAGNOSTIC_SEGMENT_CHARS);
  if (_IDENTIFIER_SEGMENT_PATTERN.test(bounded)) {
    return isFirst ? bounded : `.${bounded}`;
  }
  return `[${JSON.stringify(bounded)}]`;
}

/** Formats a bounded dotted/indexed schema path from Zod issue segments. */
function _formatSchemaPath(path: readonly PropertyKey[]): string {
  if (path.length === 0) {
    return "";
  }
  const limited = path.slice(0, _MAX_DIAGNOSTIC_PATH_SEGMENTS);
  const formatted = limited
    .map((segment, index) => {
      return _formatPathSegment(segment, index === 0);
    })
    .join("");
  const suffix = path.length > _MAX_DIAGNOSTIC_PATH_SEGMENTS ? "..." : "";
  return _boundDiagnostic(`${formatted}${suffix}`, _MAX_DIAGNOSTIC_PATH_CHARS);
}

/** Returns `true` when `path` points to a task verification link element. */
function _isVerificationLinkPath(path: readonly PropertyKey[]): boolean {
  return (
    path.length === 5 &&
    path[0] === "plan" &&
    path[1] === "tasks" &&
    typeof path[2] === "number" &&
    path[3] === "links" &&
    typeof path[4] === "number"
  );
}

/** Picks the unique union branch lacking `unrecognized_keys`, if any. */
function _pickMatchedUnionBranch(
  branches: ReadonlyArray<readonly ZodIssueItem[]>,
): readonly ZodIssueItem[] | undefined {
  const cleanBranches = branches.filter((branch) => {
    return (
      branch.length > 0 &&
      !branch.some((entry) => {
        return entry.code === "unrecognized_keys";
      })
    );
  });
  return cleanBranches.length === 1 ? cleanBranches[0] : undefined;
}

/** Formats one nested union branch issue with bounded sub-path and message. */
function _formatUnionSubIssue(
  issue: Readonly<ZodIssueItem> | undefined,
): string | undefined {
  if (issue === undefined) {
    return undefined;
  }
  const subPath = _formatSchemaPath(issue.path);
  const rawDetail =
    subPath === "" ? issue.message : `${subPath}: ${issue.message}`;
  return _boundDiagnostic(rawDetail, _MAX_UNION_DETAIL_CHARS);
}

/** Formats a Zod `invalid_union` issue with path and expected alternatives. */
function _formatUnionIssue(
  issue: Readonly<Extract<ZodIssueItem, { code: "invalid_union" }>>,
): string {
  const pathText = _formatSchemaPath(issue.path);
  const prefix = pathText === "" ? "" : `at ${pathText}: `;
  if (_isVerificationLinkPath(issue.path)) {
    const matchedBranch = _pickMatchedUnionBranch(issue.errors);
    const detail = _formatUnionSubIssue(matchedBranch?.[0]);
    const body =
      detail === undefined
        ? _VERIFICATION_LINK_ALTERNATIVES
        : `${_VERIFICATION_LINK_ALTERNATIVES} (${detail})`;
    return _boundDiagnostic(`${prefix}${body}`, _MAX_DIAGNOSTIC_CHARS);
  }
  const fallbackBranch =
    _pickMatchedUnionBranch(issue.errors) ?? issue.errors[0];
  const detail = _formatUnionSubIssue(fallbackBranch?.[0]) ?? issue.message;
  return _boundDiagnostic(`${prefix}${detail}`, _MAX_DIAGNOSTIC_CHARS);
}

/** Formats one Zod validation issue with bounded schema path and details. */
function _formatZodIssue(issue: Readonly<ZodIssueItem> | undefined): string {
  if (issue === undefined) {
    return "Schema validation failed.";
  }
  if (issue.code === "invalid_union") {
    return _formatUnionIssue(issue);
  }
  const pathText = _formatSchemaPath(issue.path);
  const raw =
    pathText === "" ? issue.message : `at ${pathText}: ${issue.message}`;
  return _boundDiagnostic(raw, _MAX_DIAGNOSTIC_CHARS);
}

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
  });
  const parsed = EXPLORATION_SCHEMA.safeParse(rawObject);
  if (!parsed.success) {
    const issueMessage = _formatZodIssue(parsed.error.issues[0]);
    throw new Error(`Invalid exploration response: ${issueMessage}`);
  }
  _assertQuestionsMatchDepth({
    questions: parsed.data.questions,
    depth: depthResult.data,
  });
  return parsed.data;
}

/** Verifies caller check IDs are valid and all draft check links match them. */
function _assertDeclaredCheckLinks(
  options: Readonly<{ draft: Readonly<Draft>; checkIds: readonly string[] }>,
): void {
  const allowedCheckIds = new Set<string>();
  options.checkIds.forEach((checkId) => {
    if (!_CHECK_ID_PATTERN.test(checkId)) {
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
  });
  const parsed = DRAFT_SCHEMA.safeParse(rawObject);
  if (!parsed.success) {
    const issueMessage = _formatZodIssue(parsed.error.issues[0]);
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
    const issueMessage = _formatZodIssue(validated.error.issues[0]);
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
