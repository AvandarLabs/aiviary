import type { ShellWord } from "../safety.types.ts";

/** Shell operator token emitted by the lexer. */
export type ShellOperatorToken = {
  kind: "operator";
  value: string;
  fd?: string;
};

/** Shell word token emitted by the lexer. */
export type ShellWordToken = {
  kind: "word";
  word: ShellWord;
};

/** Union of tokens produced by `tokenizeShell`. */
export type ShellToken = ShellOperatorToken | ShellWordToken;

/** Result of lexical analysis of a POSIX/bash command string. */
export type TokenizeResult =
  | { ok: true; tokens: ShellToken[]; embeddedFromHeredocs: string[] }
  | { ok: false; reason: string };

/** Pending heredoc delimiter queued until the end of the current line. */
export type PendingHeredoc = {
  delimiter: string;
  stripTabs: boolean;
  isQuoted: boolean;
  /** Word that receives the body once it has been read. */
  delimiterWord?: ShellWord;
};

/** Mutable accumulator used while scanning characters of one shell word. */
export type WordAccum = {
  raw: string;
  value: string;
  unquoted: string;
  hasExpansion: boolean;
  hasGlob: boolean;
  hasLeadingUnquotedTilde: boolean;
  hasUnresolvedTilde: boolean;
  hasQuote: boolean;
  hasQuotedBeforeEquals: boolean;
  seenEquals: boolean;
  embeddedCommands: string[];
};

/** Result of advancing one nested scan step inside a shell token. */
export type NestedScanStep =
  | { ok: true; nextIndex: number }
  | { ok: false; reason: string };

/** Callback scanning balanced `$(...)`, `<(...)`, or `>(...)` expressions. */
export type ScanParenSubstitutionFunction = (
  input: string,
  openParenIndex: number,
  depth?: number,
) => { ok: true; inner: string; nextIndex: number } | { ok: false };

/** Callback scanning a `$...` form and recording embedded commands. */
export type ScanNestedDollarFunction = (
  options: Readonly<{
    input: string;
    index: number;
    embeddedOut: string[];
    inDoubleQuotes: boolean;
    depth: number;
  }>,
) => NestedScanStep;

/** Maximum recursion depth permitted for nested shell expansions. */
export const MAX_EXPANSION_DEPTH = 32;

/** Characters terminating an unquoted shell word. */
export const WORD_BREAK_CHARS = new Set([
  " ",
  "\t",
  "\r",
  "\n",
  ";",
  "&",
  "|",
  "<",
  ">",
  "(",
  ")",
]);

const _THREE_CHAR_OPERATORS = new Set(["&>>", "<<-", "<<<", ";;&"]);
const _TWO_CHAR_OPERATORS = new Set([
  "&&",
  "||",
  "|&",
  "&>",
  ">>",
  ">|",
  ">&",
  "<>",
  "<<",
  "<&",
  ";;",
  ";&",
]);

/** Creates a fresh mutable accumulator for scanning one shell word. */
export function createWordAccum(): WordAccum {
  return {
    raw: "",
    value: "",
    unquoted: "",
    hasExpansion: false,
    hasGlob: false,
    hasLeadingUnquotedTilde: false,
    hasUnresolvedTilde: false,
    hasQuote: false,
    hasQuotedBeforeEquals: false,
    seenEquals: false,
    embeddedCommands: [],
  };
}

/** Finalizes a `WordAccum` into a `ShellWord` with tilde/assignment flags. */
export function finalizeWord(accum: Readonly<WordAccum>): ShellWord {
  const isAssignment =
    !accum.hasQuotedBeforeEquals &&
    /^[A-Za-z_][A-Za-z0-9_]*=/.test(accum.value);
  return {
    raw: accum.raw,
    value: accum.value,
    hasExpansion: accum.hasExpansion || accum.hasUnresolvedTilde,
    hasGlob: accum.hasGlob,
    hasLeadingUnquotedTilde: accum.hasLeadingUnquotedTilde,
    hasUnresolvedTilde: accum.hasUnresolvedTilde,
    hasQuote: accum.hasQuote,
    isAssignment,
    embeddedCommands: accum.embeddedCommands,
  };
}

/** Checks whether `input` at `index` starts a `${...}` or `$VAR` expansion. */
export function isVarExpansionStart(
  options: Readonly<{ input: string; index: number }>,
): boolean {
  const nextChar = options.input[options.index + 1];
  return (
    nextChar !== undefined &&
    (/[A-Za-z0-9_@*#?$!-]/.test(nextChar) || nextChar === "{")
  );
}

/** Matches a shell operator or fd-prefixed redirection starting at `index`. */
export function matchOperator(
  options: Readonly<{ input: string; index: number }>,
): { token: ShellOperatorToken; nextIndex: number } | undefined {
  const { input, index } = options;
  const fdMatch = /^(\d+)(>>|>&|>\||<>|<<-|<<<|<<|<&|>|<)/.exec(
    input.slice(index),
  );
  if (fdMatch !== null) {
    return {
      token: { kind: "operator", value: fdMatch[2] ?? "", fd: fdMatch[1] },
      nextIndex: index + fdMatch[0].length,
    };
  }
  const three = input.slice(index, index + 3);
  if (_THREE_CHAR_OPERATORS.has(three)) {
    return { token: { kind: "operator", value: three }, nextIndex: index + 3 };
  }
  const two = input.slice(index, index + 2);
  if (_TWO_CHAR_OPERATORS.has(two)) {
    return { token: { kind: "operator", value: two }, nextIndex: index + 2 };
  }
  const one = input[index] ?? "";
  return ";&|<>()\n".includes(one)
    ? { token: { kind: "operator", value: one }, nextIndex: index + 1 }
    : undefined;
}

/** Advances past a backtick command substitution `` `...` ``. */
export function scanBacktickSubstitution(
  options: Readonly<{ input: string; startIndex: number }>,
): { ok: true; inner: string; nextIndex: number } | { ok: false } {
  const { input, startIndex } = options;
  let index = startIndex + 1;
  let inner = "";
  while (index < input.length) {
    const character = input[index];
    if (character === "\\") {
      const escaped = input[index + 1];
      if (escaped === undefined) {
        return { ok: false };
      }
      inner = `${inner}${escaped}`;
      index += 2;
      continue;
    }
    if (character === "`") {
      return { ok: true, inner, nextIndex: index + 1 };
    }
    inner = `${inner}${character}`;
    index += 1;
  }
  return { ok: false };
}
