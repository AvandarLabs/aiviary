import { z } from "zod";
import type { OptionId, Question } from "../records/records.types.ts";
import {
  MAX_PLANNING_RESPONSE_BYTES,
  MAX_PROSE_BYTES,
  MAX_QUESTIONS,
} from "../records/recordsPathHelpers.ts";
import {
  OPTION_ID_SCHEMA,
  QUESTION_ID_SCHEMA,
  QUESTION_SCHEMA,
} from "../records/recordsSchemaHelpers.ts";
import {
  isWellFormedUtf16,
  parseStrictJsonObject,
} from "../sharedHelpers/jsonObjectHelpers.ts";

const _ASSUMPTION_PROSE_SCHEMA = z.string().refine((value) => {
  return (
    isWellFormedUtf16(value) &&
    value.trim().length > 0 &&
    Buffer.byteLength(value, "utf8") <= MAX_PROSE_BYTES
  );
});

/** Strict Zod schema for resolution provenance sources. */
export const RESOLUTION_SOURCE_SCHEMA = z.enum([
  "explicit",
  "dismissed",
  "defaulted",
]);

const _EXPLICIT_RESOLUTION_SCHEMA = z.strictObject({
  questionId: QUESTION_ID_SCHEMA,
  optionId: OPTION_ID_SCHEMA,
  source: z.literal("explicit"),
});

const _ASSUMED_RESOLUTION_SCHEMA = z.strictObject({
  questionId: QUESTION_ID_SCHEMA,
  optionId: OPTION_ID_SCHEMA,
  source: z.enum(["dismissed", "defaulted"]),
  reason: _ASSUMPTION_PROSE_SCHEMA,
  changeCondition: _ASSUMPTION_PROSE_SCHEMA,
});

/** Strict Zod schema for one question resolution with assumption provenance. */
export const RESOLUTION_SCHEMA = z.discriminatedUnion("source", [
  _EXPLICIT_RESOLUTION_SCHEMA,
  _ASSUMED_RESOLUTION_SCHEMA,
]);

/** Provenance distinguishing explicit user choices from assumed defaults. */
export type ResolutionSource = z.infer<typeof RESOLUTION_SOURCE_SCHEMA>;

/** One validated question resolution preserving option ID and provenance. */
export type Resolution = z.infer<typeof RESOLUTION_SCHEMA>;

/** Options accepted by `applyAnswers`. */
export type ApplyAnswersOptions = {
  questions: readonly Question[];
  resolutions?: readonly Resolution[];
  answers?: string;
  assumeDefaults?: boolean;
};

/** Clones one validated resolution so returned data shares no input refs. */
function _cloneResolution(resolution: Readonly<Resolution>): Resolution {
  if (resolution.source === "explicit") {
    return {
      questionId: resolution.questionId,
      optionId: resolution.optionId,
      source: "explicit",
    };
  }
  return {
    questionId: resolution.questionId,
    optionId: resolution.optionId,
    source: resolution.source,
    reason: resolution.reason,
    changeCondition: resolution.changeCondition,
  };
}

/** Builds an assumed resolution preserving the question's recommended ID. */
function _buildAssumedResolution(
  options: Readonly<{
    question: Readonly<Question>;
    source: "dismissed" | "defaulted";
  }>,
): Resolution {
  return {
    questionId: options.question.id,
    optionId: options.question.recommendedOptionId,
    source: options.source,
    reason: options.question.recommendationReason,
    changeCondition: options.question.changeCondition,
  };
}

/** Validates ordered input questions and indexes them by stable ID. */
function _indexValidatedQuestions(
  questions: readonly Question[],
): Map<string, Question> {
  const listResult = z
    .array(QUESTION_SCHEMA)
    .max(MAX_QUESTIONS)
    .safeParse(questions);
  if (!listResult.success) {
    throw new Error("Questions must satisfy the planning question schema.");
  }
  const byId = new Map<string, Question>();
  listResult.data.forEach((question, index) => {
    const expectedId = `Q${index + 1}`;
    if (question.id !== expectedId) {
      throw new Error(
        "Questions must be ordered starting at Q1 without gaps or duplicates.",
      );
    }
    byId.set(question.id, question);
  });
  return byId;
}

/** Validates one existing resolution against its question and prior map. */
function _validateOneExistingResolution(
  options: Readonly<{
    entry: Readonly<Resolution>;
    questionById: ReadonlyMap<string, Question>;
    resolvedById: ReadonlyMap<string, Resolution>;
  }>,
): Resolution {
  const parsed = RESOLUTION_SCHEMA.safeParse(options.entry);
  if (!parsed.success) {
    throw new Error("Existing resolutions contain an invalid entry.");
  }
  const resolution = parsed.data;
  const question = options.questionById.get(resolution.questionId);
  if (question === undefined) {
    throw new Error(
      `Existing resolution references unknown question ${resolution.questionId}.`,
    );
  }
  if (options.resolvedById.has(resolution.questionId)) {
    throw new Error(
      `Duplicate existing resolution for question ${resolution.questionId}.`,
    );
  }
  const hasOption = question.options.some((option) => {
    return option.id === resolution.optionId;
  });
  if (!hasOption) {
    throw new Error(
      `Existing resolution option ${resolution.optionId} is invalid for ${question.id}.`,
    );
  }
  if (
    resolution.source !== "explicit" &&
    (resolution.optionId !== question.recommendedOptionId ||
      resolution.reason !== question.recommendationReason ||
      resolution.changeCondition !== question.changeCondition)
  ) {
    throw new Error(
      `Assumed resolution for ${question.id} does not match its recommendation.`,
    );
  }
  return _cloneResolution(resolution);
}

