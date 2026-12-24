import type { ShellAction, ShellWord } from "../safety.types.ts";
import { unwrapCommandPrefixes } from "../shellWrapperRuleHelpers/shellWrapperRuleHelpers.ts";
import {
  containsRiskyWord,
  isDynamicWord,
  isRiskyCommandName,
  isWrapperCommandName,
  makeUnresolvedActionFromReason,
  recordUnrecognizedWrapperOption,
  type CommandContext,
} from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";
import { extractWriteTargets } from "./fsCommandRuleHelpers.ts";

const _XARGS_SHORT_BOOL = new Set(["0", "p", "r", "t", "x", "o"]);
const _XARGS_SHORT_OPTIONAL = new Set(["i", "e", "l"]);
const _XARGS_SHORT_VALUE = new Set([
  "I",
  "L",
  "n",
  "P",
  "s",
  "E",
  "d",
  "a",
  "R",
  "S",
  "J",
]);
const _XARGS_LONG_BOOL = new Set([
  "--null",
  "--interactive",
  "--no-run-if-empty",
  "--verbose",
  "--exit",
  "--open-tty",
  "--show-limits",
  "--help",
  "--version",
]);
const _XARGS_LONG_VALUE = new Set([
  "--arg-file",
  "--delimiter",
  "--max-args",
  "--max-chars",
  "--max-procs",
  "--process-slot-var",
]);
const _XARGS_LONG_OPTIONAL = new Set(["--replace", "--eof", "--max-lines"]);

/** Checks whether a subcommand passed to `xargs` or `find -exec` is risky. */
export function isRiskySubcommand(
  options: Readonly<{
    subcommandWords: readonly ShellWord[];
    ctx: CommandContext;
    checkFindPlaceholder: boolean;
  }>,
): boolean {
  const { subcommandWords, ctx, checkFindPlaceholder } = options;
  const first = subcommandWords[0];
  if (first === undefined) {
    return false;
  }
  if (
    isDynamicWord(first) ||
    (checkFindPlaceholder && first.value.includes("{}"))
  ) {
    return true;
  }
  const startsWithWrapper = isWrapperCommandName(first);
  const unwrapped = unwrapCommandPrefixes({
    words: subcommandWords,
    initialCtx: ctx,
    onSudoEdit: (targets, nextCtx) => {
      return extractWriteTargets({
        label: "sudo -e",
        operands: targets,
        ctx: nextCtx,
      });
    },
  });
  if (unwrapped.extra.length > 0) {
    return true;
  }
  const head = unwrapped.words[0];
  if (head === undefined) {
    return startsWithWrapper;
  }
  return (
    isDynamicWord(head) ||
    (checkFindPlaceholder && head.value.includes("{}")) ||
    isRiskyCommandName(head)
  );
}

/** Parses one long `--...` `xargs` option token. */
function _stepXargsLongOption(
  options: Readonly<{
    flagToken: string;
    nextWord: ShellWord | undefined;
    index: number;
  }>,
): { handled: boolean; nextIndex: number } {
  const { flagToken, nextWord, index } = options;
  const equalsIndex = flagToken.indexOf("=");
  const flagName =
    equalsIndex === -1 ? flagToken : flagToken.slice(0, equalsIndex);
  if (_XARGS_LONG_BOOL.has(flagName)) {
    return { handled: true, nextIndex: index + 1 };
  }
  if (_XARGS_LONG_VALUE.has(flagName)) {
    return { handled: true, nextIndex: index + (equalsIndex === -1 ? 2 : 1) };
  }
  if (_XARGS_LONG_OPTIONAL.has(flagName)) {
    if (equalsIndex !== -1) {
      return { handled: true, nextIndex: index + 1 };
    }
    const nextIsOptionalValue =
      nextWord !== undefined &&
      !nextWord.value.startsWith("-") &&
      !isDynamicWord(nextWord) &&
      !isRiskyCommandName(nextWord) &&
      !isWrapperCommandName(nextWord);
    return { handled: true, nextIndex: index + (nextIsOptionalValue ? 2 : 1) };
  }
  return { handled: false, nextIndex: index };
}

