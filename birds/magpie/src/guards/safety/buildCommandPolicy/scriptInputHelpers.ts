import type { ShellWord } from "../safety.types.ts";
import type { ParsedRedirect } from "../shellCommandRuleHelpers/shellCommandRuleHelpers.ts";
import type {
  CommandContext,
  FollowBudget,
  ScriptInputs,
} from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";

/** One simple command of a script and the operator that ends it. */
export type ScriptSegment = Readonly<{
  words: readonly ShellWord[];
  redirects: readonly ParsedRedirect[];
  trailingOperator: string | undefined;
}>;

/** What `$@` and the input are when nothing is known about them. */
export const NO_SCRIPT_INPUTS: ScriptInputs = {
  argumentLists: [],
  hasShift: false,
  stdinTexts: [],
};

/** Matches `$@`, `$*`, and `${@:2}`. Group 1 is the first argument to use. */
const _ALL_ARGUMENTS_PATTERN = /^\$(?:[@*]|\{[@*](?::(\d+).*)?\})$/s;

/** Matches `$1`, `${1}`, and `${1:-x}`. Group 1 or 2 is the number. */
const _ONE_ARGUMENT_PATTERN = /^\$(?:(\d)|\{(\d+)(?:\D.*)?\})$/s;

/** How many arguments a `shift` may drop. Real scripts drop one or two. */
const _MAX_SHIFT_OFFSET = 5;

/** Words after which a redirect belongs to a group, or to the whole script. */
const _GROUP_END_WORDS = new Set(["fi", "done", "esac", "exec"]);

/** What following any text costs, however short it is. */
const _MIN_FOLLOW_COST = 10;

/** Takes the cost of some text off the budget, and checks that it was enough. */
function _spendBudget(
  options: Readonly<{ budget: FollowBudget; textLength: number }>,
): boolean {
  const { budget, textLength } = options;
  budget.remainingCharacters -= textLength + _MIN_FOLLOW_COST;
  return budget.remainingCharacters >= 0;
}

/** Lists the names of the functions that a script defines. */
function _listFunctionNames(
  segments: readonly ScriptSegment[],
): ReadonlySet<string> {
  const names = segments.map(({ words, trailingOperator }) => {
    if (words[0]?.value === "function") {
      return words[1]?.value;
    }
    const isDefinition = words.length === 1 && trailingOperator === "(";
    return isDefinition ? words[0]?.value : undefined;
  });
  return new Set(
    names.filter((name) => {
      return name !== undefined;
    }),
  );
}

/** Lists the words that a function call or `set` makes the arguments. */
function _listArgumentLists(
  options: Readonly<{
    segments: readonly ScriptSegment[];
    functionNames: ReadonlySet<string>;
  }>,
): Array<readonly ShellWord[]> {
  const { segments, functionNames } = options;
  return segments.flatMap(({ words }) => {
    const callIndex = words.findIndex((word) => {
      return functionNames.has(word.value);
    });
    if (callIndex !== -1) {
      return [words.slice(callIndex)];
    }
    if (words[0]?.value !== "set") {
      return [];
    }
    // The word in front of the first argument takes the place of `$0`.
    const lastOptionIndex = words.findIndex((word, index) => {
      const nextWord = words[index + 1]?.value ?? "";
      return /^--?$/.test(word.value) || !/^[-+]/.test(nextWord);
    });
    return [words.slice(lastOptionIndex)];
  });
}

/** Checks whether a redirect replaces the input of its command. */
function _isStdinRedirect(redirect: Readonly<ParsedRedirect>): boolean {
  const { operator, fd = "0" } = redirect;
  return operator.startsWith("<") && fd === "0";
}

/** Lists the heredoc and here-string text that redirects put on stdin. */
function _listStdinTexts(redirects: readonly ParsedRedirect[]): string[] {
  return redirects.filter(_isStdinRedirect).flatMap(({ operator, target }) => {
    const text = operator === "<<<" ? target?.value : target?.heredocBody;
    return text === undefined ? [] : [text];
  });
}

/**
 * Finds what the commands of a script may get: the arguments from its function
 * calls and from `set`, and the text that a group, a function, or a pipe passes
 * on. It adds them to what the script itself gets.
 *
 * Called by `parseShellActions` under the `build` policy.
 */
export function createScriptInputs(
  options: Readonly<{
    segments: readonly ScriptSegment[];
    inputs: ScriptInputs;
  }>,
): ScriptInputs {
  const { segments, inputs } = options;
  const functionNames = _listFunctionNames(segments);
  const sharedSegments = segments.filter(({ words, trailingOperator }) => {
    const name = words[0]?.value;
    return (
      name === undefined ||
      _GROUP_END_WORDS.has(name) ||
      functionNames.has(name) ||
      trailingOperator?.startsWith("|") === true
    );
  });
  return {
    argumentLists: [
      ...inputs.argumentLists,
      ..._listArgumentLists({ segments, functionNames }),
    ],
    hasShift:
      inputs.hasShift ||
      segments.some(({ words }) => {
        return words.some((word) => {
          return word.value === "shift";
        });
      }),
    stdinTexts: [
      ...inputs.stdinTexts,
      ...sharedSegments.flatMap(({ redirects }) => {
        return _listStdinTexts(redirects);
      }),
    ],
  };
}

