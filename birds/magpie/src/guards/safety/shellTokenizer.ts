import type { ShellWord } from "./safety.types.ts";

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

type PendingHeredoc = {
  delimiter: string;
  stripTabs: boolean;
  isQuoted: boolean;
};

type WordAccum = {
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

const _WORD_BREAK_CHARS = new Set([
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

/** Creates a fresh mutable accumulator for scanning one shell word. */
function _createWordAccum(): WordAccum {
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
function _finalizeWord(accum: Readonly<WordAccum>): ShellWord {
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
function _isVarExpansionStart(input: string, index: number): boolean {
  const nextChar = input[index + 1];
  return (
    nextChar !== undefined &&
    (/[A-Za-z0-9_@*#?$!-]/.test(nextChar) || nextChar === "{")
  );
}

const _MAX_EXPANSION_DEPTH = 32;
const _UTF8_DECODER = new TextDecoder("utf-8");

const _ANSI_C_SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  a: "\x07",
  b: "\b",
  e: "\x1b",
  E: "\x1b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
  "?": "?",
};

/** Skips a `$'...'` segment inside an outer parameter expansion. */
function _skipAnsiCQuotedEnd(input: string, startIndex: number): number {
  let index = startIndex + 2;
  while (index < input.length) {
    const character = input[index];
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "'") {
      return index + 1;
    }
    index += 1;
  }
  return -1;
}

/** Scans a nested double-quoted string inside `${...}` or `$((...))`. */
function _scanNestedDoubleQuote(
  input: string,
  startIndex: number,
  embeddedOut: string[],
  depth: number,
): NestedScanStep {
  let index = startIndex + 1;
  while (index < input.length) {
    const character = input[index];
    if (character === "\\") {
      if (index + 1 >= input.length) {
        return { ok: false, reason: "Unclosed escape inside double quotes." };
      }
      index += 2;
      continue;
    }
    if (character === '"') {
      return { ok: true, nextIndex: index + 1 };
    }
    const subStep = _stepNestedSubAtom(
      input,
      index,
      embeddedOut,
      true,
      false,
      depth,
    );
    if (subStep !== undefined) {
      if (!subStep.ok) {
        return subStep;
      }
      index = subStep.nextIndex;
      continue;
    }
    index += 1;
  }
  return { ok: false, reason: "Unclosed double quote in shell expansion." };
}

type NestedScanStep =
  | { ok: true; nextIndex: number }
  | { ok: false; reason: string };

/** Scans a `$` or backtick substitution atom inside nested expansions. */
function _stepNestedSubAtom(
  input: string,
  index: number,
  embeddedOut: string[],
  inDoubleQuotes: boolean,
  allowSingleQuotes: boolean,
  depth: number,
): NestedScanStep | undefined {
  const character = input[index];
  if (character === "$" && allowSingleQuotes && input[index + 1] === "'") {
    const endAnsi = _skipAnsiCQuotedEnd(input, index);
    return endAnsi === -1
      ? { ok: false, reason: "Unclosed ANSI-C quote in shell expansion." }
      : { ok: true, nextIndex: endAnsi };
  }
  if (character === "$") {
    return _scanNestedDollar(
      input,
      index,
      embeddedOut,
      inDoubleQuotes,
      depth + 1,
    );
  }
  if (character === "`") {
    const backtick = _scanBacktickSubstitution(input, index);
    if (!backtick.ok) {
      return { ok: false, reason: "Unclosed backtick in shell expansion." };
    }
    embeddedOut.push(backtick.inner);
    return { ok: true, nextIndex: backtick.nextIndex };
  }
  return undefined;
}

type StepNestedExpansionAtomOptions = {
  input: string;
  index: number;
  embeddedOut: string[];
  inDoubleQuotes: boolean;
  allowSingleQuotes: boolean;
  depth: number;
};

/** Scans a backslash, quote, `$`, or backtick unit inside nested expansions. */
function _stepNestedExpansionAtom(
  options: Readonly<StepNestedExpansionAtomOptions>,
): NestedScanStep | undefined {
  const { input, index, embeddedOut, allowSingleQuotes, depth } = options;
  const character = input[index];
  if (character === "\\") {
    return index + 1 < input.length
      ? { ok: true, nextIndex: index + 2 }
      : { ok: false, reason: "Unclosed escape in shell expansion." };
  }
  if (allowSingleQuotes && character === "'") {
    const closeIndex = input.indexOf("'", index + 1);
    return closeIndex === -1
      ? { ok: false, reason: "Unclosed single quote in shell expansion." }
      : { ok: true, nextIndex: closeIndex + 1 };
  }
  if (character === '"') {
    return _scanNestedDoubleQuote(input, index, embeddedOut, depth + 1);
  }
  return _stepNestedSubAtom(
    input,
    index,
    embeddedOut,
    options.inDoubleQuotes,
    allowSingleQuotes,
    depth,
  );
}

/** Scans balanced `$((...))` arithmetic and extracts nested commands. */
function _scanArithmeticExpansion(
  input: string,
  startIndex: number,
  embeddedOut: string[],
  depth: number,
): NestedScanStep {
  if (depth > _MAX_EXPANSION_DEPTH) {
    return { ok: false, reason: "Exceeded nested expansion depth in shell." };
  }
  let index = startIndex + 3;
  let parenDepth = 0;
  while (index < input.length) {
    const atom = _stepNestedExpansionAtom({
      input,
      index,
      embeddedOut,
      inDoubleQuotes: true,
      allowSingleQuotes: false,
      depth,
    });
    if (atom !== undefined) {
      if (!atom.ok) {
        return atom;
      }
      index = atom.nextIndex;
      continue;
    }
    const character = input[index];
    if (character === "(") {
      parenDepth += 1;
    } else if (character === ")") {
      if (parenDepth > 0) {
        parenDepth -= 1;
      } else if (input[index + 1] === ")") {
        return { ok: true, nextIndex: index + 2 };
      }
    }
    index += 1;
  }
  return {
    ok: false,
    reason: "Unclosed arithmetic expansion in shell command.",
  };
}

/** Scans `${...}` expansion and extracts nested command substitutions. */
function _scanBraceExpansion(
  input: string,
  startIndex: number,
  embeddedOut: string[],
  inDoubleQuotes: boolean,
  depth: number,
): NestedScanStep {
  if (depth > _MAX_EXPANSION_DEPTH) {
    return { ok: false, reason: "Exceeded nested expansion depth in shell." };
  }
  let index = startIndex + 2;
  while (index < input.length) {
    if (input[index] === "}") {
      return { ok: true, nextIndex: index + 1 };
    }
    const atom = _stepNestedExpansionAtom({
      input,
      index,
      embeddedOut,
      inDoubleQuotes,
      allowSingleQuotes: !inDoubleQuotes,
      depth,
    });
    if (atom !== undefined) {
      if (!atom.ok) {
        return atom;
      }
      index = atom.nextIndex;
      continue;
    }
    index += 1;
  }
  return {
    ok: false,
    reason: "Unclosed parameter expansion in shell command.",
  };
}

/** Advances past a shell variable name starting after `$`. */
function _scanVarNameEnd(input: string, index: number): number {
  let endIndex = index + 2;
  if (/[A-Za-z_]/.test(input[index + 1] ?? "")) {
    while (
      endIndex < input.length &&
      /[A-Za-z0-9_]/.test(input[endIndex] ?? "")
    ) {
      endIndex += 1;
    }
  }
  return endIndex;
}

/** Scans a `$...` form and collects embedded command substitutions. */
function _scanNestedDollar(
  input: string,
  index: number,
  embeddedOut: string[],
  inDoubleQuotes: boolean,
  depth: number,
): NestedScanStep {
  const nextChar = input[index + 1];
  if (nextChar === "(" && input[index + 2] === "(") {
    return _scanArithmeticExpansion(input, index, embeddedOut, depth);
  }
  if (nextChar === "(") {
    const parsed = _scanParenSubstitution(input, index + 1, depth + 1);
    if (!parsed.ok) {
      return {
        ok: false,
        reason: "Unclosed command substitution in shell command.",
      };
    }
    embeddedOut.push(parsed.inner);
    return { ok: true, nextIndex: parsed.nextIndex };
  }
  if (nextChar === "{") {
    return _scanBraceExpansion(
      input,
      index,
      embeddedOut,
      inDoubleQuotes,
      depth,
    );
  }
  if (_isVarExpansionStart(input, index)) {
    return { ok: true, nextIndex: _scanVarNameEnd(input, index) };
  }
  return { ok: true, nextIndex: index + 1 };
}

const _PAREN_CMD_PREFIX_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "!",
  "time",
  "coproc",
  "{",
  "}",
]);

const _PAREN_REDIRECT_OPS = new Set([
  ">",
  ">|",
  ">>",
  "&>",
  "&>>",
  "<>",
  ">&",
  "<&",
  "<",
  "<<",
  "<<-",
  "<<<",
]);

const _PAREN_SEPARATOR_OPS = new Set([
  ";",
  "&&",
  "||",
  "&",
  "|",
  "|&",
  "\n",
  ";;",
  ";&",
  ";;&",
]);

type ParenCaseFrame = {
  kind: "case";
  phase: "word" | "in" | "pattern" | "body";
  hasLeadingParen: boolean;
  hasPatternToken: boolean;
  patternParenDepth: number;
};

type ParenScanFrame = { kind: "paren" } | ParenCaseFrame;

type ParenScanState = {
  frames: ParenScanFrame[];
  atCommandPos: boolean;
  expectRedirectTarget: boolean;
  pendingHeredocs: PendingHeredoc[];
  expectHeredocDelim: { stripTabs: boolean } | undefined;
};

/** Applies one operator inside a `case` pattern list during `$(...)` scan. */
function _stepParenCasePatternOp(
  operator: string,
  frame: ParenCaseFrame,
  state: ParenScanState,
): boolean {
  if (operator === "(") {
    if (!frame.hasPatternToken && !frame.hasLeadingParen) {
      frame.hasLeadingParen = true;
    } else {
      frame.patternParenDepth += 1;
    }
    return true;
  }
  if (operator === ")") {
    if (frame.patternParenDepth > 0) {
      frame.patternParenDepth -= 1;
    } else {
      frame.phase = "body";
      state.atCommandPos = true;
    }
    return true;
  }
  if (operator === "|" || operator === "\n") {
    if (operator === "|") {
      frame.hasPatternToken = true;
    }
    return true;
  }
  if (operator === ";;" || operator === ";&" || operator === ";;&") {
    frame.hasLeadingParen = false;
    frame.hasPatternToken = false;
    frame.patternParenDepth = 0;
    return true;
  }
  return false;
}

/** Handles `(` and `)` grouping operators inside `_scanParenSubstitution`. */
function _stepParenGroupingOperator(
  operator: string,
  nextIndex: number,
  top: ParenScanFrame | undefined,
  state: ParenScanState,
): { ok: true; nextIndex: number } | { ok: false } {
  if (operator === "(") {
    state.frames.push({ kind: "paren" });
    state.atCommandPos = true;
    return { ok: true, nextIndex };
  }
  if (top?.kind !== "paren") {
    return { ok: false };
  }
  state.frames.pop();
  state.atCommandPos = true;
  return { ok: true, nextIndex };
}

/** Handles one matched operator token inside `_scanParenSubstitution`. */
function _stepParenOperator(
  input: string,
  operatorMatch: Readonly<{ token: ShellOperatorToken; nextIndex: number }>,
  state: ParenScanState,
): { ok: true; nextIndex: number } | { ok: false } {
  const operator = operatorMatch.token.value;
  if (state.expectHeredocDelim !== undefined) {
    return { ok: false };
  }
  state.expectRedirectTarget = false;
  const top = state.frames[state.frames.length - 1];
  if (top?.kind === "case" && top.phase !== "body") {
    if (top.phase === "in" && operator === "\n") {
      return { ok: true, nextIndex: operatorMatch.nextIndex };
    }
    return top.phase === "pattern" &&
      _stepParenCasePatternOp(operator, top, state)
      ? { ok: true, nextIndex: operatorMatch.nextIndex }
      : { ok: false };
  }
  if (_PAREN_REDIRECT_OPS.has(operator)) {
    state.expectRedirectTarget = true;
    if (operator === "<<" || operator === "<<-") {
      state.expectHeredocDelim = { stripTabs: operator === "<<-" };
    }
    return { ok: true, nextIndex: operatorMatch.nextIndex };
  }
  if (operator === "(" || operator === ")") {
    return _stepParenGroupingOperator(
      operator,
      operatorMatch.nextIndex,
      top,
      state,
    );
  }
  return _stepParenListOperator(
    input,
    operator,
    operatorMatch.nextIndex,
    top,
    state,
  );
}

/** Handles separators, `;;`, and heredoc newlines inside `$(...)` scan. */
function _stepParenListOperator(
  input: string,
  operator: string,
  nextIndex: number,
  top: ParenScanFrame | undefined,
  state: ParenScanState,
): { ok: true; nextIndex: number } | { ok: false } {
  if (operator === ";;" || operator === ";&" || operator === ";;&") {
    if (top?.kind === "case") {
      top.phase = "pattern";
      top.hasLeadingParen = false;
      top.hasPatternToken = false;
      top.patternParenDepth = 0;
    }
    state.atCommandPos = true;
    return { ok: true, nextIndex };
  }
  if (operator === "\n" && state.pendingHeredocs.length > 0) {
    state.atCommandPos = true;
    const consumed = _consumeHeredocs(
      input,
      nextIndex,
      state.pendingHeredocs.splice(0),
      [],
    );
    return consumed.ok
      ? { ok: true, nextIndex: consumed.nextIndex }
      : { ok: false };
  }
  if (_PAREN_SEPARATOR_OPS.has(operator)) {
    state.atCommandPos = true;
  }
  return { ok: true, nextIndex };
}

/** Applies one word inside a `case` header or pattern inside `$(...)`. */
function _stepParenCaseWord(
  word: Readonly<ShellWord>,
  frame: ParenCaseFrame,
  state: ParenScanState,
): boolean {
  if (frame.phase === "word") {
    frame.phase = "in";
    return true;
  }
  if (frame.phase === "in") {
    if (!word.hasQuote && word.value === "in") {
      frame.phase = "pattern";
      return true;
    }
    return false;
  }
  if (
    !word.hasQuote &&
    word.value === "esac" &&
    !frame.hasLeadingParen &&
    !frame.hasPatternToken
  ) {
    state.frames.pop();
    state.atCommandPos = false;
    return true;
  }
  frame.hasPatternToken = true;
  return true;
}

/** Updates `case`/`esac` and command-position state for a normal word. */
function _applyParenCommandWord(
  word: Readonly<ShellWord>,
  top: ParenScanFrame | undefined,
  state: ParenScanState,
): void {
  if (!state.atCommandPos || word.hasQuote) {
    state.atCommandPos = false;
    return;
  }
  if (word.value === "case") {
    state.frames.push({
      kind: "case",
      phase: "word",
      hasLeadingParen: false,
      hasPatternToken: false,
      patternParenDepth: 0,
    });
    state.atCommandPos = false;
    return;
  }
  if (word.value === "esac") {
    if (top?.kind === "case") {
      state.frames.pop();
    }
    state.atCommandPos = false;
    return;
  }
  state.atCommandPos = _PAREN_CMD_PREFIX_KEYWORDS.has(word.value);
}

/** Scans and applies one word token inside `_scanParenSubstitution`. */
function _stepParenWord(
  input: string,
  index: number,
  state: ParenScanState,
  depth: number,
): { ok: true; nextIndex: number } | { ok: false } {
  const wordResult = _scanWord(input, index, depth);
  if (!wordResult.ok) {
    return { ok: false };
  }
  const { word } = wordResult.token;
  if (state.expectHeredocDelim !== undefined) {
    state.pendingHeredocs.push({
      delimiter: word.value,
      stripTabs: state.expectHeredocDelim.stripTabs,
      isQuoted: word.hasQuote,
    });
    state.expectHeredocDelim = undefined;
    state.expectRedirectTarget = false;
    return { ok: true, nextIndex: wordResult.nextIndex };
  }
  if (state.expectRedirectTarget) {
    state.expectRedirectTarget = false;
    return { ok: true, nextIndex: wordResult.nextIndex };
  }
  const top = state.frames[state.frames.length - 1];
  if (top?.kind === "case" && top.phase !== "body") {
    return _stepParenCaseWord(word, top, state)
      ? { ok: true, nextIndex: wordResult.nextIndex }
      : { ok: false };
  }
  _applyParenCommandWord(word, top, state);
  return { ok: true, nextIndex: wordResult.nextIndex };
}

/** Advances `_scanParenSubstitution` by one whitespace or token step. */
function _stepParenScanAt(
  input: string,
  index: number,
  state: ParenScanState,
  depth: number,
): { ok: true; nextIndex: number } | { ok: false } {
  const character = input[index] ?? "";
  if (character === " " || character === "\t" || character === "\r") {
    return { ok: true, nextIndex: index + 1 };
  }
  if (character === "#") {
    const newlineIndex = input.indexOf("\n", index);
    return {
      ok: true,
      nextIndex: newlineIndex === -1 ? input.length : newlineIndex,
    };
  }
  if ((character === "<" || character === ">") && input[index + 1] === "(") {
    const substitution = _scanParenSubstitution(input, index + 1, depth + 1);
    if (!substitution.ok) {
      return { ok: false };
    }
    state.atCommandPos = false;
    state.expectRedirectTarget = false;
    return { ok: true, nextIndex: substitution.nextIndex };
  }
  const operatorMatch = _matchOperator(input, index);
  return operatorMatch !== undefined
    ? _stepParenOperator(input, operatorMatch, state)
    : _stepParenWord(input, index, state, depth + 1);
}

/** Advances past balanced `$(...)`, `<(...)`, or `>(...)` substitutions. */
function _scanParenSubstitution(
  input: string,
  openParenIndex: number,
  depth = 0,
): { ok: true; inner: string; nextIndex: number } | { ok: false } {
  if (depth > _MAX_EXPANSION_DEPTH) {
    return { ok: false };
  }
  const state: ParenScanState = {
    frames: [{ kind: "paren" }],
    atCommandPos: true,
    expectRedirectTarget: false,
    pendingHeredocs: [],
    expectHeredocDelim: undefined,
  };
  let index = openParenIndex + 1;
  while (index < input.length && state.frames.length > 0) {
    const step = _stepParenScanAt(input, index, state, depth);
    if (!step.ok) {
      return { ok: false };
    }
    index = step.nextIndex;
  }
  return state.frames.length === 0 && state.pendingHeredocs.length === 0
    ? {
        ok: true,
        inner: input.slice(openParenIndex + 1, index - 1),
        nextIndex: index,
      }
    : { ok: false };
}

/** Advances past a backtick command substitution `` `...` ``. */
function _scanBacktickSubstitution(
  input: string,
  startIndex: number,
): { ok: true; inner: string; nextIndex: number } | { ok: false } {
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

/** Records a dynamic raw slice into `accum` and advances past it. */
function _appendExpansionPart(
  input: string,
  start: number,
  end: number,
  accum: WordAccum,
): { ok: true; nextIndex: number } {
  const rawPart = input.slice(start, end);
  accum.raw = `${accum.raw}${rawPart}`;
  accum.value = `${accum.value}${rawPart}`;
  accum.hasExpansion = true;
  return { ok: true, nextIndex: end };
}

/** Scans `$...` expansion in unquoted or double-quoted context. */
function _scanDollar(
  input: string,
  index: number,
  accum: WordAccum,
  inDoubleQuotes = false,
  depth = 0,
): NestedScanStep {
  const nextChar = input[index + 1];
  const isExpansion =
    nextChar === "(" || nextChar === "{" || _isVarExpansionStart(input, index);
  if (!isExpansion) {
    accum.raw = `${accum.raw}$`;
    accum.value = `${accum.value}$`;
    return { ok: true, nextIndex: index + 1 };
  }
  const scanned = _scanNestedDollar(
    input,
    index,
    accum.embeddedCommands,
    inDoubleQuotes,
    depth,
  );
  if (!scanned.ok) {
    return scanned;
  }
  return _appendExpansionPart(input, index, scanned.nextIndex, accum);
}

/** Scans a single-quoted literal `'...'` segment into `accum`. */
function _scanSingleQuoted(
  input: string,
  startIndex: number,
  accum: WordAccum,
): NestedScanStep {
  const closeIndex = input.indexOf("'", startIndex + 1);
  if (closeIndex === -1) {
    return { ok: false, reason: "Unclosed single quote in shell command." };
  }
  accum.hasQuote = true;
  if (!accum.seenEquals) {
    accum.hasQuotedBeforeEquals = true;
  }
  const inner = input.slice(startIndex + 1, closeIndex);
  accum.raw = `${accum.raw}'${inner}'`;
  accum.value = `${accum.value}${inner}`;
  return { ok: true, nextIndex: closeIndex + 1 };
}

type AnsiCEscapeResult =
  | { ok: true; nextIndex: number; text?: string; byte?: number }
  | { ok: false; reason: string };

/** Decodes `\cX` control escape inside ANSI-C `$'...'` quotes. */
function _decodeAnsiCControl(input: string, index: number): AnsiCEscapeResult {
  const ctrlChar = input[index + 2];
  if (ctrlChar === undefined) {
    return { ok: false, reason: "Unclosed ANSI-C control escape." };
  }
  const isDoubleBackslash = ctrlChar === "\\" && input[index + 3] === "\\";
  const code = isDoubleBackslash
    ? 0x1c
    : (ctrlChar.toUpperCase().charCodeAt(0) & 0x7f) ^ 0x40;
  if (code === 0) {
    return { ok: false, reason: "ANSI-C quote contains a NUL byte." };
  }
  return {
    ok: true,
    text: String.fromCharCode(code),
    nextIndex: index + (isDoubleBackslash ? 4 : 3),
  };
}

/** Decodes `\uHHHH` or `\UHHHHHHHH` Unicode escape inside ANSI-C `$'...'`. */
function _decodeAnsiCUnicode(
  input: string,
  index: number,
  maxDigits: number,
): AnsiCEscapeResult {
  const escapeChar = input[index + 1] ?? "u";
  const hexRegex = maxDigits === 4 ? /^[0-9a-fA-F]{1,4}/ : /^[0-9a-fA-F]{1,8}/;
  const match = hexRegex.exec(input.slice(index + 2));
  if (match === null) {
    return { ok: true, text: `\\${escapeChar}`, nextIndex: index + 2 };
  }
  const codePoint = Number.parseInt(match[0], 16);
  if (codePoint === 0) {
    return { ok: false, reason: "ANSI-C quote contains a NUL byte." };
  }
  if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
    return { ok: false, reason: "Invalid Unicode escape in ANSI-C quote." };
  }
  return {
    ok: true,
    text: String.fromCodePoint(codePoint),
    nextIndex: index + 2 + match[0].length,
  };
}

/** Decodes one backslash escape sequence inside bash ANSI-C `$'...'` quotes. */
function _decodeAnsiCEscape(input: string, index: number): AnsiCEscapeResult {
  const escapeChar = input[index + 1];
  if (escapeChar === undefined) {
    return { ok: false, reason: "Unclosed ANSI-C quote in shell command." };
  }
  const simple = _ANSI_C_SIMPLE_ESCAPES[escapeChar];
  if (simple !== undefined) {
    return { ok: true, text: simple, nextIndex: index + 2 };
  }
  if (escapeChar === "x") {
    const match = /^[0-9a-fA-F]{1,2}/.exec(input.slice(index + 2));
    if (match === null) {
      return { ok: true, text: "\\x", nextIndex: index + 2 };
    }
    const byte = Number.parseInt(match[0], 16);
    return byte === 0
      ? { ok: false, reason: "ANSI-C quote contains a NUL byte." }
      : { ok: true, byte, nextIndex: index + 2 + match[0].length };
  }
  if (/^[0-7]$/.test(escapeChar)) {
    const match = /^[0-7]{1,3}/.exec(input.slice(index + 1));
    const digits = match?.[0] ?? escapeChar;
    const byte = Number.parseInt(digits, 8) & 0xff;
    return byte === 0
      ? { ok: false, reason: "ANSI-C quote contains a NUL byte." }
      : { ok: true, byte, nextIndex: index + 1 + digits.length };
  }
  if (escapeChar === "u" || escapeChar === "U") {
    return _decodeAnsiCUnicode(input, index, escapeChar === "u" ? 4 : 8);
  }
  if (escapeChar === "c") {
    return _decodeAnsiCControl(input, index);
  }
  return { ok: true, text: `\\${escapeChar}`, nextIndex: index + 2 };
}

/** Flushes buffered ANSI-C hex/octal bytes as UTF-8 text. */
function _flushAnsiCBytes(pendingBytes: number[]): string {
  if (pendingBytes.length === 0) {
    return "";
  }
  const text = _UTF8_DECODER.decode(Uint8Array.from(pendingBytes));
  pendingBytes.length = 0;
  return text;
}

/** Scans an ANSI-C quoted literal `$'...'` segment into `accum`. */
function _scanAnsiCQuoted(
  input: string,
  startIndex: number,
  accum: WordAccum,
): NestedScanStep {
  accum.hasQuote = true;
  if (!accum.seenEquals) {
    accum.hasQuotedBeforeEquals = true;
  }
  let index = startIndex + 2;
  let inner = "";
  const pendingBytes: number[] = [];
  while (index < input.length) {
    const character = input[index];
    if (character === "'") {
      inner = `${inner}${_flushAnsiCBytes(pendingBytes)}`;
      accum.raw = `${accum.raw}${input.slice(startIndex, index + 1)}`;
      accum.value = `${accum.value}${inner}`;
      return { ok: true, nextIndex: index + 1 };
    }
    if (character === "\\") {
      const decoded = _decodeAnsiCEscape(input, index);
      if (!decoded.ok) {
        return decoded;
      }
      if (decoded.byte !== undefined) {
        pendingBytes.push(decoded.byte);
      } else {
        inner = `${inner}${_flushAnsiCBytes(pendingBytes)}${decoded.text ?? ""}`;
      }
      index = decoded.nextIndex;
      continue;
    }
    inner = `${inner}${_flushAnsiCBytes(pendingBytes)}${character}`;
    index += 1;
  }
  return { ok: false, reason: "Unclosed ANSI-C quote in shell command." };
}

/** Scans a backtick substitution and records it into `accum`. */
function _scanBacktickIntoWord(
  input: string,
  index: number,
  accum: WordAccum,
  unclosedReason: string,
): NestedScanStep {
  const backtick = _scanBacktickSubstitution(input, index);
  if (!backtick.ok) {
    return { ok: false, reason: unclosedReason };
  }
  accum.embeddedCommands.push(backtick.inner);
  return _appendExpansionPart(input, index, backtick.nextIndex, accum);
}

/** Processes one character inside a double-quoted string. */
function _scanDoubleQuotedStep(
  input: string,
  index: number,
  accum: WordAccum,
  depth = 0,
): NestedScanStep {
  const character = input[index] ?? "";
  if (character === "\\") {
    const nextChar = input[index + 1];
    if (nextChar === undefined) {
      return { ok: false, reason: "Unclosed escape inside double quotes." };
    }
    if (nextChar === "\n") {
      return { ok: true, nextIndex: index + 2 };
    }
    const isEscapable =
      nextChar === "$" ||
      nextChar === "`" ||
      nextChar === '"' ||
      nextChar === "\\";
    accum.raw = `${accum.raw}\\${nextChar}`;
    accum.value = `${accum.value}${isEscapable ? nextChar : `\\${nextChar}`}`;
    return { ok: true, nextIndex: index + 2 };
  }
  if (character === "$") {
    return _scanDollar(input, index, accum, true, depth);
  }
  if (character === "`") {
    return _scanBacktickIntoWord(
      input,
      index,
      accum,
      "Unclosed backtick in double quotes.",
    );
  }
  accum.raw = `${accum.raw}${character}`;
  accum.value = `${accum.value}${character}`;
  return { ok: true, nextIndex: index + 1 };
}

/** Scans a double-quoted `"..."` segment into `accum`. */
function _scanDoubleQuoted(
  input: string,
  startIndex: number,
  accum: WordAccum,
  depth = 0,
): NestedScanStep {
  accum.hasQuote = true;
  if (!accum.seenEquals) {
    accum.hasQuotedBeforeEquals = true;
  }
  accum.raw = `${accum.raw}"`;
  let index = startIndex + 1;
  while (index < input.length) {
    if (input[index] === '"') {
      accum.raw = `${accum.raw}"`;
      return { ok: true, nextIndex: index + 1 };
    }
    const step = _scanDoubleQuotedStep(input, index, accum, depth);
    if (!step.ok) {
      return step;
    }
    index = step.nextIndex;
  }
  return { ok: false, reason: "Unclosed double quote in shell command." };
}

/** Scans one unquoted backslash escape sequence into `accum`. */
function _scanUnquotedEscape(
  input: string,
  index: number,
  accum: WordAccum,
): NestedScanStep {
  const nextChar = input[index + 1];
  if (nextChar === undefined) {
    return { ok: false, reason: "Trailing backslash in shell command." };
  }
  if (nextChar === "\n") {
    return { ok: true, nextIndex: index + 2 };
  }
  accum.hasQuote = true;
  if (!accum.seenEquals) {
    accum.hasQuotedBeforeEquals = true;
  }
  accum.raw = `${accum.raw}\\${nextChar}`;
  accum.value = `${accum.value}${nextChar}`;
  return { ok: true, nextIndex: index + 2 };
}

/** Scans one unquoted character step within `_scanWord`. */
function _scanUnquotedChar(
  input: string,
  index: number,
  accum: WordAccum,
  depth = 0,
): NestedScanStep {
  const character = input[index] ?? "";
  if (character === "\\") {
    return _scanUnquotedEscape(input, index, accum);
  }
  if (character === "'") {
    return _scanSingleQuoted(input, index, accum);
  }
  if (character === '"') {
    return _scanDoubleQuoted(input, index, accum, depth);
  }
  if (character === "$" && input[index + 1] === "'") {
    return _scanAnsiCQuoted(input, index, accum);
  }
  if (character === "$" && input[index + 1] === '"') {
    return _scanDoubleQuoted(input, index + 1, accum, depth);
  }
  if (character === "$") {
    return _scanDollar(input, index, accum, false, depth);
  }
  if (character === "`") {
    return _scanBacktickIntoWord(
      input,
      index,
      accum,
      "Unclosed backtick substitution.",
    );
  }
  if (character === "*" || character === "?" || character === "[") {
    accum.hasGlob = true;
    accum.hasExpansion = true;
  }
  if (character === "=") {
    accum.seenEquals = true;
  }
  accum.raw = `${accum.raw}${character}`;
  accum.value = `${accum.value}${character}`;
  accum.unquoted = `${accum.unquoted}${character}`;
  return { ok: true, nextIndex: index + 1 };
}

/** Detects unquoted leading tilde semantics (`~`, `~/...`, or `~user`). */
function _classifyLeadingTilde(accum: WordAccum): void {
  if (!accum.raw.startsWith("~")) {
    return;
  }
  if (accum.raw === "~" || accum.raw.startsWith("~/")) {
    accum.hasLeadingUnquotedTilde = true;
    return;
  }
  const slashIndex = accum.raw.indexOf("/");
  const prefix = slashIndex === -1 ? accum.raw : accum.raw.slice(0, slashIndex);
  if (
    !prefix.includes("'") &&
    !prefix.includes('"') &&
    !prefix.includes("\\")
  ) {
    accum.hasUnresolvedTilde = true;
  }
}

/** Scans a complete shell word token starting at `startIndex`. */
function _scanWord(
  input: string,
  startIndex: number,
  depth = 0,
):
  | { ok: true; token: ShellWordToken; nextIndex: number }
  | { ok: false; reason: string } {
  const accum = _createWordAccum();
  let index = startIndex;
  while (index < input.length && !_WORD_BREAK_CHARS.has(input[index] ?? "")) {
    const step = _scanUnquotedChar(input, index, accum, depth);
    if (!step.ok) {
      return step;
    }
    index = step.nextIndex;
  }
  _classifyLeadingTilde(accum);
  if (/\{[^{}]*(?:,|\.\.)[^{}]*\}/.test(accum.unquoted)) {
    accum.hasExpansion = true;
  }
  return {
    ok: true,
    token: { kind: "word", word: _finalizeWord(accum) },
    nextIndex: index,
  };
}

/** Matches a shell operator or fd-prefixed redirection starting at `index`. */
function _matchOperator(
  input: string,
  index: number,
): { token: ShellOperatorToken; nextIndex: number } | undefined {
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
  if (["&>>", "<<-", "<<<", ";;&"].includes(three)) {
    return { token: { kind: "operator", value: three }, nextIndex: index + 3 };
  }
  const two = input.slice(index, index + 2);
  const twoOps = [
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
  ];
  if (twoOps.includes(two)) {
    return { token: { kind: "operator", value: two }, nextIndex: index + 2 };
  }
  const one = input[index] ?? "";
  return ";&|<>()\n".includes(one)
    ? { token: { kind: "operator", value: one }, nextIndex: index + 1 }
    : undefined;
}

/** Scans embedded `$(...)` and backtick commands inside an unquoted heredoc. */
function _extractHeredocEmbedded(body: string): {
  ok: boolean;
  commands: string[];
} {
  const commands: string[] = [];
  let index = 0;
  while (index < body.length) {
    const character = body[index];
    if (character === "\\") {
      index += 2;
      continue;
    }
    if (character === "$") {
      const scanned = _scanNestedDollar(body, index, commands, true, 0);
      if (!scanned.ok) {
        return { ok: false, commands };
      }
      index = scanned.nextIndex;
      continue;
    }
    if (character === "`") {
      const backtick = _scanBacktickSubstitution(body, index);
      if (!backtick.ok) {
        return { ok: false, commands };
      }
      commands.push(backtick.inner);
      index = backtick.nextIndex;
      continue;
    }
    index += 1;
  }
  return { ok: true, commands };
}

/** Consumes one heredoc body up to its matching delimiter line. */
function _consumeSingleHeredoc(
  input: string,
  startIndex: number,
  spec: Readonly<PendingHeredoc>,
  embeddedOut: string[],
): NestedScanStep {
  let index = startIndex;
  const bodyLines: string[] = [];
  let closed = false;
  while (index <= input.length) {
    const newlineIndex = input.indexOf("\n", index);
    const lineEnd = newlineIndex === -1 ? input.length : newlineIndex;
    const rawLine = input.slice(index, lineEnd).replace(/\r$/, "");
    const candidate = spec.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
    index = newlineIndex === -1 ? input.length + 1 : newlineIndex + 1;
    if (candidate === spec.delimiter) {
      closed = true;
      break;
    }
    bodyLines.push(rawLine);
  }
  if (!closed) {
    return { ok: false, reason: "Unterminated heredoc in shell command." };
  }
  if (!spec.isQuoted) {
    const extracted = _extractHeredocEmbedded(bodyLines.join("\n"));
    if (!extracted.ok) {
      return { ok: false, reason: "Unclosed substitution in heredoc body." };
    }
    extracted.commands.forEach((nestedCommand) => {
      embeddedOut.push(nestedCommand);
    });
  }
  return { ok: true, nextIndex: Math.min(index, input.length) };
}

/** Consumes all queued heredoc bodies starting immediately after `\n`. */
function _consumeHeredocs(
  input: string,
  startIndex: number,
  heredocs: readonly PendingHeredoc[],
  embeddedOut: string[],
): NestedScanStep {
  let index = startIndex;
  let docIndex = 0;
  while (docIndex < heredocs.length) {
    const spec = heredocs[docIndex];
    if (spec === undefined) {
      break;
    }
    const consumed = _consumeSingleHeredoc(input, index, spec, embeddedOut);
    if (!consumed.ok) {
      return consumed;
    }
    index = consumed.nextIndex;
    docIndex += 1;
  }
  return { ok: true, nextIndex: index };
}

type LexerState = {
  tokens: ShellToken[];
  embeddedFromHeredocs: string[];
  pendingHeredocs: PendingHeredoc[];
  expectHeredocDelim: { stripTabs: boolean } | undefined;
};

/** Advances the shell tokenizer by one token or whitespace/comment step. */
function _stepTokenize(
  command: string,
  index: number,
  state: LexerState,
): NestedScanStep {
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
    const parsed = _scanParenSubstitution(command, index + 1);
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
  const operatorMatch = _matchOperator(command, index);
  if (operatorMatch !== undefined) {
    return _applyOperatorToken(command, operatorMatch, state);
  }
  return _applyWordToken(command, index, state);
}

/** Records a matched operator token and handles heredoc trigger/consumption. */
function _applyOperatorToken(
  command: string,
  operatorMatch: Readonly<{ token: ShellOperatorToken; nextIndex: number }>,
  state: LexerState,
): NestedScanStep {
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
    return _consumeHeredocs(
      command,
      operatorMatch.nextIndex,
      state.pendingHeredocs.splice(0),
      state.embeddedFromHeredocs,
    );
  }
  return { ok: true, nextIndex: operatorMatch.nextIndex };
}

/** Scans and records a word token, capturing pending heredoc delimiters. */
function _applyWordToken(
  command: string,
  index: number,
  state: LexerState,
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  const wordResult = _scanWord(command, index);
  if (!wordResult.ok) {
    return wordResult;
  }
  state.tokens.push(wordResult.token);
  if (state.expectHeredocDelim !== undefined) {
    state.pendingHeredocs.push({
      delimiter: wordResult.token.word.value,
      stripTabs: state.expectHeredocDelim.stripTabs,
      isQuoted: wordResult.token.word.hasQuote,
    });
    state.expectHeredocDelim = undefined;
  }
  return { ok: true, nextIndex: wordResult.nextIndex };
}

/**
 * Tokenizes a POSIX/bash shell command string into words and operators while
 * tracking quoting, expansions, embedded command substitutions, and heredocs.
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
    const step = _stepTokenize(command, index, state);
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