/** Parses one short or long `xargs` option token. */
function _stepXargsOption(
  options: Readonly<{
    word: ShellWord;
    nextWord: ShellWord | undefined;
    index: number;
  }>,
): { handled: boolean; nextIndex: number } {
  const { word, nextWord, index } = options;
  if (word.value.startsWith("--")) {
    return _stepXargsLongOption({ flagToken: word.value, nextWord, index });
  }
  const chars = word.value.slice(1);
  let charIndex = 0;
  while (charIndex < chars.length) {
    const character = chars[charIndex] ?? "";
    if (_XARGS_SHORT_BOOL.has(character)) {
      charIndex += 1;
      continue;
    }
    if (_XARGS_SHORT_OPTIONAL.has(character)) {
      return { handled: true, nextIndex: index + 1 };
    }
    if (_XARGS_SHORT_VALUE.has(character)) {
      const hasAttached = charIndex + 1 < chars.length;
      return { handled: true, nextIndex: index + (hasAttached ? 1 : 2) };
    }
    return { handled: false, nextIndex: index };
  }
  return { handled: true, nextIndex: index + 1 };
}

/** Recursively scans `xargs` leading options before its subcommand. */
function _scanXargsOptionsAt(
  options: Readonly<{ args: readonly ShellWord[]; index: number }>,
): { ok: true; subcommandIndex: number } | { ok: false; action?: ShellAction } {
  const { args, index } = options;
  const word = args[index];
  const optionValue = word?.value ?? "";
  if (word === undefined || optionValue === "--") {
    return {
      ok: true,
      subcommandIndex: index + (optionValue === "--" ? 1 : 0),
    };
  }
  if (!optionValue.startsWith("-") || optionValue === "-") {
    return { ok: true, subcommandIndex: index };
  }
  if (isDynamicWord(word)) {
    return {
      ok: false,
      action: makeUnresolvedActionFromReason({
        label: "xargs",
        reason: "Blocked xargs with unresolved option.",
      }),
    };
  }
  const step = _stepXargsOption({ word, nextWord: args[index + 1], index });
  if (!step.handled) {
    const restAfter = args.slice(index + 1);
    return containsRiskyWord(restAfter) || restAfter.some(isDynamicWord)
      ? {
          ok: false,
          action: makeUnresolvedActionFromReason({
            label: "xargs",
            reason:
              "Blocked xargs with unrecognized option before risky command.",
          }),
        }
      : { ok: false };
  }
  return _scanXargsOptionsAt({ args, index: step.nextIndex });
}

/**
 * Finds the command that `xargs` runs, and refuses a guarded one after an
 * option that this parser does not know.
 *
 * Called by `shellCommandRuleHelpers` under the `build` policy.
 */
export function findXargsCommand(
  options: Readonly<{ args: readonly ShellWord[]; ctx: CommandContext }>,
): { words: ShellWord[]; extra: ShellAction[] } {
  const { args, ctx } = options;
  const extra: ShellAction[] = [];
  // GNU xargs takes an optional value only after `=`, but the scan would also
  // take the next word, which is another option or already the command.
  const scanArgs = args.map((word) => {
    return _XARGS_LONG_OPTIONAL.has(word.value)
      ? { ...word, value: `${word.value}=` }
      : word;
  });
  const scanned = _scanXargsOptionsAt({ args: scanArgs, index: 0 });
  if (!scanned.ok) {
    recordUnrecognizedWrapperOption({
      wrapper: "xargs",
      remaining: args,
      ctx,
      extra,
    });
    return { words: [], extra };
  }
  return { words: args.slice(scanned.subcommandIndex), extra };
}

/**
 * Handles `xargs` invoking a recognized risky command with piped targets.
 *
 * Called by `shellCommandRuleHelpers`.
 */
export function extractXargsActions(
  options: Readonly<{ args: readonly ShellWord[]; ctx: CommandContext }>,
): ShellAction[] {
  const scanned = _scanXargsOptionsAt({ args: options.args, index: 0 });
  if (!scanned.ok) {
    return scanned.action !== undefined ? [scanned.action] : [];
  }
  if (
    isRiskySubcommand({
      subcommandWords: options.args.slice(scanned.subcommandIndex),
      ctx: options.ctx,
      checkFindPlaceholder: false,
    })
  ) {
    return [
      makeUnresolvedActionFromReason({
        label: "xargs",
        reason: "Blocked xargs invoking a risky command with piped targets.",
      }),
    ];
  }
  return [];
}
