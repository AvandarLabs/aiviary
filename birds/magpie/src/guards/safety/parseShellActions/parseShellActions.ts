import type { Action, ShellAction, ShellWord } from "../safety.types.ts";
import {
  extractRedirectActions,
  extractSimpleCommandActions,
  type ParsedRedirect,
} from "../shellCommandRuleHelpers/shellCommandRuleHelpers.ts";
import {
  makeUnresolvedActionFromReason,
  unresolvedActionsToBuildRefusals,
  type CommandContext,
} from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";
import { tokenizeShell } from "../tokenizeShell/tokenizeShell.ts";
import type { ShellToken } from "../tokenizeShell/tokenizeShell.types.ts";
import {
  applySubshellParen,
  applyTrailingOperator,
  stepCaseToken,
  stepControlKeyword,
  topContextFrame,
  type ParseWalkState,
} from "./caseFrameHelpers.ts";
import { applyDirectoryChange } from "./directoryContextHelpers.ts";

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
  options: Readonly<{ tokens: readonly ShellToken[]; startIndex: number }>,
): SegmentResult {
  const { tokens, startIndex } = options;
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
  options: Readonly<{ tokens: readonly ShellToken[]; startIndex: number }>,
): { redirects: ParsedRedirect[]; nextIndex: number } {
  const { tokens, startIndex } = options;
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

/** Handles one simple command segment and updates walk state. */
function _consumeSimpleSegment(
  options: Readonly<{ segment: SegmentResult; state: ParseWalkState }>,
): number {
  const { segment, state } = options;
  if (segment.words.length > 0 || segment.redirects.length > 0) {
    state.actions.push(
      ...extractSimpleCommandActions({
        words: segment.words,
        redirects: segment.redirects,
        ctx: state.ctx,
      }),
    );
    const cdUpdate = applyDirectoryChange({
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
    applySubshellParen({ operator: segment.trailingOperator, state });
  } else {
    applyTrailingOperator({ operator: segment.trailingOperator, state });
  }
  return segment.nextIndex;
}

/**
 * Finds where the text after a keyword goes on. `for NAME do` needs no separator
 * before the `do`, so the build policy skips to the command after it. Ordinary
 * launches do not, because their results must not change.
 */
function _findIndexAfterKeyword(
  options: Readonly<{
    tokens: readonly ShellToken[];
    index: number;
    ctx: CommandContext;
  }>,
): number {
  const { tokens, index, ctx } = options;
  const [keyword, name, doWord] = tokens
    .slice(index, index + 3)
    .map((token) => {
      return token.kind === "word" ? token.word.raw : undefined;
    });
  const isLoopWithoutList =
    (keyword === "for" || keyword === "select") &&
    name !== undefined &&
    doWord === "do";
  return ctx.policy === "build" && isLoopWithoutList ? index + 3 : index + 1;
}

/** Processes one token-stream step inside `_parseScript`. */
function _stepScriptToken(
  options: Readonly<{
    tokens: readonly ShellToken[];
    index: number;
    state: ParseWalkState;
  }>,
): number {
  const { tokens, index, state } = options;
  const token = tokens[index];
  if (token === undefined) {
    return tokens.length;
  }
  const top = topContextFrame(state);
  if (top?.kind === "case" && top.phase !== "body") {
    return stepCaseToken({ token, frame: top, state, index });
  }
  if (token.kind === "word" && !token.word.hasQuote) {
    if (
      _COMMAND_SKIP_KEYWORDS.has(token.word.value) ||
      stepControlKeyword({ word: token.word.value, state })
    ) {
      return _findIndexAfterKeyword({ tokens, index, ctx: state.ctx });
    }
  }
  if (token.kind === "operator" && token.value === "(") {
    applySubshellParen({ operator: "(", state });
    return index + 1;
  }
  if (token.kind === "operator" && token.value === ")") {
    applySubshellParen({ operator: ")", state });
    const postRedirects = _readPostGroupRedirects({
      tokens,
      startIndex: index + 1,
    });
    state.actions.push(
      ...extractRedirectActions({
        redirects: postRedirects.redirects,
        ctx: state.ctx,
      }),
    );
    return postRedirects.nextIndex;
  }
  if (token.kind === "operator" && _SEPARATOR_OPS.has(token.value)) {
    applyTrailingOperator({ operator: token.value, state });
    return index + 1;
  }
  return _consumeSimpleSegment({
    segment: _readSimpleSegment({ tokens, startIndex: index }),
    state,
  });
}

/**
 * Tokenizes a script. Under the build policy it drops the empty words that the
 * lexer leaves where a backslash continues a line, so that they cannot hide a
 * command. Ordinary launches keep them, because their results must not change.
 */
function _tokenizeScript(
  options: Readonly<{ command: string; initialCtx: CommandContext }>,
): ReturnType<typeof tokenizeShell> {
  const tokenized = tokenizeShell(options.command);
  if (!tokenized.ok || options.initialCtx.policy !== "build") {
    return tokenized;
  }
  const tokens = tokenized.tokens.filter((token) => {
    return token.kind === "operator" || token.word.raw !== "";
  });
  return { ...tokenized, tokens };
}

/** Builds the action for a script that the parser cannot read to its end. */
function _createUnreadableScriptActions(
  options: Readonly<{ label: string; reason: string; ctx: CommandContext }>,
): ShellAction[] {
  const { label, reason, ctx } = options;
  return unresolvedActionsToBuildRefusals({
    actions: [makeUnresolvedActionFromReason({ label, reason })],
    ctx,
  });
}

/** Parses one shell script with bounded recursion depth for substitutions. */
function _parseScript(
  options: Readonly<{
    command: string;
    initialCtx: CommandContext;
    depth: number;
  }>,
): ShellAction[] {
  const { command, initialCtx, depth } = options;
  if (depth > _MAX_NESTED_DEPTH) {
    return _createUnreadableScriptActions({
      label: "nested shell",
      reason: "Blocked shell command exceeding nested command analysis depth.",
      ctx: initialCtx,
    });
  }
  const tokenized = _tokenizeScript({ command, initialCtx });
  if (!tokenized.ok) {
    return _createUnreadableScriptActions({
      label: "shell syntax",
      reason: tokenized.reason,
      ctx: initialCtx,
    });
  }
  const parseNested = (
    script: string,
    nestedCtx: Readonly<CommandContext>,
  ): ShellAction[] => {
    return _parseScript({
      command: script,
      initialCtx: nestedCtx,
      depth: depth + 1,
    });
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
    index = _stepScriptToken({ tokens: tokenized.tokens, index, state });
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
 *
 * With the `build` policy it also returns a `build-refused` action for each
 * Git write, code host client, and publishing command.
 *
 * Called by `bashAuthorizeHelpers` when classifying `bash` tool calls, and by
 * `buildCommandPolicy` with the `build` policy.
 */
export function parseShellActions(
  command: string,
  options: Readonly<{ policy?: "build" }> = {},
): Action[] {
  const rootCtx: CommandContext = {
    hasUnresolvedCwd: false,
    policy: options.policy,
    parseNested: () => {
      return [];
    },
  };
  return _parseScript({ command, initialCtx: rootCtx, depth: 0 });
}
