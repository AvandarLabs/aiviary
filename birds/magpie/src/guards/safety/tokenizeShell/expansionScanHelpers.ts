import { skipAnsiCQuotedEnd } from "./ansiCQuoteHelpers.ts";
import {
  isVarExpansionStart,
  MAX_EXPANSION_DEPTH,
  scanBacktickSubstitution,
  type NestedScanStep,
  type ScanParenSubstitutionFunction,
  type WordAccum,
} from "./tokenizeShell.types.ts";

type NestedScanBaseOptions = {
  input: string;
  embeddedOut: string[];
  depth: number;
  scanParenSubstitution: ScanParenSubstitutionFunction;
};

type StepNestedExpansionAtomOptions = NestedScanBaseOptions & {
  index: number;
  inDoubleQuotes: boolean;
  allowSingleQuotes: boolean;
};

/** Scans a nested double-quoted string inside `${...}` or `$((...))`. */
function _scanNestedDoubleQuote(
  options: Readonly<NestedScanBaseOptions & { startIndex: number }>,
): NestedScanStep {
  const { input, startIndex, embeddedOut, depth, scanParenSubstitution } =
    options;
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
    const subStep = _stepNestedSubAtom({
      input,
      index,
      embeddedOut,
      inDoubleQuotes: true,
      allowSingleQuotes: false,
      depth,
      scanParenSubstitution,
    });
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

/** Scans a `$` or backtick substitution atom inside nested expansions. */
function _stepNestedSubAtom(
  options: Readonly<StepNestedExpansionAtomOptions>,
): NestedScanStep | undefined {
  const {
    input,
    index,
    embeddedOut,
    inDoubleQuotes,
    allowSingleQuotes,
    depth,
    scanParenSubstitution,
  } = options;
  const character = input[index];
  if (character === "$" && allowSingleQuotes && input[index + 1] === "'") {
    const endAnsi = skipAnsiCQuotedEnd({ input, startIndex: index });
    return endAnsi === -1
      ? { ok: false, reason: "Unclosed ANSI-C quote in shell expansion." }
      : { ok: true, nextIndex: endAnsi };
  }
  if (character === "$") {
    return scanNestedDollar({
      input,
      index,
      embeddedOut,
      inDoubleQuotes,
      depth: depth + 1,
      scanParenSubstitution,
    });
  }
  if (character === "`") {
    const backtick = scanBacktickSubstitution({ input, startIndex: index });
    if (!backtick.ok) {
      return { ok: false, reason: "Unclosed backtick in shell expansion." };
    }
    embeddedOut.push(backtick.inner);
    return { ok: true, nextIndex: backtick.nextIndex };
  }
  return undefined;
}

/** Scans a backslash, quote, `$`, or backtick unit inside nested expansions. */
function _stepNestedExpansionAtom(
  options: Readonly<StepNestedExpansionAtomOptions>,
): NestedScanStep | undefined {
  const {
    input,
    index,
    embeddedOut,
    allowSingleQuotes,
    depth,
    scanParenSubstitution,
  } = options;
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
    return _scanNestedDoubleQuote({
      input,
      startIndex: index,
      embeddedOut,
      depth: depth + 1,
      scanParenSubstitution,
    });
  }
  return _stepNestedSubAtom(options);
}

/** Scans balanced `$((...))` arithmetic and extracts nested commands. */
function _scanArithmeticExpansion(
  options: Readonly<NestedScanBaseOptions & { startIndex: number }>,
): NestedScanStep {
  const { input, startIndex, embeddedOut, depth, scanParenSubstitution } =
    options;
  if (depth > MAX_EXPANSION_DEPTH) {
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
      scanParenSubstitution,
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
  options: Readonly<
    NestedScanBaseOptions & { startIndex: number; inDoubleQuotes: boolean }
  >,
): NestedScanStep {
  const {
    input,
    startIndex,
    embeddedOut,
    inDoubleQuotes,
    depth,
    scanParenSubstitution,
  } = options;
  if (depth > MAX_EXPANSION_DEPTH) {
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
      scanParenSubstitution,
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
function _scanVarNameEnd(
  options: Readonly<{ input: string; index: number }>,
): number {
  const { input, index } = options;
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

/**
 * Scans a `$...` form and collects embedded command substitutions.
 *
 * Called by `scanDollar`, `heredocHelpers`, and `parenSubstitutionHelpers`.
 */
export function scanNestedDollar(
  options: Readonly<
    NestedScanBaseOptions & { index: number; inDoubleQuotes: boolean }
  >,
): NestedScanStep {
  const {
    input,
    index,
    embeddedOut,
    inDoubleQuotes,
    depth,
    scanParenSubstitution,
  } = options;
  const nextChar = input[index + 1];
  if (nextChar === "(" && input[index + 2] === "(") {
    return _scanArithmeticExpansion({
      input,
      startIndex: index,
      embeddedOut,
      depth,
      scanParenSubstitution,
    });
  }
  if (nextChar === "(") {
    const parsed = scanParenSubstitution(input, index + 1, depth + 1);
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
    return _scanBraceExpansion({
      input,
      startIndex: index,
      embeddedOut,
      inDoubleQuotes,
      depth,
      scanParenSubstitution,
    });
  }
  if (isVarExpansionStart({ input, index })) {
    return { ok: true, nextIndex: _scanVarNameEnd({ input, index }) };
  }
  return { ok: true, nextIndex: index + 1 };
}

/**
 * Records a dynamic raw slice into `accum` and advances past it.
 *
 * Called by `scanDollar` and `wordScanHelpers`.
 */
export function appendExpansionPart(
  options: Readonly<{
    input: string;
    start: number;
    end: number;
    accum: WordAccum;
  }>,
): { ok: true; nextIndex: number } {
  const { input, start, end, accum } = options;
  const rawPart = input.slice(start, end);
  accum.raw = `${accum.raw}${rawPart}`;
  accum.value = `${accum.value}${rawPart}`;
  accum.hasExpansion = true;
  return { ok: true, nextIndex: end };
}

/**
 * Scans `$...` expansion in unquoted or double-quoted context.
 *
 * Called by `wordScanHelpers` while scanning shell words.
 */
export function scanDollar(
  options: Readonly<{
    input: string;
    index: number;
    accum: WordAccum;
    inDoubleQuotes?: boolean;
    depth?: number;
    scanParenSubstitution: ScanParenSubstitutionFunction;
  }>,
): NestedScanStep {
  const {
    input,
    index,
    accum,
    inDoubleQuotes = false,
    depth = 0,
    scanParenSubstitution,
  } = options;
  const nextChar = input[index + 1];
  const isExpansion =
    nextChar === "(" ||
    nextChar === "{" ||
    isVarExpansionStart({ input, index });
  if (!isExpansion) {
    accum.raw = `${accum.raw}$`;
    accum.value = `${accum.value}$`;
    return { ok: true, nextIndex: index + 1 };
  }
  const scanned = scanNestedDollar({
    input,
    index,
    embeddedOut: accum.embeddedCommands,
    inDoubleQuotes,
    depth,
    scanParenSubstitution,
  });
  if (!scanned.ok) {
    return scanned;
  }
  return appendExpansionPart({
    input,
    start: index,
    end: scanned.nextIndex,
    accum,
  });
}
