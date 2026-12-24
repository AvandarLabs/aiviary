import { setImmediate as waitForImmediate } from "node:timers/promises";
import { Output, askIfMissing, selectOption } from "@avandar/aiviary-core";
import type { PlanningNewRequest } from "../args/args.types.ts";
import type { PlanningDepth } from "../records/records.types.ts";
import { MAX_PROSE_BYTES } from "../records/recordsPathHelpers.ts";
import {
  formatQuestionsForTerminal,
  formatReviewForTerminal,
} from "../review/reviewFormatHelpers/reviewFormatHelpers.ts";
import {
  buildNextCommandFromSavedPlan,
  createReviewFromSavedPlan,
  createCliResultFromSavedPlan,
  getOutstandingQuestionsFromSavedPlan,
} from "../review/reviewHelpers.ts";
import { isWellFormedUtf16 } from "../sharedHelpers/jsonObjectHelpers.ts";
import type { SavedPlan } from "../store/store.types.ts";

const _DEPTH_MENU_LABELS = [
  "full (default) - compare approaches, then up to 2 clarifications",
  "standard - up to 3 clarifications, skip approach comparison",
] as const;

/** Throws if `signal` has aborted before or between planning stages. */
export function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error("Planning run was interrupted.");
  }
}

/** Writes one single-line JSON result to stdout unless aborted. */
export function emitPlanningResult(
  options: Readonly<{
    plan: Readonly<SavedPlan>;
    signal: AbortSignal | undefined;
  }>,
): void {
  assertNotAborted(options.signal);
  const payload = createCliResultFromSavedPlan(options.plan);
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

/** Prints read-back review on stderr for any `SavedPlan`. */
export function renderReadBackReview(plan: Readonly<SavedPlan>): void {
  const review = createReviewFromSavedPlan(plan);
  process.stderr.write(
    formatReviewForTerminal({
      review,
      runId: plan.runId,
      state: plan.state,
      nextCommand: buildNextCommandFromSavedPlan(plan),
    }),
  );
  if (plan.state === "questions") {
    const questionsText = formatQuestionsForTerminal(
      getOutstandingQuestionsFromSavedPlan(plan),
    );
    if (questionsText !== "") {
      process.stderr.write(questionsText);
    }
  }
}

/** Awaits a terminal prompt promise while racing an optional `AbortSignal`. */
async function _racePromptWithSignal<TResult>(
  options: Readonly<{
    promptPromise: Promise<TResult>;
    signal: AbortSignal | undefined;
    onAbortCleanup: () => void;
  }>,
): Promise<TResult> {
  const { promptPromise, signal, onAbortCleanup } = options;
  if (signal === undefined) {
    return promptPromise;
  }
  return new Promise<TResult>((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) {
        return;
      }
      settled = true;
      onAbortCleanup();
      reject(new Error("Planning run was interrupted."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promptPromise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Waits for a complete input poll without new bytes or an interruption. */
async function _waitForQuietTerminalInput(
  options: Readonly<{
    getInputVersion: () => number;
    signal: AbortSignal | undefined;
  }>,
): Promise<void> {
  const inputVersion = options.getInputVersion();
  // The first turn may finish the current poll; the second follows a new one.
  await waitForImmediate();
  await waitForImmediate();
  assertNotAborted(options.signal);
  if (inputVersion !== options.getInputVersion()) {
    await _waitForQuietTerminalInput(options);
  }
}

/** Discards queued terminal bytes through the stream without blocking. */
async function _discardQueuedTerminalInput(
  signal: AbortSignal | undefined,
): Promise<void> {
  const input = process.stdin;
  if (input.isTTY !== true) {
    return;
  }
  const originalRawMode = input.isRaw;
  let inputVersion = 0;
  const onData = (): void => {
    inputVersion += 1;
  };
  try {
    input.setRawMode(true);
    input.on("data", onData);
    input.resume();
    await _waitForQuietTerminalInput({
      getInputVersion: () => {
        return inputVersion;
      },
      signal,
    });
  } finally {
    input.off("data", onData);
    input.pause();
    input.setRawMode(originalRawMode);
  }
}

/** Runs `selectOption` while honoring external `AbortSignal` termination. */
export async function selectOptionWithAbort(
  options: Readonly<{
    title: string;
    labels: readonly string[];
    signal: AbortSignal | undefined;
  }>,
): Promise<number | undefined> {
  assertNotAborted(options.signal);
  await _discardQueuedTerminalInput(options.signal);
  assertNotAborted(options.signal);
  return _racePromptWithSignal({
    promptPromise: selectOption({
      title: options.title,
      labels: options.labels,
    }),
    signal: options.signal,
    onAbortCleanup: () => {
      if (process.stdin.isTTY === true) {
        process.stdin.setRawMode?.(false);
      }
      process.stdin.pause();
    },
  });
}

/** Reads missing goal via core `askIfMissing` with abort protection. */
async function _getNewRunGoal(
  options: Readonly<{
    given: string | undefined;
    isInteractive: boolean;
    signal: AbortSignal | undefined;
  }>,
): Promise<string> {
  assertNotAborted(options.signal);
  const promptPromise = askIfMissing({
    given: options.given,
    isInteractive: options.isInteractive,
    question: {
      subject: "planning goal",
      label: "What would you like Magpie to plan?",
      flag: '--goal "Reject impossible dates"',
    },
  });
  const goal = options.isInteractive
    ? await _racePromptWithSignal({
        promptPromise,
        signal: options.signal,
        onAbortCleanup: () => {
          if (process.stdin.isTTY === true) {
            process.stdin.setRawMode?.(false);
          }
          process.stdin.destroy();
        },
      })
    : await promptPromise;
  assertNotAborted(options.signal);
  if (
    !isWellFormedUtf16(goal) ||
    goal.trim().length === 0 ||
    Buffer.byteLength(goal, "utf8") > MAX_PROSE_BYTES
  ) {
    throw new Error(
      "Planning goal must be nonblank well-formed text within 2,048 UTF-8 bytes.",
    );
  }
  return goal;
}

/** Reads missing depth (`full` first on TTY, default `full` off-TTY). */
async function _getNewRunDepth(
  options: Readonly<{
    given: PlanningDepth | undefined;
    isInteractive: boolean;
    signal: AbortSignal | undefined;
  }>,
): Promise<PlanningDepth | undefined> {
  assertNotAborted(options.signal);
  if (options.given !== undefined) {
    return options.given;
  }
  if (!options.isInteractive) {
    return "full";
  }
  const choice = await selectOptionWithAbort({
    title: "Select planning depth",
    labels: _DEPTH_MENU_LABELS,
    signal: options.signal,
  });
  if (choice === undefined) {
    return undefined;
  }
  return choice === 0 ? "full" : "standard";
}

/** Reads new-run goal and depth before creating workspace state. */
export async function getNewRunInputs(
  options: Readonly<{
    request: Readonly<PlanningNewRequest>;
    isInteractive: boolean;
    signal: AbortSignal | undefined;
  }>,
): Promise<{ goal: string; depth: PlanningDepth } | undefined> {
  const goal = await _getNewRunGoal({
    given: options.request.goal,
    isInteractive: options.isInteractive,
    signal: options.signal,
  });
  const depth = await _getNewRunDepth({
    given: options.request.depth,
    isInteractive: options.isInteractive,
    signal: options.signal,
  });
  if (depth === undefined) {
    Output.error({
      command: "magpie --magpie-plan",
      message: "Depth selection cancelled.",
      fix: "Pass --depth full or --depth standard to skip the prompt.",
    });
    return undefined;
  }
  return { goal, depth };
}
