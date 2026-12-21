import { posix } from "node:path";
import type { Action, ShellAction, ShellWord } from "./safety.types.ts";
import {
  createUnresolvedAction,
  extractRedirectActions,
  extractSimpleCommandActions,
} from "./shellCommandRules.ts";
import type { CommandContext, ParsedRedirect } from "./shellCommandRules.ts";
import { tokenizeShell } from "./shellTokenizer.ts";
import type { ShellToken } from "./shellTokenizer.ts";
import { joinCwdOverride } from "./shellWrapperRules.ts";

export type { Action, ShellAction };

const _MAX_NESTED_DEPTH = 8;

const _REDIRECT_OPS = new Set([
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

const _CONTROL_OPEN_KEYWORDS = new Set([
  "if",
  "while",
  "until",
  "for",
  "select",
  "case",
]);

const _CONTROL_CLOSE_KEYWORDS = new Set(["fi", "done", "esac"]);

const _COMMAND_SKIP_KEYWORDS = new Set([
  "then",
  "elif",
  "else",
  "do",
  "!",
  "time",
  "coproc",
  "{",
  "}",
]);

const _LIST_BOUNDARY_OPS = new Set([";", "\n", "&", ";;", ";&", ";;&"]);

const _SEPARATOR_OPS = new Set([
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

type SegmentResult = {
  words: ShellWord[];
  redirects: ParsedRedirect[];
  trailingOperator: string | undefined;
  nextIndex: number;
};

/** Consumes tokens belonging to one simple command up to the next separator. */
function _readSimpleSegment(
  tokens: readonly ShellToken[],
  startIndex: number,
): SegmentResult {
  const words: ShellWord[] = [];
  const redirects: ParsedRedirect[] = [];
  let index = startIndex;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === undefined) {
      break;
    }
    if (token.kind === "operator") {
      if (_REDIRECT_OPS.has(token.value)) {
        const nextToken = tokens[index + 1];
        const target = nextToken?.kind === "word" ? nextToken.word : undefined;
        redirects.push({ operator: token.value, fd: token.fd, target });
        index += target !== undefined ? 2 : 1;
        continue;
      }
      return {
        words,
        redirects,
        trailingOperator: token.value,
        nextIndex: index + 1,
      };
    }
    if (
      words.length === 0 &&
      !token.word.hasQuote &&
      _COMMAND_SKIP_KEYWORDS.has(token.word.value)
    ) {
      index += 1;
      continue;
    }
    words.push(token.word);
    index += 1;
  }
  return { words, redirects, trailingOperator: undefined, nextIndex: index };
}

/** Consumes consecutive redirects immediately following `)` in a subshell. */
function _readPostGroupRedirects(
  tokens: readonly ShellToken[],
  startIndex: number,
): { redirects: ParsedRedirect[]; nextIndex: number } {
  const redirects: ParsedRedirect[] = [];
  let index = startIndex;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token?.kind === "operator" && _REDIRECT_OPS.has(token.value)) {
      const targetToken = tokens[index + 1];
      const target =
        targetToken?.kind === "word" ? targetToken.word : undefined;
      redirects.push({ operator: token.value, fd: token.fd, target });
      index += target !== undefined ? 2 : 1;
      continue;
    }
    break;
  }
  return { redirects, nextIndex: index };
}

/** Strips leading `builtin` or `command` prefixes for directory commands. */
function _unwrapDirBuiltinWords(words: readonly ShellWord[]): ShellWord[] {
  let current = [...words];
  let steps = 0;
  while (current.length > 0 && steps < 8) {
    steps += 1;
    const head = current[0];
    if (head === undefined) {
      return [];
    }
    const headName = posix.basename(head.value);
    if (headName === "builtin") {
      const rest = current.slice(1);
      current = rest[0]?.value === "--" ? rest.slice(1) : rest;
      continue;
    }
    if (headName === "command") {
      let wordIndex = 1;
      while (wordIndex < current.length) {
        const wordValue = current[wordIndex]?.value ?? "";
        if (
          !wordValue.startsWith("--") &&
          wordValue.startsWith("-") &&
          /[vV]/.test(wordValue)
        ) {
          return [];
        }
        if (wordValue === "--") {
          wordIndex += 1;
          break;
        }
        if (!wordValue.startsWith("-") || wordValue === "-") {
          break;
        }
        wordIndex += 1;
      }
      current = current.slice(wordIndex);
      continue;
    }
    break;
  }
  return current;
}

/** Extracts the literal operand of `cd` if statically resolvable. */
function _findStaticCdTarget(
  effectiveWords: readonly ShellWord[],
): ShellWord | undefined {
  const target = effectiveWords.slice(1).find((word) => {
    return word.value !== "--" && word.value !== "-L" && word.value !== "-P";
  });
  if (
    target === undefined ||
    target.value === "-" ||
    target.hasExpansion ||
    target.hasGlob ||
    target.hasUnresolvedTilde
  ) {
    return undefined;
  }
  return target;
}

