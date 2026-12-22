import type { ShellWord } from "../../safety/safety.types.ts";
import { tokenizeShell } from "../../safety/tokenizeShell/tokenizeShell.ts";
import type { ShellToken } from "../../safety/tokenizeShell/tokenizeShell.types.ts";

const _ZERO_EXIT_PATTERN = /^[+-]?0+$/;
const _FALLBACK_PLACEHOLDER_PATTERN =
  /^(?:(?::|true|echo|printf)(?:\s|$)|exit(?:\s+[+-]?0+)?$)/;

const _REDIRECT_OPERATORS = new Set([
  ">",
  ">>",
  ">|",
  ">&",
  "&>",
  "&>>",
  "<",
  "<&",
  "<>",
  "<<<",
  "<<",
  "<<-",
]);

const _ALWAYS_PLACEHOLDER_COMMANDS = new Set([
  ":",
  "true",
  "/bin/true",
  "/usr/bin/true",
  "echo",
  "/bin/echo",
  "/usr/bin/echo",
  "printf",
  "/bin/printf",
  "/usr/bin/printf",
]);

/** Removes trailing semicolon operators from a tokenized shell sequence. */
function _stripTrailingSemicolons(tokens: readonly ShellToken[]): ShellToken[] {
  const lastNonSemicolonIndex = tokens.findLastIndex((token) => {
    return !(token.kind === "operator" && token.value === ";");
  });
  return lastNonSemicolonIndex === -1
    ? []
    : tokens.slice(0, lastNonSemicolonIndex + 1);
}

/** Checks whether `tokens` is wrapped in one outer balanced `(...)` group. */
function _isOuterParenGroup(tokens: readonly ShellToken[]): boolean {
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  if (
    tokens.length < 2 ||
    first?.kind !== "operator" ||
    first.value !== "(" ||
    last?.kind !== "operator" ||
    last.value !== ")"
  ) {
    return false;
  }
  let depth = 0;
  return tokens.every((token, index) => {
    if (token.kind === "operator" && token.value === "(") {
      depth += 1;
    } else if (token.kind === "operator" && token.value === ")") {
      depth -= 1;
    }
    return index === tokens.length - 1 ? depth === 0 : depth > 0;
  });
}

/** Checks whether `tokens` is wrapped in one outer balanced `{ ... }` group. */
function _isOuterBraceGroup(tokens: readonly ShellToken[]): boolean {
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  if (
    tokens.length < 2 ||
    first?.kind !== "word" ||
    first.word.hasQuote ||
    first.word.value !== "{" ||
    last?.kind !== "word" ||
    last.word.hasQuote ||
    last.word.value !== "}"
  ) {
    return false;
  }
  let depth = 0;
  return tokens.every((token, index) => {
    if (token.kind === "word" && !token.word.hasQuote) {
      if (token.word.value === "{") {
        depth += 1;
      } else if (token.word.value === "}") {
        depth -= 1;
      }
    }
    return index === tokens.length - 1 ? depth === 0 : depth > 0;
  });
}

/** Recursively unwraps outer `( ... )`, `{ ... }`, and trailing `;`. */
function _unwrapSimpleGrouping(tokens: readonly ShellToken[]): ShellToken[] {
  const trimmed = _stripTrailingSemicolons(tokens);
  if (_isOuterParenGroup(trimmed) || _isOuterBraceGroup(trimmed)) {
    return _unwrapSimpleGrouping(trimmed.slice(1, -1));
  }
  return trimmed;
}

