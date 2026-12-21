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

/** Advances past a `${...}` parameter expansion, returning end index or -1. */
function _scanBraceExpansionEnd(input: string, startIndex: number): number {
  let index = startIndex + 2;
  let depth = 1;
  while (index < input.length && depth > 0) {
    const ch = input[index];
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
    }
    index += 1;
  }
  return depth === 0 ? index : -1;
}

/** Advances past balanced `$(...)` or `<(...)` or `>(...)`, returning inner text. */
function _scanParenSubstitution(
  input: string,
  openParenIndex: number,
): { ok: true; inner: string; nextIndex: number } | { ok: false } {
  let index = openParenIndex + 1;
  let depth = 1;
  let inSingle = false;
  let inDouble = false;
  while (index < input.length && depth > 0) {
    const ch = input[index];
    if (inSingle) {
      inSingle = ch !== "'";
      index += 1;
      continue;
    }
    if (ch === "\\") {
      index += 2;
      continue;
    }
    if (inDouble) {
      inDouble = ch !== '"';
      index += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "(") {
      depth += 1;
    } else if (ch === ")") {
      depth -= 1;
    }
    index += 1;
  }
  return depth === 0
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
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  const next = input[index + 1];
  if (next === "(" && input[index + 2] === "(") {
    const closeIdx = input.indexOf("))", index + 3);
    return closeIdx === -1
      ? { ok: false, reason: "Unclosed arithmetic expansion in shell command." }
      : _appendExpansionPart(input, index, closeIdx + 2, accum);
  }
  if (next === "(") {
    const parsed = _scanParenSubstitution(input, index + 1);
    if (!parsed.ok) {
      return {
        ok: false,
        reason: "Unclosed command substitution in shell command.",
      };
    }
    accum.embeddedCommands.push(parsed.inner);
    return _appendExpansionPart(input, index, parsed.nextIndex, accum);
  }
  if (next === "{") {
    const endIdx = _scanBraceExpansionEnd(input, index);
    return endIdx === -1
      ? { ok: false, reason: "Unclosed parameter expansion in shell command." }
      : _appendExpansionPart(input, index, endIdx, accum);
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
    return _appendExpansionPart(input, index, endIdx, accum);
  }
  accum.raw = `${accum.raw}$`;
  accum.value = `${accum.value}$`;
  return { ok: true, nextIndex: index + 1 };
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
  while (index < input.length) {
    const ch = input[index];
    if (ch === "'") {
      accum.raw = `${accum.raw}${input.slice(startIndex, index + 1)}`;
      accum.value = `${accum.value}${inner}`;
      return { ok: true, nextIndex: index + 1 };
    }
    if (ch === "\\" && index + 1 < input.length) {
      const esc = input[index + 1];
      const decoded =
        esc === "n" ? "\n" : esc === "r" ? "\r" : esc === "t" ? "\t" : esc;
      inner = `${inner}${decoded}`;
      index += 2;
      continue;
    }
    inner = `${inner}${ch}`;
    index += 1;
  }
  return { ok: false, reason: "Unclosed ANSI-C quote in shell command." };
}

/** Processes one character inside a double-quoted string. */
function _scanDoubleQuotedStep(
  input: string,
  index: number,
  accum: WordAccum,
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
    return _scanDollar(input, index, accum);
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
    const step = _scanDoubleQuotedStep(input, index, accum);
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
): { ok: true; nextIndex: number } | { ok: false; reason: string } {
  const ch = input[index] ?? "";
  if (ch === "\\") {
    return _scanUnquotedEscape(input, index, accum);
  }
  if (ch === "'") {
    return _scanSingleQuoted(input, index, accum);
  }
  if (ch === '"') {
    return _scanDoubleQuoted(input, index, accum);
  }
  if (ch === "$" && input[index + 1] === "'") {
    return _scanAnsiCQuoted(input, index, accum);
  }
  if (ch === "$" && input[index + 1] === '"') {
    return _scanDoubleQuoted(input, index + 1, accum);
  }
  if (ch === "$") {
    return _scanDollar(input, index, accum);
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
):
  | { ok: true; token: ShellWordToken; nextIndex: number }
  | { ok: false; reason: string } {
  const accum = _createWordAccum();
  let index = startIndex;
  while (index < input.length && !_WORD_BREAK_CHARS.has(input[index] ?? "")) {
    const step = _scanUnquotedChar(input, index, accum);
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
    if (ch === "$" && body[index + 1] === "(" && body[index + 2] !== "(") {
      const parsed = _scanParenSubstitution(body, index + 1);
      if (!parsed.ok) {
        return { ok: false, commands };
      }
      commands.push(parsed.inner);
      index = parsed.nextIndex;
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