type ApplyDirectoryChangeOptions = {
  words: readonly ShellWord[];
  trailingOperator: string | undefined;
  previousOperator: string | undefined;
  isConditionalContext: boolean;
  ctx: Readonly<CommandContext>;
};

/** Updates working-directory context after a `cd`, `pushd`, or `popd`. */
function _applyDirectoryChange(
  options: Readonly<ApplyDirectoryChangeOptions>,
): { ctx: CommandContext; changedCwd: boolean } {
  const { trailingOperator, previousOperator, isConditionalContext, ctx } =
    options;
  const effectiveWords = _unwrapDirBuiltinWords(options.words);
  const head = effectiveWords[0];
  if (head === undefined) {
    return { ctx: { ...ctx }, changedCwd: false };
  }
  const commandName = posix.basename(head.value);
  if (commandName === "pushd" || commandName === "popd") {
    return { ctx: { ...ctx, hasUnresolvedCwd: true }, changedCwd: true };
  }
  if (commandName !== "cd") {
    return { ctx: { ...ctx }, changedCwd: false };
  }
  const target = _findStaticCdTarget(effectiveWords);
  const isPipeline = previousOperator === "|" || previousOperator === "|&";
  if (
    target === undefined ||
    isConditionalContext ||
    isPipeline ||
    trailingOperator !== "&&"
  ) {
    return { ctx: { ...ctx, hasUnresolvedCwd: true }, changedCwd: true };
  }
  const joined = joinCwdOverride({
    parentCwd: ctx.cwdOverride,
    parentUnquotedTilde: ctx.cwdOverrideUnquotedTilde ?? false,
    nextCwd: target.value,
    nextUnquotedTilde: target.hasLeadingUnquotedTilde,
  });
  return { ctx: { ...ctx, ...joined }, changedCwd: true };
}

type SavedSubshellFrame = {
  kind: "subshell";
  ctx: CommandContext;
  listHasCd: boolean;
  inOrBranch: boolean;
};

type SavedCaseFrame = {
  kind: "case";
  phase: "word" | "in" | "pattern" | "body";
  hasLeadingParen: boolean;
  hasPatternToken: boolean;
  patternParenDepth: number;
  outerListHasCd: boolean;
  outerInOrBranch: boolean;
};

type ContextFrame = SavedSubshellFrame | SavedCaseFrame;

