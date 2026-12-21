import type { ShellAction, ShellWord } from "../safety.types.ts";
import type { CommandContext } from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";
import type { ShellToken } from "../tokenizeShell/tokenizeShell.types.ts";

const _CONTROL_OPEN_KEYWORDS = new Set([
  "if",
  "while",
  "until",
  "for",
  "select",
  "case",
]);

const _CONTROL_CLOSE_KEYWORDS = new Set(["fi", "done", "esac"]);

const _LIST_BOUNDARY_OPS = new Set([";", "\n", "&", ";;", ";&", ";;&"]);

/** Saved working-directory frame pushed when entering a `(...)` subshell. */
export type SavedSubshellFrame = {
  kind: "subshell";
  ctx: CommandContext;
  listHasCd: boolean;
  inOrBranch: boolean;
};

/** Saved parser frame pushed when entering a `case ... in ... esac` construct. */
export type SavedCaseFrame = {
  kind: "case";
  phase: "word" | "in" | "pattern" | "body";
  hasLeadingParen: boolean;
  hasPatternToken: boolean;
  patternParenDepth: number;
  outerListHasCd: boolean;
  outerInOrBranch: boolean;
};

/** Union of structural context frames tracked while walking shell tokens. */
export type ContextFrame = SavedSubshellFrame | SavedCaseFrame;

/** Mutable walker state carried across tokens of one shell script. */
export type ParseWalkState = {
  ctx: CommandContext;
  contextStack: ContextFrame[];
  actions: ShellAction[];
  baseCtx: CommandContext;
  controlDepth: number;
  listHasCd: boolean;
  inOrBranch: boolean;
  previousOperator: string | undefined;
};

/** Returns the top structural frame on `state.contextStack`. */
export function topContextFrame(
  state: Readonly<ParseWalkState>,
): ContextFrame | undefined {
  return state.contextStack[state.contextStack.length - 1];
}

/** Extracts nested command substitutions embedded inside a consumed word. */
function _pushWordEmbeddedActions(
  options: Readonly<{ word: ShellWord; state: ParseWalkState }>,
): void {
  options.word.embeddedCommands.forEach((script) => {
    options.state.actions.push(
      ...options.state.ctx.parseNested(script, options.state.ctx),
    );
  });
}

/** Closes the active `case` frame on `esac` without popping subshells. */
export function closeCaseFrame(state: ParseWalkState): void {
  const top = topContextFrame(state);
  if (top?.kind !== "case") {
    return;
  }
  state.contextStack.pop();
  state.controlDepth = Math.max(0, state.controlDepth - 1);
  state.listHasCd = top.outerListHasCd || state.listHasCd;
  state.inOrBranch = top.outerInOrBranch;
}

/** Applies one operator token inside a `case` pattern list before `)`. */
function _applyCasePatternOperator(
  options: Readonly<{
    operator: string;
    frame: SavedCaseFrame;
    state: ParseWalkState;
  }>,
): void {
  const { operator, frame, state } = options;
  if (operator === "(") {
    if (!frame.hasPatternToken && !frame.hasLeadingParen) {
      frame.hasLeadingParen = true;
    } else {
      frame.patternParenDepth += 1;
    }
    return;
  }
  if (operator === ")") {
    if (frame.patternParenDepth > 0) {
      frame.patternParenDepth -= 1;
    } else {
      frame.phase = "body";
      state.previousOperator = undefined;
    }
    return;
  }
  if (operator === "|") {
    frame.hasPatternToken = true;
    return;
  }
  if (operator === ";;" || operator === ";&" || operator === ";;&") {
    frame.hasLeadingParen = false;
    frame.hasPatternToken = false;
    frame.patternParenDepth = 0;
  }
}

/** Handles one token while inside a `case` pattern list before `)`. */
function _stepCasePatternToken(
  options: Readonly<{
    token: ShellToken;
    frame: SavedCaseFrame;
    state: ParseWalkState;
    index: number;
  }>,
): number {
  const { token, frame, state, index } = options;
  if (token.kind === "word") {
    if (
      !token.word.hasQuote &&
      token.word.value === "esac" &&
      !frame.hasLeadingParen &&
      !frame.hasPatternToken
    ) {
      closeCaseFrame(state);
      return index + 1;
    }
    _pushWordEmbeddedActions({ word: token.word, state });
    frame.hasPatternToken = true;
    return index + 1;
  }
  _applyCasePatternOperator({ operator: token.value, frame, state });
  return index + 1;
}

