import { scanAnsiCQuoted } from "./ansiCQuoteHelpers.ts";
import { appendExpansionPart, scanDollar } from "./expansionScanHelpers.ts";
import {
  createWordAccum,
  finalizeWord,
  scanBacktickSubstitution,
  WORD_BREAK_CHARS,
  type NestedScanStep,
  type ScanParenSubstitutionFunction,
  type ShellWordToken,
  type WordAccum,
} from "./tokenizeShell.types.ts";

/** Scans a single-quoted literal `'...'` segment into `accum`. */
function _scanSingleQuoted(
  options: Readonly<{ input: string; startIndex: number; accum: WordAccum }>,
): NestedScanStep {
  const { input, startIndex, accum } = options;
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

/** Scans a backtick substitution and records it into `accum`. */
function _scanBacktickIntoWord(
  options: Readonly<{
    input: string;
    index: number;
    accum: WordAccum;
    unclosedReason: string;
  }>,
): NestedScanStep {
  const { input, index, accum, unclosedReason } = options;
  const backtick = scanBacktickSubstitution({ input, startIndex: index });
  if (!backtick.ok) {
    return { ok: false, reason: unclosedReason };
  }
  accum.embeddedCommands.push(backtick.inner);
  return appendExpansionPart({
    input,
    start: index,
    end: backtick.nextIndex,
    accum,
  });
}

/** Processes one character inside a double-quoted string. */
function _scanDoubleQuotedStep(
  options: Readonly<{
    input: string;
    index: number;
    accum: WordAccum;
    depth: number;
    scanParenSubstitution: ScanParenSubstitutionFunction;
  }>,
): NestedScanStep {
  const { input, index, accum, depth, scanParenSubstitution } = options;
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
    return scanDollar({
      input,
      index,
      accum,
      inDoubleQuotes: true,
      depth,
      scanParenSubstitution,
    });
  }
  if (character === "`") {
    return _scanBacktickIntoWord({
      input,
      index,
      accum,
      unclosedReason: "Unclosed backtick in double quotes.",
    });
  }
  accum.raw = `${accum.raw}${character}`;
  accum.value = `${accum.value}${character}`;
  return { ok: true, nextIndex: index + 1 };
}

/** Scans a double-quoted `"..."` segment into `accum`. */
function _scanDoubleQuoted(
  options: Readonly<{
    input: string;
    startIndex: number;
    accum: WordAccum;
    depth: number;
    scanParenSubstitution: ScanParenSubstitutionFunction;
  }>,
): NestedScanStep {
  const { input, startIndex, accum, depth, scanParenSubstitution } = options;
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
    const step = _scanDoubleQuotedStep({
      input,
      index,
      accum,
      depth,
      scanParenSubstitution,
    });
    if (!step.ok) {
      return step;
    }
    index = step.nextIndex;
  }
  return { ok: false, reason: "Unclosed double quote in shell command." };
}

/** Scans one unquoted backslash escape sequence into `accum`. */
function _scanUnquotedEscape(
  options: Readonly<{ input: string; index: number; accum: WordAccum }>,
): NestedScanStep {
  const { input, index, accum } = options;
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

/** Scans one unquoted character step within `scanWord`. */
function _scanUnquotedChar(
  options: Readonly<{
    input: string;
    index: number;
    accum: WordAccum;
    depth: number;
    scanParenSubstitution: ScanParenSubstitutionFunction;
  }>,
): NestedScanStep {
  const { input, index, accum, depth, scanParenSubstitution } = options;
  const character = input[index] ?? "";
  if (character === "\\") {
    return _scanUnquotedEscape({ input, index, accum });
  }
  if (character === "'") {
    return _scanSingleQuoted({ input, startIndex: index, accum });
  }
  if (character === '"') {
    return _scanDoubleQuoted({
      input,
      startIndex: index,
      accum,
      depth,
      scanParenSubstitution,
    });
  }
  if (character === "$" && input[index + 1] === "'") {
    return scanAnsiCQuoted({ input, startIndex: index, accum });
  }
  if (character === "$" && input[index + 1] === '"') {
    return _scanDoubleQuoted({
      input,
      startIndex: index + 1,
      accum,
      depth,
      scanParenSubstitution,
    });
  }
  if (character === "$") {
    return scanDollar({
      input,
      index,
      accum,
      inDoubleQuotes: false,
      depth,
      scanParenSubstitution,
    });
  }
  if (character === "`") {
    return _scanBacktickIntoWord({
      input,
      index,
      accum,
      unclosedReason: "Unclosed backtick substitution.",
    });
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

/**
 * Scans a complete shell word token starting at `startIndex`.
 *
 * Called by `tokenizeShell` and `parenSubstitutionHelpers`.
 */
export function scanWord(
  options: Readonly<{
    input: string;
    startIndex: number;
    depth?: number;
    scanParenSubstitution: ScanParenSubstitutionFunction;
  }>,
):
  | { ok: true; token: ShellWordToken; nextIndex: number }
  | { ok: false; reason: string } {
  const { input, startIndex, depth = 0, scanParenSubstitution } = options;
  const accum = createWordAccum();
  let index = startIndex;
  while (index < input.length && !WORD_BREAK_CHARS.has(input[index] ?? "")) {
    const step = _scanUnquotedChar({
      input,
      index,
      accum,
      depth,
      scanParenSubstitution,
    });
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
    token: { kind: "word", word: finalizeWord(accum) },
    nextIndex: index,
  };
}
