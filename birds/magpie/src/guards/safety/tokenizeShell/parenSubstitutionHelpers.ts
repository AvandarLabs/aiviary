import { scanNestedDollar } from "./expansionScanHelpers.ts";
import { consumeHeredocs } from "./heredocHelpers.ts";
import {
  applyParenCommandWord,
  stepParenCasePatternOp,
  stepParenCaseWord,
  type ParenScanFrame,
  type ParenScanState,
} from "./parenCaseHelpers.ts";
import {
  matchOperator,
  MAX_EXPANSION_DEPTH,
  type ShellOperatorToken,
} from "./tokenizeShell.types.ts";
import { scanWord } from "./wordScanHelpers.ts";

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

/** Handles `(` and `)` grouping operators inside `scanParenSubstitution`. */
function _stepParenGroupingOperator(
  options: Readonly<{
    operator: string;
    nextIndex: number;
    top: ParenScanFrame | undefined;
    state: ParenScanState;
  }>,
): { ok: true; nextIndex: number } | { ok: false } {
  const { operator, nextIndex, top, state } = options;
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

/** Handles separators, `;;`, and heredoc newlines inside `$(...)` scan. */
function _stepParenListOperator(
  options: Readonly<{
    input: string;
    operator: string;
    nextIndex: number;
    top: ParenScanFrame | undefined;
    state: ParenScanState;
  }>,
): { ok: true; nextIndex: number } | { ok: false } {
  const { input, operator, nextIndex, top, state } = options;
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
    const consumed = consumeHeredocs({
      input,
      startIndex: nextIndex,
      heredocs: state.pendingHeredocs.splice(0),
      embeddedOut: [],
      scanNestedDollar: (dollarOptions) => {
        return scanNestedDollar({ ...dollarOptions, scanParenSubstitution });
      },
    });
    return consumed.ok
      ? { ok: true, nextIndex: consumed.nextIndex }
      : { ok: false };
  }
  if (_PAREN_SEPARATOR_OPS.has(operator)) {
    state.atCommandPos = true;
  }
  return { ok: true, nextIndex };
}

/** Handles one matched operator token inside `scanParenSubstitution`. */
function _stepParenOperator(
  options: Readonly<{
    input: string;
    operatorMatch: { token: ShellOperatorToken; nextIndex: number };
    state: ParenScanState;
  }>,
): { ok: true; nextIndex: number } | { ok: false } {
  const { input, operatorMatch, state } = options;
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
      stepParenCasePatternOp({ operator, frame: top, state })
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
    return _stepParenGroupingOperator({
      operator,
      nextIndex: operatorMatch.nextIndex,
      top,
      state,
    });
  }
  return _stepParenListOperator({
    input,
    operator,
    nextIndex: operatorMatch.nextIndex,
    top,
    state,
  });
}

/** Scans and applies one word token inside `scanParenSubstitution`. */
function _stepParenWord(
  options: Readonly<{
    input: string;
    index: number;
    state: ParenScanState;
    depth: number;
  }>,
): { ok: true; nextIndex: number } | { ok: false } {
  const { input, index, state, depth } = options;
  const wordResult = scanWord({
    input,
    startIndex: index,
    depth,
    scanParenSubstitution,
  });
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
    return stepParenCaseWord({ word, frame: top, state })
      ? { ok: true, nextIndex: wordResult.nextIndex }
      : { ok: false };
  }
  applyParenCommandWord({ word, top, state });
  return { ok: true, nextIndex: wordResult.nextIndex };
}

/** Advances `scanParenSubstitution` by one whitespace or token step. */
function _stepParenScanAt(
  options: Readonly<{
    input: string;
    index: number;
    state: ParenScanState;
    depth: number;
  }>,
): { ok: true; nextIndex: number } | { ok: false } {
  const { input, index, state, depth } = options;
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
    const substitution = scanParenSubstitution(input, index + 1, depth + 1);
    if (!substitution.ok) {
      return { ok: false };
    }
    state.atCommandPos = false;
    state.expectRedirectTarget = false;
    return { ok: true, nextIndex: substitution.nextIndex };
  }
  const operatorMatch = matchOperator({ input, index });
  return operatorMatch !== undefined
    ? _stepParenOperator({ input, operatorMatch, state })
    : _stepParenWord({ input, index, state, depth: depth + 1 });
}

/**
 * Advances past balanced `$(...)`, `<(...)`, or `>(...)` substitutions.
 *
 * Called by `tokenizeShell` and passed as the callback to `wordScanHelpers`
 * and `expansionScanHelpers`.
 */
export function scanParenSubstitution(
  input: string,
  openParenIndex: number,
  depth = 0,
): { ok: true; inner: string; nextIndex: number } | { ok: false } {
  if (depth > MAX_EXPANSION_DEPTH) {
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
    const step = _stepParenScanAt({ input, index, state, depth });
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
