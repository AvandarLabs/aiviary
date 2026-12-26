import type { ShellWord } from "../safety.types.ts";
import { STARTER_PATHS } from "./buildCommandPolicy.constants.ts";
import {
  isOption,
  listOperandsFrom,
  listStartsAfterPath,
  type ToolArguments,
} from "./operandPathHelpers.ts";

const _PYTHON_NAME_PATTERN = /^python[\d.]*$/;

/** Matches the Python options that take the next word as their value. */
const _PYTHON_VALUE_OPTION_PATTERN =
  /^(?:-[^-cm]*[WX]|--check-hash-based-pycs)$/;

/**
 * Matches `-m` and `-c`, also after other letters as in `-Im`. The groups hold
 * the letter and an attached value. Python reads no option after them.
 */
const _PYTHON_PROGRAM_OPTION_PATTERN = /^-[^-WXcm]*([cm])(.*)$/;

/** Lists the module that `python -m` runs, followed by its arguments. */
function _listPythonModuleWords(args: readonly ShellWord[]): ShellWord[] {
  const endIndex = args.findIndex((word, index) => {
    const isValue = _PYTHON_VALUE_OPTION_PATTERN.test(
      args[index - 1]?.value ?? "",
    );
    return (
      !isValue &&
      (!isOption(word) || _PYTHON_PROGRAM_OPTION_PATTERN.test(word.value))
    );
  });
  const endWord = args[endIndex];
  const [, letter, attachedName = ""] =
    _PYTHON_PROGRAM_OPTION_PATTERN.exec(endWord?.value ?? "") ?? [];
  if (endWord === undefined || letter !== "m") {
    return [];
  }
  const laterWords = args.slice(endIndex + 1);
  return attachedName === ""
    ? laterWords
    : [{ ...endWord, value: attachedName }, ...laterWords];
}

/**
 * Yields the commands that a package runner, `python -m`, or `time` may start.
 * There are several when the word after an unknown option may be its value or
 * the command. They come one at a time, so that a long command is not copied
 * for all of them at once.
 *
 * Called by `shellCommandRuleHelpers` under the `build` policy.
 */
export function* iterateStartedCommands(
  options: Readonly<ToolArguments>,
): Generator<ShellWord[]> {
  const { name, args } = options;
  if (_PYTHON_NAME_PATTERN.test(name)) {
    yield _listPythonModuleWords(args);
  }
  const starts = new Set(
    (STARTER_PATHS.get(name) ?? []).flatMap((path) => {
      return [...listStartsAfterPath({ name, args, path })];
    }),
  );
  for (const { index } of listOperandsFrom({ name, args, starts })) {
    // The parser would take pnpm's own `exec` for the one of the shell.
    if (name !== "pnpm" || args[index]?.value !== "exec") {
      yield args.slice(index);
    }
  }
}
