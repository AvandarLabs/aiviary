import type { PlanningDepth, Question } from "../records/records.types.ts";

/** Enforces ordered question IDs and depth-specific approach rules. */
export function assertQuestionsMatchDepth(
  options: Readonly<{ questions: readonly Question[]; depth: PlanningDepth }>,
): void {
  const { questions, depth } = options;
  questions.forEach((question, index) => {
    if (question.id !== `Q${index + 1}`) {
      throw new Error("Planning questions must be ordered Q1..Qn.");
    }
  });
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