type ParseWalkState = {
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
function _topContextFrame(
  state: Readonly<ParseWalkState>,
): ContextFrame | undefined {
  return state.contextStack[state.contextStack.length - 1];
}

/** Extracts nested command substitutions embedded inside a consumed word. */
function _pushWordEmbeddedActions(
  word: Readonly<ShellWord>,
  state: ParseWalkState,
): void {
  word.embeddedCommands.forEach((script) => {
    state.actions.push(...state.ctx.parseNested(script, state.ctx));
  });
}

/** Closes the active `case` frame on `esac` without popping subshells. */
function _closeCaseFrame(state: ParseWalkState): void {
  const top = _topContextFrame(state);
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
  operator: string,
  frame: SavedCaseFrame,
  state: ParseWalkState,
): void {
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
  token: Readonly<ShellToken>,
  frame: SavedCaseFrame,
  state: ParseWalkState,
  index: number,
): number {
  if (token.kind === "word") {
    if (
      !token.word.hasQuote &&
      token.word.value === "esac" &&
      !frame.hasLeadingParen &&
      !frame.hasPatternToken
    ) {
      _closeCaseFrame(state);
      return index + 1;
    }
    _pushWordEmbeddedActions(token.word, state);
    frame.hasPatternToken = true;
    return index + 1;
  }
  _applyCasePatternOperator(token.value, frame, state);
  return index + 1;
}

/** Handles one token while inside a `case` header (`word`/`in`) or pattern. */
function _stepCaseToken(
  token: Readonly<ShellToken>,
  frame: SavedCaseFrame,
  state: ParseWalkState,
  index: number,
): number {
  if (frame.phase === "pattern") {
    return _stepCasePatternToken(token, frame, state, index);
  }
  if (frame.phase === "word") {
    if (token.kind === "word") {
      _pushWordEmbeddedActions(token.word, state);
      frame.phase = "in";
    }
    return index + 1;
  }
  if (token.kind === "word") {
    if (!token.word.hasQuote && token.word.value === "in") {
      frame.phase = "pattern";
    } else {
      _pushWordEmbeddedActions(token.word, state);
    }
  }
  return index + 1;
}

/** Applies separator operator effects onto directory-context tracking state. */
function _applyTrailingOperator(
  operator: string | undefined,
  state: ParseWalkState,
): void {
  if (operator === undefined) {
    return;
  }
  if (operator === ";;" || operator === ";&" || operator === ";;&") {
    const top = _topContextFrame(state);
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

/** Pushes or pops subshell context when encountering `(` or `)`. */
function _applySubshellParen(operator: string, state: ParseWalkState): void {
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
  const top = _topContextFrame(state);
  if (operator === ")" && top?.kind === "subshell") {
    state.contextStack.pop();
    state.ctx = top.ctx;
    state.listHasCd = top.listHasCd;
    state.inOrBranch = top.inOrBranch;
  }
}

/** Handles one simple command segment and updates walk state. */
function _consumeSimpleSegment(
  segment: Readonly<SegmentResult>,
  state: ParseWalkState,
): number {
  if (segment.words.length > 0 || segment.redirects.length > 0) {
    state.actions.push(
      ...extractSimpleCommandActions({
        words: segment.words,
        redirects: segment.redirects,
        ctx: state.ctx,
      }),
    );
    const cdUpdate = _applyDirectoryChange({
      words: segment.words,
      trailingOperator: segment.trailingOperator,
      previousOperator: state.previousOperator,
      isConditionalContext: state.controlDepth > 0 || state.inOrBranch,
      ctx: state.ctx,
    });
    state.ctx = cdUpdate.ctx;
    if (cdUpdate.changedCwd) {
      state.listHasCd = true;
    }
  }
  if (segment.trailingOperator === "(" || segment.trailingOperator === ")") {
    _applySubshellParen(segment.trailingOperator, state);
  } else {
    _applyTrailingOperator(segment.trailingOperator, state);
  }
  return segment.nextIndex;
}

/** Applies control-flow open/close keywords at command position. */
function _stepControlKeyword(word: string, state: ParseWalkState): boolean {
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
    _closeCaseFrame(state);
    return true;
  }
  if (_CONTROL_CLOSE_KEYWORDS.has(word)) {
    state.controlDepth = Math.max(0, state.controlDepth - 1);
    return true;
  }
  return false;
}

/** Processes one token-stream step inside `_parseScript`. */
function _stepScriptToken(
  tokens: readonly ShellToken[],
  index: number,
  state: ParseWalkState,
): number {
  const token = tokens[index];
  if (token === undefined) {
    return tokens.length;
  }
  const top = _topContextFrame(state);
  if (top?.kind === "case" && top.phase !== "body") {
    return _stepCaseToken(token, top, state, index);
  }
  if (token.kind === "word" && !token.word.hasQuote) {
    if (
      _COMMAND_SKIP_KEYWORDS.has(token.word.value) ||
      _stepControlKeyword(token.word.value, state)
    ) {
      return index + 1;
    }
  }
  if (token.kind === "operator" && token.value === "(") {
    _applySubshellParen("(", state);
    return index + 1;
  }
  if (token.kind === "operator" && token.value === ")") {
    _applySubshellParen(")", state);
    const postRedirects = _readPostGroupRedirects(tokens, index + 1);
    state.actions.push(
      ...extractRedirectActions(postRedirects.redirects, state.ctx),
    );
    return postRedirects.nextIndex;
  }
  if (token.kind === "operator" && _SEPARATOR_OPS.has(token.value)) {
    _applyTrailingOperator(token.value, state);
    return index + 1;
  }
  return _consumeSimpleSegment(_readSimpleSegment(tokens, index), state);
}

/** Parses one shell script with bounded recursion depth for substitutions. */
function _parseScript(
  command: string,
  initialCtx: Readonly<CommandContext>,
  depth: number,
): ShellAction[] {
  if (depth > _MAX_NESTED_DEPTH) {
    return [
      createUnresolvedAction(
        "nested shell",
        "Blocked shell command exceeding nested command analysis depth.",
      ),
    ];
  }
  const tokenized = tokenizeShell(command);
  if (!tokenized.ok) {
    return [createUnresolvedAction("shell syntax", tokenized.reason)];
  }
  const parseNested = (
    script: string,
    nestedCtx: Readonly<CommandContext>,
  ): ShellAction[] => {
    return _parseScript(script, nestedCtx, depth + 1);
  };
  const baseCtx: CommandContext = { ...initialCtx, parseNested };
  const state: ParseWalkState = {
    ctx: { ...baseCtx },
    contextStack: [],
    actions: [],
    baseCtx,
    controlDepth: 0,
    listHasCd: false,
    inOrBranch: false,
    previousOperator: undefined,
  };
  let index = 0;
  while (index < tokenized.tokens.length) {
    index = _stepScriptToken(tokenized.tokens, index, state);
  }
  tokenized.embeddedFromHeredocs.forEach((script) => {
    state.actions.push(...parseNested(script, state.ctx));
  });
  return state.actions;
}

/**
 * Parses a POSIX/bash shell command into ordered mutation and guarded Git
 * actions, ignoring quoted data, fd duplications, and `/dev/null` sinks while
 * marking unresolved risky targets or changed command contexts explicitly.
 */
export function parseShellActions(command: string): Action[] {
  const rootCtx: CommandContext = {
    hasUnresolvedCwd: false,
    parseNested: () => {
      return [];
    },
  };
  return _parseScript(command, rootCtx, 0);
}