/** Extracts words for a single simple command, or `undefined` if compound. */
function _extractStandaloneWords(
  tokens: readonly ShellToken[],
): ShellWord[] | undefined {
  const reduced = tokens.reduce<
    | { ok: true; words: ShellWord[]; skipRedirectTarget: boolean }
    | { ok: false }
  >(
    (state, token) => {
      if (!state.ok) {
        return state;
      }
      if (token.kind === "operator") {
        return _REDIRECT_OPERATORS.has(token.value)
          ? { ok: true, words: state.words, skipRedirectTarget: true }
          : { ok: false };
      }
      if (state.skipRedirectTarget) {
        return { ok: true, words: state.words, skipRedirectTarget: false };
      }
      state.words.push(token.word);
      return state;
    },
    { ok: true, words: [], skipRedirectTarget: false },
  );
  return reduced.ok ? reduced.words : undefined;
}

/** Splits all leading `NAME=VALUE` assignments from remaining command words. */
function _splitLeadingAssignments(words: readonly ShellWord[]): {
  assignments: ShellWord[];
  commandWords: ShellWord[];
} {
  const firstCommandIndex = words.findIndex((word) => {
    return word.isAssignment !== true;
  });
  const splitIndex =
    firstCommandIndex === -1 ? words.length : firstCommandIndex;
  return {
    assignments: words.slice(0, splitIndex),
    commandWords: words.slice(splitIndex),
  };
}

/** Strips bare `command` and `builtin` wrappers from a command word vector. */
function _stripBareCommandWrappers(words: readonly ShellWord[]): ShellWord[] {
  const word = words[0];
  if (
    word !== undefined &&
    !word.hasExpansion &&
    (word.value === "command" || word.value === "builtin")
  ) {
    const nextWord = words[1];
    if (nextWord?.value === "--") {
      return _stripBareCommandWrappers(words.slice(2));
    }
    if (nextWord !== undefined && !nextWord.value.startsWith("-")) {
      return _stripBareCommandWrappers(words.slice(1));
    }
  }
  return [...words];
}

/** Checks whether an `exit` invocation is a zero-exit placeholder. */
function _isZeroExitPlaceholder(commandWords: readonly ShellWord[]): boolean {
  const exitArgs =
    commandWords[1]?.value === "--"
      ? commandWords.slice(2)
      : commandWords.slice(1);
  if (exitArgs.length === 0) {
    return true;
  }
  const exitArg = exitArgs[0];
  return (
    exitArgs.length === 1 &&
    exitArg !== undefined &&
    !exitArg.hasExpansion &&
    _ZERO_EXIT_PATTERN.test(exitArg.value)
  );
}

/**
 * Tests whether a single-line declared command is an obvious no-op placeholder.
 *
 * Called by `parseChecks` to reject trivial no-op commands while preserving
 * compound assertions and genuine verification commands.
 */
export function isPlaceholderCommand(command: string): boolean {
  const trimmed = command.trim();
  const tokenized = tokenizeShell(trimmed);
  if (!tokenized.ok) {
    return (
      !trimmed.includes("&&") &&
      !trimmed.includes("||") &&
      !trimmed.includes("|") &&
      !trimmed.includes(";") &&
      _FALLBACK_PLACEHOLDER_PATTERN.test(trimmed)
    );
  }
  const unwrapped = _unwrapSimpleGrouping(tokenized.tokens);
  if (unwrapped.length === 0) {
    return true;
  }
  const standaloneWords = _extractStandaloneWords(unwrapped);
  if (standaloneWords === undefined) {
    return false;
  }
  const { assignments, commandWords } =
    _splitLeadingAssignments(standaloneWords);
  if (commandWords.length === 0) {
    return !assignments.some((word) => {
      return word.hasExpansion || word.embeddedCommands.length > 0;
    });
  }
  const unwrappedCommand = _stripBareCommandWrappers(commandWords);
  const firstWord = unwrappedCommand[0];
  if (firstWord === undefined) {
    return true;
  }
  if (firstWord.hasExpansion) {
    return false;
  }
  if (_ALWAYS_PLACEHOLDER_COMMANDS.has(firstWord.value)) {
    return true;
  }
  return firstWord.value === "exit" && _isZeroExitPlaceholder(unwrappedCommand);
}
