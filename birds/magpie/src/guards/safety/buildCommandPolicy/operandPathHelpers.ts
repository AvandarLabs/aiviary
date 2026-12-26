import type { ShellWord } from "../safety.types.ts";
import { isDynamicWord } from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";
import {
  SHARED_BOOLEAN_OPTIONS,
  SHARED_VALUE_OPTIONS,
  TOOL_BOOLEAN_OPTIONS,
} from "./buildCommandPolicy.constants.ts";

/** A tool and the words after its name. */
export type ToolArguments = Readonly<{
  name: string;
  args: readonly ShellWord[];
}>;

/** Checks whether a word is an option or cargo's `+toolchain`. */
export function isOption(word: Readonly<ShellWord>): boolean {
  return /^[-+]./.test(word.value);
}

/** Checks whether `word` may be the value of the option before it. */
function _mayBeValue(
  options: Readonly<{
    name: string;
    word: ShellWord;
    previousWord?: ShellWord;
  }>,
): boolean {
  const { name, word, previousWord: previousWord } = options;
  if (previousWord === undefined || !/^-./.test(previousWord.value)) {
    return false;
  }
  // npm and pnpm let `true` or `false` follow an option without a value.
  return (
    /^(?:true|false)$/.test(word.value) ||
    !(
      previousWord.value.includes("=") ||
      SHARED_BOOLEAN_OPTIONS.has(previousWord.value) ||
      TOOL_BOOLEAN_OPTIONS.get(name)?.has(previousWord.value)
    )
  );
}

/**
 * Lists where the first operand after any of the `starts` may be. The word after
 * an unknown option may be its value or the operand, so for each start the search
 * ends at the first word that can only be the operand.
 *
 * Called by `listStartsAfterPath` and `startedCommandHelpers`.
 */
export function listOperandsFrom(
  options: ToolArguments & Readonly<{ starts: ReadonlySet<number> }>,
): Array<{ index: number; isCertain: boolean }> {
  const { name, args, starts } = options;
  const operands: Array<{ index: number; isCertain: boolean }> = [];
  let isSearching = false;
  for (const [index, word] of args.entries()) {
    const previousWord = args[index - 1];
    const isStart = starts.has(index);
    // In `docker --context --context push`, the second one is only a value.
    const isValue =
      previousWord !== undefined &&
      SHARED_VALUE_OPTIONS.has(previousWord.value) &&
      !_mayBeValue({ name, word: previousWord, previousWord: args[index - 2] });
    const canBeOperand: boolean = isSearching && !isOption(word) && !isValue;
    const endsSearch: boolean =
      canBeOperand && !_mayBeValue({ name, word, previousWord: previousWord });
    const isCertain = endsSearch || (isStart && !isOption(word));
    if (canBeOperand || isCertain) {
      operands.push({ index, isCertain });
    }
    isSearching = (isSearching && !endsSearch) || (isStart && isOption(word));
  }
  return operands;
}

/**
 * Lists where the arguments after an operand path may start, in order. A dynamic
 * word matches where it can only be the operand.
 *
 * Called by `buildRefusalRuleHelpers` and `startedCommandHelpers`.
 */
export function listStartsAfterPath(
  options: ToolArguments & Readonly<{ path: readonly string[] }>,
): ReadonlySet<number> {
  const { name, args, path } = options;
  return path.reduce<ReadonlySet<number>>(
    (starts, operand) => {
      const operandNames = operand.split("|");
      const laterStarts = listOperandsFrom({ name, args, starts }).flatMap(
        ({ index, isCertain }) => {
          const word = args[index];
          const isMatch =
            word !== undefined &&
            (operand === "*" ||
              operandNames.includes(word.value) ||
              (isCertain && isDynamicWord(word)));
          return isMatch ? [index + 1] : [];
        },
      );
      return new Set(laterStarts);
    },
    new Set([0]),
  );
}