/**
 * Replaces the text on stdin if a command has its own redirect for it.
 *
 * Called by `shellCommandRuleHelpers` under the `build` policy.
 */
export function redirectScriptInputs(
  options: Readonly<{
    redirects: readonly ParsedRedirect[];
    inputs: ScriptInputs;
  }>,
): ScriptInputs {
  const { redirects, inputs } = options;
  return redirects.some(_isStdinRedirect)
    ? { ...inputs, stdinTexts: _listStdinTexts(redirects) }
    : inputs;
}

/** A list that starts with `$0`, after a `shift` that dropped some arguments. */
type ShiftedArguments = Readonly<{
  argumentList: readonly ShellWord[];
  offset: number;
}>;

/** Replaces a word such as `$@` or `$1` by the arguments that it stands for. */
function _expandArgumentWord(
  options: ShiftedArguments & Readonly<{ word: ShellWord }>,
): readonly ShellWord[] {
  const { word, argumentList, offset } = options;
  if (!word.hasExpansion) {
    return [word];
  }
  const allMatch = _ALL_ARGUMENTS_PATTERN.exec(word.value);
  if (allMatch !== null) {
    const start = Number(allMatch[1] ?? 1);
    return [
      ...argumentList.slice(start, 1),
      ...argumentList.slice(Math.max(start, 1) + offset),
    ];
  }
  const oneMatch = _ONE_ARGUMENT_PATTERN.exec(word.value);
  if (oneMatch === null) {
    return [word];
  }
  const position = Number(oneMatch[1] ?? oneMatch[2]);
  const argument = argumentList[position === 0 ? 0 : position + offset];
  return argument === undefined ? [] : [argument];
}

/** Lists the words of a command with the arguments put in, within the budget. */
function _expandCommand(
  options: ShiftedArguments &
    Readonly<{ words: readonly ShellWord[]; budget: FollowBudget }>,
): ShellWord[] | undefined {
  const { words, argumentList, offset, budget } = options;
  const parts: Array<readonly ShellWord[]> = [];
  for (const word of words) {
    const part = _expandArgumentWord({ word, argumentList, offset });
    const textLength = part.reduce((length, { value }) => {
      return length + value.length + 1;
    }, 0);
    // One command can hold `$@` many times, so check before it gets too long.
    if (!_spendBudget({ budget, textLength })) {
      return undefined;
    }
    parts.push(part);
  }
  return parts.flat();
}

/**
 * Yields what a command runs with each known list of arguments, until the
 * budget is spent. It yields nothing when the command uses no arguments.
 *
 * Called by `shellCommandRuleHelpers` under the `build` policy.
 */
export function* iterateArgumentExpansions(
  options: Readonly<{ words: readonly ShellWord[]; ctx: CommandContext }>,
): Generator<ShellWord[]> {
  const { words, ctx } = options;
  const { inputs, followBudget: budget } = ctx;
  const hasArgumentWord = words.some((word) => {
    return (
      word.hasExpansion &&
      (_ALL_ARGUMENTS_PATTERN.test(word.value) ||
        _ONE_ARGUMENT_PATTERN.test(word.value))
    );
  });
  if (!hasArgumentWord || inputs === undefined || budget === undefined) {
    return;
  }
  const maxOffset = inputs.hasShift ? _MAX_SHIFT_OFFSET : 0;
  for (const argumentList of inputs.argumentLists) {
    // Dropping more than there is would only repeat the same command.
    const lastOffset = Math.min(
      maxOffset,
      Math.max(argumentList.length - 1, 0),
    );
    for (let offset = 0; offset <= lastOffset; offset += 1) {
      const command = _expandCommand({ words, argumentList, offset, budget });
      if (command === undefined) {
        return;
      }
      yield command;
    }
  }
}

/**
 * Yields the text that a shell may read from stdin, until the budget is spent.
 *
 * Called by `shellCommandRuleHelpers` under the `build` policy.
 */
export function* iterateStdinTexts(
  ctx: Readonly<CommandContext>,
): Generator<string> {
  const { inputs, followBudget: budget } = ctx;
  if (inputs === undefined || budget === undefined) {
    return;
  }
  for (const text of inputs.stdinTexts) {
    if (!_spendBudget({ budget, textLength: text.length })) {
      return;
    }
    yield text;
  }
}
