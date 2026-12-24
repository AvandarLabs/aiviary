import { Output } from "@avandar/aiviary-core";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { escapeForDisplay } from "../../guards/safety/safetyConfirmHelpers.ts";
import { applyAnswers } from "../applyAnswers/applyAnswers.ts";
import type { Question, QuestionOption } from "../records/records.types.ts";
import { getOutstandingQuestionsFromSavedPlan } from "../review/reviewHelpers.ts";
import type { SavedPlan } from "../store/store.types.ts";
import { saveProgress } from "../store/storeHelpers.ts";
import type {
  PromptMenuChoice,
  QuestionPromptOutcome,
} from "./runPlanning.types.ts";
import {
  assertNotAborted,
  selectOptionWithAbort,
} from "./runPlanningTerminalHelpers.ts";

type SavePromptedAnswerOptions = {
  scope: WorkspaceScope;
  plan: SavedPlan;
  questionId: Question["id"];
  picked: PromptMenuChoice;
  signal: AbortSignal | undefined;
};

/** Orders options with recommended first while retaining stable IDs. */
function _orderQuestionOptions(question: Readonly<Question>): QuestionOption[] {
  return [
    ...question.options.filter((option) => {
      return option.id === question.recommendedOptionId;
    }),
    ...question.options.filter((option) => {
      return option.id !== question.recommendedOptionId;
    }),
  ];
}

/** Fits a menu label conservatively within the terminal's display columns. */
function _fitMenuLabel(label: string): string {
  const width = Math.max((process.stderr.columns || 80) - 2, 1);
  let used = 0;
  let result = "";
  for (const character of label) {
    const characterWidth = character.codePointAt(0)! < 128 ? 1 : 2;
    if (used + characterWidth > width) {
      break;
    }
    result += character;
    used += characterWidth;
  }
  return result;
}

/** Prints escaped question context and asks one choice on stderr. */
async function _promptOneQuestion(
  options: Readonly<{
    question: Readonly<Question>;
    signal: AbortSignal | undefined;
  }>,
): Promise<PromptMenuChoice | undefined> {
  const { question } = options;
  const ordered = _orderQuestionOptions(question);
  const details = [
    `${question.id} (${question.kind}): ${escapeForDisplay(question.prompt)}`,
    ...ordered.map((option) => {
      const marker =
        option.id === question.recommendedOptionId ? " (recommended)" : "";
      return `  ${option.id}${marker}: ${escapeForDisplay(option.label)} - ${escapeForDisplay(option.consequences)}`;
    }),
    `  Why recommended: ${escapeForDisplay(question.recommendationReason)}`,
    `  Would change if: ${escapeForDisplay(question.changeCondition)}`,
  ];
  process.stderr.write(`${details.join("\n")}\n`);
  const menuChoices: PromptMenuChoice[] = [
    ...ordered.map((option): PromptMenuChoice => {
      return { kind: "option", optionId: option.id };
    }),
    { kind: "dismiss" },
  ];
  const labels = [
    ...ordered.map((option) => {
      const marker =
        option.id === question.recommendedOptionId ? " (recommended)" : "";
      return _fitMenuLabel(
        `${option.id}${marker}: ${escapeForDisplay(option.label)}`,
      );
    }),
    _fitMenuLabel(
      `Dismiss (assume recommended ${question.recommendedOptionId})`,
    ),
  ];
  const selectedIndex = await selectOptionWithAbort({
    title: _fitMenuLabel(`Choose an answer for ${question.id}`),
    labels,
    signal: options.signal,
  });
  return selectedIndex === undefined ? undefined : menuChoices[selectedIndex];
}

/** Persists one interactively chosen or dismissed answer immediately. */
async function _savePromptedAnswer(
  options: Readonly<SavePromptedAnswerOptions>,
): Promise<SavedPlan> {
  assertNotAborted(options.signal);
  const answerValue =
    options.picked.kind === "dismiss" ? "dismiss" : options.picked.optionId;
  const nextResolutions = applyAnswers({
    questions: options.plan.progress.questions,
    resolutions: options.plan.progress.resolutions,
    answers: JSON.stringify({ [options.questionId]: answerValue }),
  });
  return saveProgress({
    scope: options.scope,
    expected: options.plan,
    progress: {
      ...options.plan.progress,
      resolutions: nextResolutions,
    },
  });
}

/** Prompts remaining questions sequentially, saving each choice immediately. */
async function _promptRemainingQuestions(
  options: Readonly<{
    scope: WorkspaceScope;
    plan: SavedPlan;
    signal: AbortSignal | undefined;
  }>,
): Promise<QuestionPromptOutcome> {
  const outstanding = getOutstandingQuestionsFromSavedPlan(options.plan);
  let currentPlan = options.plan;
  for (const question of outstanding) {
    assertNotAborted(options.signal);
    const picked = await _promptOneQuestion({
      question,
      signal: options.signal,
    });
    if (picked === undefined) {
      return { cancelled: true, plan: currentPlan };
    }
    currentPlan = await _savePromptedAnswer({
      scope: options.scope,
      plan: currentPlan,
      questionId: question.id,
      picked,
      signal: options.signal,
    });
  }
  return { cancelled: false, plan: currentPlan };
}

/** Runs interactive question prompts and reports cancellation if aborted. */
export async function collectInteractiveAnswers(
  options: Readonly<{
    scope: WorkspaceScope;
    plan: SavedPlan;
    signal: AbortSignal | undefined;
  }>,
): Promise<SavedPlan | undefined> {
  const outcome = await _promptRemainingQuestions(options);
  if (outcome.cancelled) {
    Output.error({
      command: "magpie --magpie-plan",
      message: "Planning questions cancelled; progress saved.",
      fix: `Resume with: magpie --magpie-plan --resume ${outcome.plan.runId}`,
    });
    return undefined;
  }
  return outcome.plan;
}
