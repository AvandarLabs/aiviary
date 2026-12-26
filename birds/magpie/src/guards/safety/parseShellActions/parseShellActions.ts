import { MAX_FOLLOWED_CHARACTERS } from "../buildCommandPolicy/buildCommandPolicy.constants.ts";
import {
  createScriptInputs,
  NO_SCRIPT_INPUTS,
} from "../buildCommandPolicy/scriptInputHelpers.ts";
import type { Action, ShellAction, ShellWord } from "../safety.types.ts";
import {
  extractRedirectActions,
  extractSimpleCommandActions,
  type ParsedRedirect,
} from "../shellCommandRuleHelpers/shellCommandRuleHelpers.ts";
import {
  createBuildRefusalFromLabel,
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

type TokenizedScript = Extract<ReturnType<typeof tokenizeShell>, { ok: true }>;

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

/** Lists the scripts of the substitutions in words, redirects, and heredocs. */
function _listSubstitutions(
  options: Readonly<{
    segments: readonly SegmentResult[];
    embeddedFromHeredocs: readonly string[];
  }>,
): string[] {
  const inWords = options.segments.flatMap(({ words, redirects }) => {
    const targets = redirects.flatMap(({ target }) => {
      return target === undefined ? [] : [target];
    });
    return [...words, ...targets].flatMap((word) => {
      return word.embeddedCommands;
    });
  });
  return [...inWords, ...options.embeddedFromHeredocs];
}

/** Lists the simple commands of a script and of the substitutions in it. */
function _listScriptSegments(
  options: Readonly<{ script: TokenizedScript; ctx: CommandContext }>,
): SegmentResult[] {
  const { script, ctx } = options;
  const { tokens, embeddedFromHeredocs } = script;
  const segments: SegmentResult[] = [];
  let index = 0;
  while (index < tokens.length) {
    const segment = _readSimpleSegment({ tokens, startIndex: index });
    segments.push(segment);
    index = segment.nextIndex;
  }
  const nestedSegments = _listSubstitutions({
    segments,
    embeddedFromHeredocs,
  }).flatMap((command) => {
    const tokenized = _tokenizeScript({ command, initialCtx: ctx });
    return tokenized.ok ? _listScriptSegments({ script: tokenized, ctx }) : [];
  });
  return [...segments, ...nestedSegments];
}

/**
 * Adds what the commands of a script may get, under the `build` policy. That
 * includes its substitutions, so they are not searched again on their own.
 */
function _addScriptInputs(
  options: Readonly<{ script: TokenizedScript; ctx: CommandContext }>,
): CommandContext {
  const { script, ctx } = options;
  if (ctx.policy !== "build" || ctx.hasCompleteInputs === true) {
    return { ...ctx, hasCompleteInputs: false };
  }
  const inputs = createScriptInputs({
    segments: _listScriptSegments({ script, ctx }),
    inputs: ctx.inputs ?? NO_SCRIPT_INPUTS,
  });
  return { ...ctx, inputs };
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
 * Checks for a keyword that can come before a command. Ordinary launches take
 * `function` for a command, because their results must not change.
 */
function _isSkippedKeyword(
  options: Readonly<{ word: string; ctx: CommandContext }>,
): boolean {
  const { word, ctx } = options;
  return (
    _COMMAND_SKIP_KEYWORDS.has(word) ||
    (ctx.policy === "build" && word === "function")
  );
}

/**
 * Finds where the text after a keyword goes on. The build policy also skips the
 * name in `function NAME`, `coproc NAME {`, and `for NAME do`, which has no
 * separator before the `do`. Ordinary launches do not, because their results
 * must not change.
 */
function _findIndexAfterKeyword(
  options: Readonly<{
    tokens: readonly ShellToken[];
    index: number;
    ctx: CommandContext;
  }>,
): number {
  const { tokens, index, ctx } = options;
  if (ctx.policy !== "build") {
    return index + 1;
  }
  const [keyword, name, nextWord] = tokens
    .slice(index, index + 3)
    .map((token) => {
      return token.kind === "word" ? token.word.raw : undefined;
    });
  const isNamedCommand =
    keyword === "function" || (keyword === "coproc" && nextWord === "{");
  const isLoopWithoutList =
    (keyword === "for" || keyword === "select") && nextWord === "do";
  if (name === undefined || !(isNamedCommand || isLoopWithoutList)) {
    return index + 1;
  }
  return isNamedCommand ? index + 2 : index + 3;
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
      _isSkippedKeyword({ word: token.word.value, ctx: state.ctx }) ||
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
  const baseCtx: CommandContext = {
    ..._addScriptInputs({ script: tokenized, ctx: initialCtx }),
    parseNested,
  };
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
    const ctx = { ...state.ctx, hasCompleteInputs: true };
    state.actions.push(...parseNested(script, ctx));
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
  const followBudget =
    options.policy === "build"
      ? { remainingCharacters: MAX_FOLLOWED_CHARACTERS }
      : undefined;
  const rootCtx: CommandContext = {
    hasUnresolvedCwd: false,
    policy: options.policy,
    followBudget,
    parseNested: () => {
      return [];
    },
  };
  const actions = _parseScript({ command, initialCtx: rootCtx, depth: 0 });
  if (followBudget === undefined || followBudget.remainingCharacters >= 0) {
    return actions;
  }
  const label = "a command that runs the same text too many times";
  return [...actions, createBuildRefusalFromLabel({ label })];
}
