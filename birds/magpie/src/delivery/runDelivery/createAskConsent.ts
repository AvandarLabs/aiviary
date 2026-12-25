import { Output } from "@avandar/aiviary-core";
import { selectOptionWithAbort } from "../../planning/runPlanning/runPlanningTerminalHelpers.ts";
import type { AskConsent } from "../conversation/buildConversation.types.ts";

/** Refuse comes first, so that a stray Enter allows nothing. */
const _ANSWERS = ["Refuse", "Allow"] as const;

/** Prints the question and waits for a choice in a menu. */
async function _askOnTerminal(
  options: Readonly<Parameters<AskConsent>[0]>,
): Promise<boolean> {
  const { title, message, signal } = options;
  // The menu redraws itself and allows only a title of one line.
  process.stderr.write(`${title}\n${message}\n`);
  try {
    const answerIndex = await selectOptionWithAbort({
      title: "Allow this command?",
      labels: _ANSWERS,
      signal,
    });
    return _ANSWERS[answerIndex ?? 0] === "Allow";
  } finally {
    if (signal.aborted) {
      // A withdrawn menu keeps listening until it sees a key. Without this,
      // the next answer would go to both menus.
      process.stdin.emit("keypress", "", { name: "escape" });
      Output.warning("Nobody answered in time, so the command was refused.");
    }
  }
}

/**
 * Creates the function that asks a person about a risky command.
 *
 * Without a terminal every command is refused, and stderr says which one.
 */
export function createAskConsent(
  options: Readonly<{ isInteractive: boolean }>,
): AskConsent {
  return async (question) => {
    if (options.isInteractive) {
      return _askOnTerminal(question);
    }
    Output.warning(
      `Refused, because there is no terminal to ask on. ${question.message}`,
    );
    return false;
  };
}