/**
 * Handles one token while inside a `case` header (`word`/`in`) or pattern.
 *
 * Called by `parseShellActions`.
 */
export function stepCaseToken(
  options: Readonly<{
    token: ShellToken;
    frame: SavedCaseFrame;
    state: ParseWalkState;
    index: number;
  }>,
): number {
  const { token, frame, state, index } = options;
  if (frame.phase === "pattern") {
    return _stepCasePatternToken(options);
  }
  if (frame.phase === "word") {
    if (token.kind === "word") {
      _pushWordEmbeddedActions({ word: token.word, state });
      frame.phase = "in";
    }
    return index + 1;
  }
  if (token.kind === "word") {
    if (!token.word.hasQuote && token.word.value === "in") {
      frame.phase = "pattern";
    } else {
      _pushWordEmbeddedActions({ word: token.word, state });
    }
  }
  return index + 1;
}

/**
 * Applies separator operator effects onto directory-context tracking state.
 *
 * Called by `parseShellActions`.
 */
export function applyTrailingOperator(
  options: Readonly<{ operator: string | undefined; state: ParseWalkState }>,
): void {
  const { operator, state } = options;
  if (operator === undefined) {
    return;
  }
  if (operator === ";;" || operator === ";&" || operator === ";;&") {
    const top = topContextFrame(state);
    if (top?.kind === "case") {
      top.phase = "pattern";
      top.hasLeadingParen = false;
      top.hasPatternToken = false;
      top.patternParenDepth = 0;
    }
  }
  if (operator === "||") {
    if (state.listHasCd) {
      state.ctx = { ...state.ctx, hasUnresolvedCwd: true };
    }
    state.inOrBranch = true;
    state.previousOperator = operator;
    return;
  }
  if (_LIST_BOUNDARY_OPS.has(operator)) {
    if (state.listHasCd) {
      state.ctx = { ...state.ctx, hasUnresolvedCwd: true };
    }
    state.listHasCd = false;
    state.inOrBranch = false;
    state.previousOperator = operator;
    return;
  }
  state.previousOperator = operator;
}

/**
 * Pushes or pops subshell context when encountering `(` or `)`.
 *
 * Called by `parseShellActions`.
 */
export function applySubshellParen(
  options: Readonly<{ operator: string; state: ParseWalkState }>,
): void {
  const { operator, state } = options;
  if (operator === "(") {
    state.contextStack.push({
      kind: "subshell",
      ctx: { ...state.ctx },
      listHasCd: state.listHasCd,
      inOrBranch: state.inOrBranch,
    });
    state.listHasCd = false;
    state.inOrBranch = false;
    state.previousOperator = undefined;
    return;
  }
  const top = topContextFrame(state);
  if (operator === ")" && top?.kind === "subshell") {
    state.contextStack.pop();
    state.ctx = top.ctx;
    state.listHasCd = top.listHasCd;
    state.inOrBranch = top.inOrBranch;
  }
}

/**
 * Applies control-flow open/close keywords at command position.
 *
 * Called by `parseShellActions`.
 */
export function stepControlKeyword(
  options: Readonly<{ word: string; state: ParseWalkState }>,
): boolean {
  const { word, state } = options;
  if (word === "case") {
    state.contextStack.push({
      kind: "case",
      phase: "word",
      hasLeadingParen: false,
      hasPatternToken: false,
      patternParenDepth: 0,
      outerListHasCd: state.listHasCd,
      outerInOrBranch: state.inOrBranch,
    });
    state.controlDepth += 1;
    state.listHasCd = false;
    state.inOrBranch = false;
    return true;
  }
  if (_CONTROL_OPEN_KEYWORDS.has(word)) {
    state.controlDepth += 1;
    return true;
  }
  if (word === "esac") {
    closeCaseFrame(state);
    return true;
  }
  if (_CONTROL_CLOSE_KEYWORDS.has(word)) {
    state.controlDepth = Math.max(0, state.controlDepth - 1);
    return true;
  }
  return false;
}
