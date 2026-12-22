import type {
  Resolution,
  ResolutionSource,
} from "../applyAnswers/applyAnswers.ts";
import type {
  OptionId,
  PlanningDepth,
  Question,
  QuestionId,
} from "../records/records.types.ts";

/** Controller-derived approach selection bound into a full-depth draft. */
export type SelectedApproach = {
  questionId: "Q1";
  optionId: OptionId;
  label: string;
  consequences: string;
  source: ResolutionSource;
};

/** Controller-derived assumption provenance frozen into a draft. */
export type PlanAssumption = {
  questionId: QuestionId;
  kind: "approach" | "clarification";
  prompt: string;
  optionId: OptionId;
  label: string;
  consequences: string;
  source: "dismissed" | "defaulted";
  reason: string;
  changeCondition: string;
};

/** Minimal progress slice required to derive approach and assumptions. */
export type ProgressDerivationSource = {
  inputs: { depth: PlanningDepth };
  questions: readonly Question[];
  resolutions: readonly Resolution[];
};

/**
 * Derives `selectedApproach` for full-depth progress from resolved `Q1`.
 *
 * When `strict` is `true`, throws if `Q1` or its chosen option is missing.
 */
export function createSelectedApproachFromProgress(
  options: Readonly<{
    progress: Readonly<ProgressDerivationSource>;
    strict?: boolean;
  }>,
): SelectedApproach | undefined {
  const { progress, strict = false } = options;
  if (progress.inputs.depth !== "full") {
    return undefined;
  }
  const question = progress.questions[0];
  const resolution = progress.resolutions.find((entry) => {
    return entry.questionId === "Q1";
  });
  if (
    question === undefined ||
    question.id !== "Q1" ||
    question.kind !== "approach" ||
    resolution === undefined
  ) {
    if (strict) {
      throw new Error(
        "Full-depth draft requires a resolved Q1 approach choice.",
      );
    }
    return undefined;
  }
  const option = question.options.find((entry) => {
    return entry.id === resolution.optionId;
  });
  if (option === undefined) {
    if (strict) {
      throw new Error("Resolved Q1 option is missing from question Q1.");
    }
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

/**
 * Derives assumption provenance entries from dismissed or defaulted choices.
 *
 * When `strict` is `true`, throws if a resolution references a missing
 * question or option.
 */
export function createAssumptionsFromProgress(
  options: Readonly<{
    progress: Readonly<ProgressDerivationSource>;
    strict?: boolean;
  }>,
): PlanAssumption[] {
  const { progress, strict = false } = options;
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
      if (strict) {
        throw new Error("Assumed resolution does not match saved question.");
      }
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