/** Validates prior resolutions against `questionById` and returns clones. */
function _indexExistingResolutions(
  options: Readonly<{
    resolutions: readonly Resolution[];
    questionById: ReadonlyMap<string, Question>;
  }>,
): Map<string, Resolution> {
  const resolvedById = new Map<string, Resolution>();
  options.resolutions.forEach((entry) => {
    const validated = _validateOneExistingResolution({
      entry,
      questionById: options.questionById,
      resolvedById,
    });
    resolvedById.set(validated.questionId, validated);
  });
  return resolvedById;
}

type ValidatedAnswerEntry = {
  question: Question;
  choice: "dismiss" | OptionId;
};

/** Validates an entire raw JSON answer map before applying any entry. */
function _parseValidatedAnswerEntries(
  options: Readonly<{
    rawAnswers: string;
    questionById: ReadonlyMap<string, Question>;
    resolvedById: ReadonlyMap<string, Resolution>;
  }>,
): ValidatedAnswerEntry[] {
  const rawObject = parseStrictJsonObject({
    text: options.rawAnswers,
    label: "answers map",
    maxBytes: MAX_PLANNING_RESPONSE_BYTES,
  });
  const entries = Object.entries(rawObject);
  if (entries.length === 0) {
    throw new Error("Answers map must include at least one pending question.");
  }
  return entries.map(([questionId, rawChoice]) => {
    if (typeof rawChoice !== "string") {
      throw new Error("Answers must be a flat JSON object of string choices.");
    }
    if (!isWellFormedUtf16(rawChoice)) {
      throw new Error(`Answer for ${questionId} must be well-formed Unicode.`);
    }
    const question = options.questionById.get(questionId);
    if (question === undefined) {
      throw new Error(`Unknown question ID: ${questionId}.`);
    }
    if (options.resolvedById.has(questionId)) {
      throw new Error(`Question ${questionId} is already resolved.`);
    }
    if (rawChoice === "dismiss") {
      return { question, choice: "dismiss" as const };
    }
    const matchedOption = question.options.find((option) => {
      return option.id === rawChoice;
    });
    if (matchedOption === undefined) {
      throw new Error(`Invalid choice for question ${questionId}.`);
    }
    return { question, choice: matchedOption.id };
  });
}

/** Orders merged resolutions to match the question sequence (`Q1..Qn`). */
function _orderResolutions(
  options: Readonly<{
    questions: readonly Question[];
    resolvedById: ReadonlyMap<string, Resolution>;
  }>,
): Resolution[] {
  const ordered: Resolution[] = [];
  options.questions.forEach((question) => {
    const resolution = options.resolvedById.get(question.id);
    if (resolution !== undefined) {
      ordered.push(resolution);
    }
  });
  return ordered;
}

/** Applies validated answer entries into `resolvedById`. */
function _applyValidatedAnswers(
  options: Readonly<{
    entries: readonly ValidatedAnswerEntry[];
    resolvedById: Map<string, Resolution>;
  }>,
): void {
  options.entries.forEach(({ question, choice }) => {
    if (choice === "dismiss") {
      options.resolvedById.set(
        question.id,
        _buildAssumedResolution({ question, source: "dismissed" }),
      );
      return;
    }
    options.resolvedById.set(question.id, {
      questionId: question.id,
      optionId: choice,
      source: "explicit",
    });
  });
}

/**
 * Validates and applies either a raw JSON answer map or explicit default
 * assumptions to pending planning questions without mutating any inputs.
 *
 * Detects duplicate decoded JSON keys before parsing collapses them, validates
 * the entire flat map atomically, preserves stable option IDs (including
 * recommended B on dismissal or default), and returns resolutions in question
 * order.
 */
export function applyAnswers(
  options: Readonly<ApplyAnswersOptions>,
): Resolution[] {
  const questionById = _indexValidatedQuestions(options.questions);
  const resolvedById = _indexExistingResolutions({
    resolutions: options.resolutions ?? [],
    questionById,
  });
  const rawAnswers = options.answers;
  const shouldAssumeDefaults = options.assumeDefaults ?? false;
  if (rawAnswers !== undefined && shouldAssumeDefaults) {
    throw new Error("Cannot combine answers map with assumeDefaults.");
  }
  if (rawAnswers === undefined && !shouldAssumeDefaults) {
    throw new Error("Provide either an answers JSON map or assumeDefaults.");
  }
  const pendingQuestions = options.questions.filter((question) => {
    return !resolvedById.has(question.id);
  });
  if (pendingQuestions.length === 0) {
    throw new Error("No pending questions remain to resolve.");
  }
  if (shouldAssumeDefaults) {
    pendingQuestions.forEach((question) => {
      resolvedById.set(
        question.id,
        _buildAssumedResolution({ question, source: "defaulted" }),
      );
    });
    return _orderResolutions({ questions: options.questions, resolvedById });
  }
  if (rawAnswers === undefined) {
    throw new Error("Provide either an answers JSON map or assumeDefaults.");
  }
  const validatedEntries = _parseValidatedAnswerEntries({
    rawAnswers,
    questionById,
    resolvedById,
  });
  _applyValidatedAnswers({ entries: validatedEntries, resolvedById });
  return _orderResolutions({ questions: options.questions, resolvedById });
}
