import { scanNestedDollar } from "./expansionScanHelpers.ts";
import { consumeHeredocs } from "./heredocHelpers.ts";
import { scanParenSubstitution } from "./parenSubstitutionHelpers.ts";
import {
  matchOperator,
  type NestedScanStep,
  type PendingHeredoc,
  type ShellOperatorToken,
  type ShellToken,
  type TokenizeResult,
} from "./tokenizeShell.types.ts";
import { scanWord } from "./wordScanHelpers.ts";

type LexerState = {
  tokens: ShellToken[];
  embeddedFromHeredocs: string[];
  pendingHeredocs: PendingHeredoc[];
  expectHeredocDelim: { stripTabs: boolean } | undefined;
};

/** Records a matched operator token and handles heredoc trigger/consumption. */
function _applyOperatorToken(
  options: Readonly<{
    command: string;
    operatorMatch: { token: ShellOperatorToken; nextIndex: number };
    state: LexerState;
  }>,
): NestedScanStep {
  const { command, operatorMatch, state } = options;
  state.tokens.push(operatorMatch.token);
  if (
    operatorMatch.token.value === "<<" ||
    operatorMatch.token.value === "<<-"
  ) {
    state.expectHeredocDelim = {
      stripTabs: operatorMatch.token.value === "<<-",
    };
    return { ok: true, nextIndex: operatorMatch.nextIndex };
  }
  if (operatorMatch.token.value === "\n" && state.pendingHeredocs.length > 0) {
    return consumeHeredocs({
      input: command,
      startIndex: operatorMatch.nextIndex,
      heredocs: state.pendingHeredocs.splice(0),
      embeddedOut: state.embeddedFromHeredocs,
      scanNestedDollar: (dollarOptions) => {
        return scanNestedDollar({ ...dollarOptions, scanParenSubstitution });
      },
    });
  }
  return { ok: true, nextIndex: operatorMatch.nextIndex };
}

/** Scans and records a word token, capturing pending heredoc delimiters. */
function _applyWordToken(
  options: Readonly<{ command: string; index: number; state: LexerState }>,
): NestedScanStep {
  const { command, index, state } = options;
  const wordResult = scanWord({
    input: command,
    startIndex: index,
    scanParenSubstitution,
  });
  if (!wordResult.ok) {
    return wordResult;
  }
  state.tokens.push(wordResult.token);
  if (state.expectHeredocDelim !== undefined) {
    state.pendingHeredocs.push({
      delimiter: wordResult.token.word.value,
      stripTabs: state.expectHeredocDelim.stripTabs,
      isQuoted: wordResult.token.word.hasQuote,
      delimiterWord: wordResult.token.word,
    });
    state.expectHeredocDelim = undefined;
  }
  return { ok: true, nextIndex: wordResult.nextIndex };
}

/** Advances the shell tokenizer by one token or whitespace/comment step. */
function _stepTokenize(
  options: Readonly<{ command: string; index: number; state: LexerState }>,
): NestedScanStep {
  const { command, index, state } = options;
  const character = command[index] ?? "";
  if (character === " " || character === "\t" || character === "\r") {
    return { ok: true, nextIndex: index + 1 };
  }
  if (character === "#") {
    const newlineIndex = command.indexOf("\n", index);
    return {
      ok: true,
      nextIndex: newlineIndex === -1 ? command.length : newlineIndex,
    };
  }
  if ((character === "<" || character === ">") && command[index + 1] === "(") {
    const parsed = scanParenSubstitution(command, index + 1);
    if (!parsed.ok) {
      return { ok: false, reason: "Unclosed process substitution." };
    }
    const rawPart = command.slice(index, parsed.nextIndex);
    state.tokens.push({
      kind: "word",
      word: {
        raw: rawPart,
        value: rawPart,
        hasExpansion: true,
        hasGlob: false,
        hasLeadingUnquotedTilde: false,
        hasUnresolvedTilde: false,
        hasQuote: false,
        isAssignment: false,
        embeddedCommands: [parsed.inner],
      },
    });
    return { ok: true, nextIndex: parsed.nextIndex };
  }
  const operatorMatch = matchOperator({ input: command, index });
  return operatorMatch !== undefined
    ? _applyOperatorToken({ command, operatorMatch, state })
    : _applyWordToken({ command, index, state });
}

/**
 * Tokenizes a POSIX/bash shell command string into words and operators while
 * tracking quoting, expansions, embedded command substitutions, and heredocs.
 *
 * Called by `parseShellActions` and `envWrapperHelpers`.
 */
export function tokenizeShell(command: string): TokenizeResult {
  if (command.includes("\0")) {
    return { ok: false, reason: "Shell command contains a NUL byte." };
  }
  const state: LexerState = {
    tokens: [],
    embeddedFromHeredocs: [],
    pendingHeredocs: [],
    expectHeredocDelim: undefined,
  };
  let index = 0;
  while (index < command.length) {
    const step = _stepTokenize({ command, index, state });
    if (!step.ok) {
      return step;
    }
    index = step.nextIndex;
  }
  if (state.pendingHeredocs.length > 0) {
    return { ok: false, reason: "Unterminated heredoc in shell command." };
  }
  return {
    ok: true,
    tokens: state.tokens,
    embeddedFromHeredocs: state.embeddedFromHeredocs,
  };
}
