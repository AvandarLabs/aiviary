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
  trailingOp: string | undefined;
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
        trailingOp: token.value,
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
  return { words, redirects, trailingOp: undefined, nextIndex: index };
}

/** Consumes consecutive redirects appearing immediately after `)` in a subshell. */
function _readPostGroupRedirects(
  tokens: readonly ShellToken[],
  startIndex: number,
): { redirects: ParsedRedirect[]; nextIndex: number } {
  const redirects: ParsedRedirect[] = [];
  let index = startIndex;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token?.kind === "operator" && _REDIRECT_OPS.has(token.value)) {
      const targetTok = tokens[index + 1];
      const target = targetTok?.kind === "word" ? targetTok.word : undefined;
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
  const head = words[0];
  if (head === undefined) {
    return [];
  }
  const headName = posix.basename(head.value);
  if (headName === "builtin") {
    const rest = words.slice(1);
    return rest[0]?.value === "--" ? rest.slice(1) : rest;
  }
  if (headName === "command") {
    let idx = 1;
    while (idx < words.length) {
      const val = words[idx]?.value ?? "";
      if (val === "-v" || val === "-V") {
        return [];
      }
      if (val === "--") {
        return words.slice(idx + 1);
      }
      if (!val.startsWith("-")) {
        break;
      }
      idx += 1;
    }
    return words.slice(idx);
  }
  return [...words];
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

/** Updates working directory context after a `cd`, `pushd`, or `popd` command. */
function _applyDirectoryChange(
  options: Readonly<{
    words: readonly ShellWord[];
    trailingOp: string | undefined;
    prevOp: string | undefined;
    isConditionalContext: boolean;
    ctx: Readonly<CommandContext>;
  }>,
): { ctx: CommandContext; changedCwd: boolean } {
  const { trailingOp, prevOp, isConditionalContext, ctx } = options;
  const effectiveWords = _unwrapDirBuiltinWords(options.words);
  const head = effectiveWords[0];
  if (head === undefined) {
    return { ctx: { ...ctx }, changedCwd: false };
  }
  const cmdName = posix.basename(head.value);
  if (cmdName === "pushd" || cmdName === "popd") {
    return { ctx: { ...ctx, hasUnresolvedCwd: true }, changedCwd: true };
  }
  if (cmdName !== "cd") {
    return { ctx: { ...ctx }, changedCwd: false };
  }
  const target = _findStaticCdTarget(effectiveWords);
  const isPipeline = prevOp === "|" || prevOp === "|&";
  if (
    target === undefined ||
    isConditionalContext ||
    isPipeline ||
    trailingOp !== "&&"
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
  ctx: CommandContext;
  listHasCd: boolean;
  inOrBranch: boolean;
};

type ParseWalkState = {
  ctx: CommandContext;
  contextStack: SavedSubshellFrame[];
  actions: ShellAction[];
  baseCtx: CommandContext;
  controlDepth: number;
  listHasCd: boolean;
  inOrBranch: boolean;
  prevOp: string | undefined;
};

/** Applies separator operator effects onto directory-context tracking state. */
function _applyTrailingOperator(
  op: string | undefined,
  state: ParseWalkState,
): void {
  if (op === undefined) {
    return;
  }
  if (op === "||") {
    if (state.listHasCd) {
      state.ctx = { ...state.ctx, hasUnresolvedCwd: true };
    }
    state.inOrBranch = true;
    state.prevOp = op;
    return;
  }
  if (_LIST_BOUNDARY_OPS.has(op)) {
    if (state.listHasCd) {
      state.ctx = { ...state.ctx, hasUnresolvedCwd: true };
    }
    state.listHasCd = false;
    state.inOrBranch = false;
    state.prevOp = op;
    return;
  }
  state.prevOp = op;
}

/** Pushes or pops subshell context when encountering `(` or `)`. */
function _applySubshellParen(op: string, state: ParseWalkState): void {
  if (op === "(") {
    state.contextStack.push({
      ctx: { ...state.ctx },
      listHasCd: state.listHasCd,
      inOrBranch: state.inOrBranch,
    });
    state.listHasCd = false;
    state.inOrBranch = false;
    state.prevOp = undefined;
    return;
  }
  if (op === ")" && state.contextStack.length > 0) {
    const popped = state.contextStack.pop();
    if (popped !== undefined) {
      state.ctx = popped.ctx;
      state.listHasCd = popped.listHasCd;
      state.inOrBranch = popped.inOrBranch;
    }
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
      trailingOp: segment.trailingOp,
      prevOp: state.prevOp,
      isConditionalContext: state.controlDepth > 0 || state.inOrBranch,
      ctx: state.ctx,
    });
    state.ctx = cdUpdate.ctx;
    if (cdUpdate.changedCwd) {
      state.listHasCd = true;
    }
  }
  if (segment.trailingOp === "(" || segment.trailingOp === ")") {
    _applySubshellParen(segment.trailingOp, state);
  } else {
    _applyTrailingOperator(segment.trailingOp, state);
  }
  return segment.nextIndex;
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
  if (token.kind === "word" && !token.word.hasQuote) {
    if (_CONTROL_OPEN_KEYWORDS.has(token.word.value)) {
      state.controlDepth += 1;
      return index + 1;
    }
    if (_CONTROL_CLOSE_KEYWORDS.has(token.word.value)) {
      state.controlDepth = Math.max(0, state.controlDepth - 1);
      return index + 1;
    }
  }
  if (token.kind === "operator" && token.value === "(") {
    _applySubshellParen("(", state);
    return index + 1;
  }
  if (token.kind === "operator" && token.value === ")") {
    _applySubshellParen(")", state);
    const post = _readPostGroupRedirects(tokens, index + 1);
    state.actions.push(...extractRedirectActions(post.redirects, state.ctx));
    return post.nextIndex;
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
    prevOp: undefined,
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
