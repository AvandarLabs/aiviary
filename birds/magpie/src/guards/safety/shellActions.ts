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

const _COMMAND_SKIP_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "while",
  "until",
  "do",
  "done",
  "esac",
  "!",
  "time",
  "coproc",
  "{",
  "}",
]);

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
    if (words.length === 0 && _COMMAND_SKIP_KEYWORDS.has(token.word.value)) {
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

/** Updates working directory context after a `cd`, `pushd`, or `popd` command. */
function _applyDirectoryChange(
  options: Readonly<{
    words: readonly ShellWord[];
    trailingOp: string | undefined;
    ctx: Readonly<CommandContext>;
  }>,
): CommandContext {
  const { words, trailingOp, ctx } = options;
  const head = words[0];
  if (head === undefined) {
    return { ...ctx };
  }
  const cmdName = posix.basename(head.value);
  if (cmdName === "pushd" || cmdName === "popd") {
    return { ...ctx, hasUnresolvedCwd: true };
  }
  if (cmdName !== "cd") {
    return { ...ctx };
  }
  const operands = words.slice(1).filter((word) => {
    return word.value !== "--" && word.value !== "-L" && word.value !== "-P";
  });
  const target = operands[0];
  const isDynamic =
    target === undefined ||
    target.value === "-" ||
    target.hasExpansion ||
    target.hasGlob ||
    target.hasUnresolvedTilde;
  if (isDynamic || trailingOp !== "&&") {
    return { ...ctx, hasUnresolvedCwd: true };
  }
  const joined = joinCwdOverride({
    parentCwd: ctx.cwdOverride,
    parentUnquotedTilde: ctx.cwdOverrideUnquotedTilde ?? false,
    nextCwd: target.value,
    nextUnquotedTilde: target.hasLeadingUnquotedTilde,
  });
  return { ...ctx, ...joined };
}

type ParseWalkState = {
  ctx: CommandContext;
  contextStack: CommandContext[];
  actions: ShellAction[];
  baseCtx: CommandContext;
};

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
  if (token.kind === "operator" && token.value === "(") {
    state.contextStack.push({ ...state.ctx });
    return index + 1;
  }
  if (token.kind === "operator" && token.value === ")") {
    state.ctx = state.contextStack.pop() ?? { ...state.baseCtx };
    const post = _readPostGroupRedirects(tokens, index + 1);
    state.actions.push(...extractRedirectActions(post.redirects, state.ctx));
    return post.nextIndex;
  }
  if (token.kind === "operator" && _SEPARATOR_OPS.has(token.value)) {
    return index + 1;
  }
  const segment = _readSimpleSegment(tokens, index);
  if (segment.words.length > 0 || segment.redirects.length > 0) {
    state.actions.push(
      ...extractSimpleCommandActions({
        words: segment.words,
        redirects: segment.redirects,
        ctx: state.ctx,
      }),
    );
    state.ctx = _applyDirectoryChange({
      words: segment.words,
      trailingOp: segment.trailingOp,
      ctx: state.ctx,
    });
  }
  if (segment.trailingOp === "(") {
    state.contextStack.push({ ...state.ctx });
  } else if (segment.trailingOp === ")") {
    state.ctx = state.contextStack.pop() ?? { ...state.baseCtx };
  }
  return segment.nextIndex;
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
