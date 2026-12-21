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

/** Finalizes a `WordAccum` into a `ShellWord`, classifying leading tilde/assign. */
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

/** Checks whether `input` at `index` starts a valid `${...}` / `$VAR` expansion. */
function _isVarExpansionStart(input: string, index: number): boolean {
  const next = input[index + 1];
  return (
    next !== undefined && (/[A-Za-z0-9_@*#?$!-]/.test(next) || next === "{")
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
    const ch = input[index];
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "'") {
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
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  let index = startIndex + 1;
  while (index < input.length) {
    const ch = input[index];
    if (ch === "\\") {
      if (index + 1 >= input.length) {
        return { ok: false, reason: "Unclosed escape inside double quotes." };
      }
      index += 2;
      continue;
    }
    if (ch === '"') {
      return { ok: true, nextIndex: index + 1 };
    }
    if (ch === "$") {
      const res = _scanNestedDollar(input, index, embeddedOut, true, depth + 1);
      if (!res.ok) {
        return res;
      }
      index = res.nextIndex;
      continue;
    }
    if (ch === "`") {
      const bt = _scanBacktickSubstitution(input, index);
      if (!bt.ok) {
        return { ok: false, reason: "Unclosed backtick in double quotes." };
      }
      embeddedOut.push(bt.inner);
      index = bt.nextIndex;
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
  const ch = input[index];
  if (ch === "$" && allowSingleQuotes && input[index + 1] === "'") {
    const endAnsi = _skipAnsiCQuotedEnd(input, index);
    return endAnsi === -1
      ? { ok: false, reason: "Unclosed ANSI-C quote in shell expansion." }
      : { ok: true, nextIndex: endAnsi };
  }
  if (ch === "$") {
    return _scanNestedDollar(
      input,
      index,
      embeddedOut,
      inDoubleQuotes,
      depth + 1,
    );
  }
  if (ch === "`") {
    const bt = _scanBacktickSubstitution(input, index);
    if (!bt.ok) {
      return { ok: false, reason: "Unclosed backtick in shell expansion." };
    }
    embeddedOut.push(bt.inner);
    return { ok: true, nextIndex: bt.nextIndex };
  }
  return undefined;
}

/** Scans a backslash, quote, `$`, or backtick unit inside nested expansions. */
function _stepNestedExpansionAtom(
  options: Readonly<{
    input: string;
    index: number;
    embeddedOut: string[];
    inDoubleQuotes: boolean;
    allowSingleQuotes: boolean;
    depth: number;
  }>,
): NestedScanStep | undefined {
  const { input, index, embeddedOut, allowSingleQuotes, depth } = options;
  const ch = input[index];
  if (ch === "\\") {
    return index + 1 < input.length
      ? { ok: true, nextIndex: index + 2 }
      : { ok: false, reason: "Unclosed escape in shell expansion." };
  }
  if (allowSingleQuotes && ch === "'") {
    const closeIdx = input.indexOf("'", index + 1);
    return closeIdx === -1
      ? { ok: false, reason: "Unclosed single quote in shell expansion." }
      : { ok: true, nextIndex: closeIdx + 1 };
  }
  if (ch === '"') {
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

/** Scans balanced `$((...))` arithmetic expansion and extracts nested commands. */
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
    const ch = input[index];
    if (ch === "(") {
      parenDepth += 1;
    } else if (ch === ")") {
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

/** Scans `${...}` parameter expansion and extracts nested command substitutions. */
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

/** Scans a `$...` form and collects embedded command substitutions. */
function _scanNestedDollar(
  input: string,
  index: number,
  embeddedOut: string[],
  inDoubleQuotes: boolean,
  depth: number,
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  const next = input[index + 1];
  if (next === "(" && input[index + 2] === "(") {
    return _scanArithmeticExpansion(input, index, embeddedOut, depth);
  }
  if (next === "(") {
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
  if (next === "{") {
    return _scanBraceExpansion(
      input,
      index,
      embeddedOut,
      inDoubleQuotes,
      depth,
    );
  }
  if (_isVarExpansionStart(input, index)) {
    let endIdx = index + 2;
    if (/[A-Za-z_]/.test(next ?? "")) {
      while (
        endIdx < input.length &&
        /[A-Za-z0-9_]/.test(input[endIdx] ?? "")
      ) {
        endIdx += 1;
      }
    }
    return { ok: true, nextIndex: endIdx };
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
  op: string,
  frame: ParenCaseFrame,
  state: ParenScanState,
): boolean {
  if (op === "(") {
    if (!frame.hasPatternToken && !frame.hasLeadingParen) {
      frame.hasLeadingParen = true;
    } else {
      frame.patternParenDepth += 1;
    }
    return true;
  }
  if (op === ")") {
    if (frame.patternParenDepth > 0) {
      frame.patternParenDepth -= 1;
    } else {
      frame.phase = "body";
      state.atCommandPos = true;
    }
    return true;
  }
  if (op === "|" || op === "\n") {
    if (op === "|") {
      frame.hasPatternToken = true;
    }
    return true;
  }
  if (op === ";;" || op === ";&" || op === ";;&") {
    frame.hasLeadingParen = false;
    frame.hasPatternToken = false;
    frame.patternParenDepth = 0;
    return true;
  }
  return false;
}

/** Handles one matched operator token inside `_scanParenSubstitution`. */
function _stepParenOperator(
  input: string,
  opMatch: Readonly<{ token: ShellOperatorToken; nextIndex: number }>,
  state: ParenScanState,
): { ok: true; nextIndex: number } | { ok: false } {
  const op = opMatch.token.value;
  if (state.expectHeredocDelim !== undefined) {
    return { ok: false };
  }
  state.expectRedirectTarget = false;
  const top = state.frames[state.frames.length - 1];
  if (top?.kind === "case" && top.phase !== "body") {
    if (top.phase === "in" && op === "\n") {
      return { ok: true, nextIndex: opMatch.nextIndex };
    }
    return top.phase === "pattern" && _stepParenCasePatternOp(op, top, state)
      ? { ok: true, nextIndex: opMatch.nextIndex }
      : { ok: false };
  }
  if (_PAREN_REDIRECT_OPS.has(op)) {
    state.expectRedirectTarget = true;
    if (op === "<<" || op === "<<-") {
      state.expectHeredocDelim = { stripTabs: op === "<<-" };
    }
    return { ok: true, nextIndex: opMatch.nextIndex };
  }
  if (op === "(") {
    state.frames.push({ kind: "paren" });
    state.atCommandPos = true;
    return { ok: true, nextIndex: opMatch.nextIndex };
  }
  if (op === ")") {
    if (top?.kind !== "paren") {
      return { ok: false };
    }
    state.frames.pop();
    state.atCommandPos = true;
    return { ok: true, nextIndex: opMatch.nextIndex };
  }
  return _stepParenListOperator(input, op, opMatch.nextIndex, top, state);
}

/** Handles separators, `;;`, and heredoc newlines inside `$(...)` scan. */
function _stepParenListOperator(
  input: string,
  op: string,
  nextIndex: number,
  top: ParenScanFrame | undefined,
  state: ParenScanState,
): { ok: true; nextIndex: number } | { ok: false } {
  if (op === ";;" || op === ";&" || op === ";;&") {
    if (top?.kind === "case") {
      top.phase = "pattern";
      top.hasLeadingParen = false;
      top.hasPatternToken = false;
      top.patternParenDepth = 0;
    }
    state.atCommandPos = true;
    return { ok: true, nextIndex };
  }
  if (op === "\n" && state.pendingHeredocs.length > 0) {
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
  if (_PAREN_SEPARATOR_OPS.has(op)) {
    state.atCommandPos = true;
  }
  return { ok: true, nextIndex };
}

/** Applies one word token while inside a `case` header or pattern in `$(...)`. */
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
  const wordRes = _scanWord(input, index, depth);
  if (!wordRes.ok) {
    return { ok: false };
  }
  const { word } = wordRes.token;
  if (state.expectHeredocDelim !== undefined) {
    state.pendingHeredocs.push({
      delimiter: word.value,
      stripTabs: state.expectHeredocDelim.stripTabs,
      isQuoted: word.hasQuote,
    });
    state.expectHeredocDelim = undefined;
    state.expectRedirectTarget = false;
    return { ok: true, nextIndex: wordRes.nextIndex };
  }
  if (state.expectRedirectTarget) {
    state.expectRedirectTarget = false;
    return { ok: true, nextIndex: wordRes.nextIndex };
  }
  const top = state.frames[state.frames.length - 1];
  if (top?.kind === "case" && top.phase !== "body") {
    return _stepParenCaseWord(word, top, state)
      ? { ok: true, nextIndex: wordRes.nextIndex }
      : { ok: false };
  }
  _applyParenCommandWord(word, top, state);
  return { ok: true, nextIndex: wordRes.nextIndex };
}

/** Advances `_scanParenSubstitution` by one whitespace, comment, or token step. */
function _stepParenScanAt(
  input: string,
  index: number,
  state: ParenScanState,
  depth: number,
): { ok: true; nextIndex: number } | { ok: false } {
  const ch = input[index] ?? "";
  if (ch === " " || ch === "\t" || ch === "\r") {
    return { ok: true, nextIndex: index + 1 };
  }
  if (ch === "#") {
    const nl = input.indexOf("\n", index);
    return { ok: true, nextIndex: nl === -1 ? input.length : nl };
  }
  if ((ch === "<" || ch === ">") && input[index + 1] === "(") {
    const sub = _scanParenSubstitution(input, index + 1, depth + 1);
    if (!sub.ok) {
      return { ok: false };
    }
    state.atCommandPos = false;
    state.expectRedirectTarget = false;
    return { ok: true, nextIndex: sub.nextIndex };
  }
  const opMatch = _matchOperator(input, index);
  return opMatch !== undefined
    ? _stepParenOperator(input, opMatch, state)
    : _stepParenWord(input, index, state, depth + 1);
}

/** Advances past balanced `$(...)` or `<(...)` or `>(...)`, returning inner text. */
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
    const ch = input[index];
    if (ch === "\\") {
      const escaped = input[index + 1];
      if (escaped === undefined) {
        return { ok: false };
      }
      inner = `${inner}${escaped}`;
      index += 2;
      continue;
    }
    if (ch === "`") {
      return { ok: true, inner, nextIndex: index + 1 };
    }
    inner = `${inner}${ch}`;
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
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  const next = input[index + 1];
  const isExpansion =
    next === "(" || next === "{" || _isVarExpansionStart(input, index);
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
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  const closeIdx = input.indexOf("'", startIndex + 1);
  if (closeIdx === -1) {
    return { ok: false, reason: "Unclosed single quote in shell command." };
  }
  accum.hasQuote = true;
  if (!accum.seenEquals) {
    accum.hasQuotedBeforeEquals = true;
  }
  const inner = input.slice(startIndex + 1, closeIdx);
  accum.raw = `${accum.raw}'${inner}'`;
  accum.value = `${accum.value}${inner}`;
  return { ok: true, nextIndex: closeIdx + 1 };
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
  const esc = input[index + 1] ?? "u";
  const hexRegex = maxDigits === 4 ? /^[0-9a-fA-F]{1,4}/ : /^[0-9a-fA-F]{1,8}/;
  const match = hexRegex.exec(input.slice(index + 2));
  if (match === null) {
    return { ok: true, text: `\\${esc}`, nextIndex: index + 2 };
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
  const esc = input[index + 1];
  if (esc === undefined) {
    return { ok: false, reason: "Unclosed ANSI-C quote in shell command." };
  }
  const simple = _ANSI_C_SIMPLE_ESCAPES[esc];
  if (simple !== undefined) {
    return { ok: true, text: simple, nextIndex: index + 2 };
  }
  if (esc === "x") {
    const match = /^[0-9a-fA-F]{1,2}/.exec(input.slice(index + 2));
    if (match === null) {
      return { ok: true, text: "\\x", nextIndex: index + 2 };
    }
    const byte = Number.parseInt(match[0], 16);
    return byte === 0
      ? { ok: false, reason: "ANSI-C quote contains a NUL byte." }
      : { ok: true, byte, nextIndex: index + 2 + match[0].length };
  }
  if (/^[0-7]$/.test(esc)) {
    const match = /^[0-7]{1,3}/.exec(input.slice(index + 1));
    const digits = match?.[0] ?? esc;
    const byte = Number.parseInt(digits, 8) & 0xff;
    return byte === 0
      ? { ok: false, reason: "ANSI-C quote contains a NUL byte." }
      : { ok: true, byte, nextIndex: index + 1 + digits.length };
  }
  if (esc === "u" || esc === "U") {
    return _decodeAnsiCUnicode(input, index, esc === "u" ? 4 : 8);
  }
  if (esc === "c") {
    return _decodeAnsiCControl(input, index);
  }
  return { ok: true, text: `\\${esc}`, nextIndex: index + 2 };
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
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  accum.hasQuote = true;
  if (!accum.seenEquals) {
    accum.hasQuotedBeforeEquals = true;
  }
  let index = startIndex + 2;
  let inner = "";
  const pendingBytes: number[] = [];
  while (index < input.length) {
    const ch = input[index];
    if (ch === "'") {
      inner = `${inner}${_flushAnsiCBytes(pendingBytes)}`;
      accum.raw = `${accum.raw}${input.slice(startIndex, index + 1)}`;
      accum.value = `${accum.value}${inner}`;
      return { ok: true, nextIndex: index + 1 };
    }
    if (ch === "\\") {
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
    inner = `${inner}${_flushAnsiCBytes(pendingBytes)}${ch}`;
    index += 1;
  }
  return { ok: false, reason: "Unclosed ANSI-C quote in shell command." };
}

/** Processes one character inside a double-quoted string. */
function _scanDoubleQuotedStep(
  input: string,
  index: number,
  accum: WordAccum,
  depth = 0,
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  const ch = input[index] ?? "";
  if (ch === "\\") {
    const next = input[index + 1];
    if (next === undefined) {
      return { ok: false, reason: "Unclosed escape inside double quotes." };
    }
    if (next === "\n") {
      return { ok: true, nextIndex: index + 2 };
    }
    const isEscapable =
      next === "$" || next === "`" || next === '"' || next === "\\";
    accum.raw = `${accum.raw}\\${next}`;
    accum.value = `${accum.value}${isEscapable ? next : `\\${next}`}`;
    return { ok: true, nextIndex: index + 2 };
  }
  if (ch === "$") {
    return _scanDollar(input, index, accum, true, depth);
  }
  if (ch === "`") {
    const bt = _scanBacktickSubstitution(input, index);
    if (!bt.ok) {
      return { ok: false, reason: "Unclosed backtick in double quotes." };
    }
    accum.embeddedCommands.push(bt.inner);
    return _appendExpansionPart(input, index, bt.nextIndex, accum);
  }
  accum.raw = `${accum.raw}${ch}`;
  accum.value = `${accum.value}${ch}`;
  return { ok: true, nextIndex: index + 1 };
}

/** Scans a double-quoted `"..."` segment into `accum`. */
function _scanDoubleQuoted(
  input: string,
  startIndex: number,
  accum: WordAccum,
  depth = 0,
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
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
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  const next = input[index + 1];
  if (next === undefined) {
    return { ok: false, reason: "Trailing backslash in shell command." };
  }
  if (next === "\n") {
    return { ok: true, nextIndex: index + 2 };
  }
  accum.hasQuote = true;
  if (!accum.seenEquals) {
    accum.hasQuotedBeforeEquals = true;
  }
  accum.raw = `${accum.raw}\\${next}`;
  accum.value = `${accum.value}${next}`;
  return { ok: true, nextIndex: index + 2 };
}

/** Scans one unquoted character step within `_scanWord`. */
function _scanUnquotedChar(
  input: string,
  index: number,
  accum: WordAccum,
  depth = 0,
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  const ch = input[index] ?? "";
  if (ch === "\\") {
    return _scanUnquotedEscape(input, index, accum);
  }
  if (ch === "'") {
    return _scanSingleQuoted(input, index, accum);
  }
  if (ch === '"') {
    return _scanDoubleQuoted(input, index, accum, depth);
  }
  if (ch === "$" && input[index + 1] === "'") {
    return _scanAnsiCQuoted(input, index, accum);
  }
  if (ch === "$" && input[index + 1] === '"') {
    return _scanDoubleQuoted(input, index + 1, accum, depth);
  }
  if (ch === "$") {
    return _scanDollar(input, index, accum, false, depth);
  }
  if (ch === "`") {
    const bt = _scanBacktickSubstitution(input, index);
    if (!bt.ok) {
      return { ok: false, reason: "Unclosed backtick substitution." };
    }
    accum.embeddedCommands.push(bt.inner);
    return _appendExpansionPart(input, index, bt.nextIndex, accum);
  }
  if (ch === "*" || ch === "?" || ch === "[") {
    accum.hasGlob = true;
    accum.hasExpansion = true;
  }
  if (ch === "=") {
    accum.seenEquals = true;
  }
  accum.raw = `${accum.raw}${ch}`;
  accum.value = `${accum.value}${ch}`;
  accum.unquoted = `${accum.unquoted}${ch}`;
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
  const slashIdx = accum.raw.indexOf("/");
  const prefix = slashIdx === -1 ? accum.raw : accum.raw.slice(0, slashIdx);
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
    const ch = body[index];
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "$") {
      const scanned = _scanNestedDollar(body, index, commands, true, 0);
      if (!scanned.ok) {
        return { ok: false, commands };
      }
      index = scanned.nextIndex;
      continue;
    }
    if (ch === "`") {
      const bt = _scanBacktickSubstitution(body, index);
      if (!bt.ok) {
        return { ok: false, commands };
      }
      commands.push(bt.inner);
      index = bt.nextIndex;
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
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  let index = startIndex;
  const bodyLines: string[] = [];
  let closed = false;
  while (index <= input.length) {
    const nl = input.indexOf("\n", index);
    const lineEnd = nl === -1 ? input.length : nl;
    const rawLine = input.slice(index, lineEnd).replace(/\r$/, "");
    const candidate = spec.stripTabs ? rawLine.replace(/^\t+/, "") : rawLine;
    index = nl === -1 ? input.length + 1 : nl + 1;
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
    extracted.commands.forEach((cmd) => {
      embeddedOut.push(cmd);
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
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  let index = startIndex;
  let docIdx = 0;
  while (docIdx < heredocs.length) {
    const spec = heredocs[docIdx];
    if (spec === undefined) {
      break;
    }
    const consumed = _consumeSingleHeredoc(input, index, spec, embeddedOut);
    if (!consumed.ok) {
      return consumed;
    }
    index = consumed.nextIndex;
    docIdx += 1;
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
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  const ch = command[index] ?? "";
  if (ch === " " || ch === "\t" || ch === "\r") {
    return { ok: true, nextIndex: index + 1 };
  }
  if (ch === "#") {
    const nl = command.indexOf("\n", index);
    return { ok: true, nextIndex: nl === -1 ? command.length : nl };
  }
  if ((ch === "<" || ch === ">") && command[index + 1] === "(") {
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
  const opMatch = _matchOperator(command, index);
  if (opMatch !== undefined) {
    return _applyOperatorToken(command, opMatch, state);
  }
  return _applyWordToken(command, index, state);
}

/** Records a matched operator token and handles heredoc trigger/consumption. */
function _applyOperatorToken(
  command: string,
  opMatch: Readonly<{ token: ShellOperatorToken; nextIndex: number }>,
  state: LexerState,
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  state.tokens.push(opMatch.token);
  if (opMatch.token.value === "<<" || opMatch.token.value === "<<-") {
    state.expectHeredocDelim = { stripTabs: opMatch.token.value === "<<-" };
    return { ok: true, nextIndex: opMatch.nextIndex };
  }
  if (opMatch.token.value === "\n" && state.pendingHeredocs.length > 0) {
    return _consumeHeredocs(
      command,
      opMatch.nextIndex,
      state.pendingHeredocs.splice(0),
      state.embeddedFromHeredocs,
    );
  }
  return { ok: true, nextIndex: opMatch.nextIndex };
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
