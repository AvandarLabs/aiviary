import type { ShellAction, ShellWord } from "../safety.types.ts";
import { tokenizeShell } from "../tokenizeShell/tokenizeShell.ts";
import type { ShellToken } from "../tokenizeShell/tokenizeShell.types.ts";
import {
  applyChdirOption,
  applyGitEnvAssignment,
  isDynamicWord,
  isWrapperAssignment,
  makeUnresolvedActionFromReason,
  recordUnrecognizedWrapperOption,
  skipTrailingAssignments,
  type CommandContext,
} from "./wrapperContextHelpers.ts";

const _ENV_BOOL_FLAGS = new Set([
  "-i",
  "--ignore-environment",
  "-0",
  "--null",
  "-v",
  "--debug",
  "-",
]);

const _ENV_VALUE_FLAGS = new Set([
  "-u",
  "--unset",
  "-C",
  "--chdir",
  "-P",
  "-S",
  "--split-string",
  "--argv0",
]);

const _ENV_SHORT_BOOL = new Set(["i", "0", "v"]);
const _ENV_SHORT_VALUE = new Set(["u", "C", "P", "S"]);

type EnvSplitStringInput = {
  valueWord: ShellWord | undefined;
  valueText: string | undefined;
};

type EnvOptionStep = {
  handled: boolean;
  nextIndex: number;
  ctx: CommandContext;
  splitString?: EnvSplitStringInput;
};

type ApplyEnvValueFlagOptions = {
  isChdir: boolean;
  isSplitString: boolean;
  valueWord: ShellWord | undefined;
  valueText: string | undefined;
  preserveTilde: boolean;
  nextIndex: number;
  ctx: CommandContext;
};

type StepWrapperOptionOptions = {
  word: ShellWord;
  nextWord: ShellWord | undefined;
  index: number;
  ctx: CommandContext;
};

/** Applies one `env` value option (`-C`/`--chdir`, `-S`/`--split-string`). */
function _applyEnvValueFlag(
  options: Readonly<ApplyEnvValueFlagOptions>,
): EnvOptionStep {
  const { isChdir, isSplitString, valueWord, valueText, preserveTilde } =
    options;
  if (isChdir) {
    return {
      handled: true,
      nextIndex: options.nextIndex,
      ctx: applyChdirOption({
        ctx: options.ctx,
        valueWord,
        valueText,
        preserveTilde,
      }),
    };
  }
  if (isSplitString) {
    return {
      handled: true,
      nextIndex: options.nextIndex,
      ctx: options.ctx,
      splitString: { valueWord, valueText },
    };
  }
  return { handled: true, nextIndex: options.nextIndex, ctx: options.ctx };
}

/** Parses a clustered short `env` flag token such as `-iS` or `-S"cmd"`. */
function _parseEnvShortCluster(
  options: Readonly<StepWrapperOptionOptions>,
): EnvOptionStep {
  const { word, nextWord, index, ctx } = options;
  const chars = word.value.slice(1);
  let charIndex = 0;
  while (charIndex < chars.length) {
    const flagChar = chars[charIndex] ?? "";
    if (_ENV_SHORT_BOOL.has(flagChar)) {
      charIndex += 1;
      continue;
    }
    if (!_ENV_SHORT_VALUE.has(flagChar)) {
      return { handled: false, nextIndex: index, ctx };
    }
    const attached = chars.slice(charIndex + 1);
    const hasAttached = attached.length > 0;
    return _applyEnvValueFlag({
      isChdir: flagChar === "C",
      isSplitString: flagChar === "S",
      valueWord: hasAttached ? word : nextWord,
      valueText: hasAttached ? attached : nextWord?.value,
      preserveTilde: !hasAttached,
      nextIndex: index + (hasAttached ? 1 : 2),
      ctx,
    });
  }
  return { handled: true, nextIndex: index + 1, ctx };
}

/** Processes one `env` flag token, updating index, context, and `-S`. */
function _stepEnvOption(
  options: Readonly<StepWrapperOptionOptions>,
): EnvOptionStep {
  const { word, nextWord, index, ctx } = options;
  if (_ENV_BOOL_FLAGS.has(word.value)) {
    return { handled: true, nextIndex: index + 1, ctx };
  }
  if (!word.value.startsWith("--") && word.value.length > 1) {
    return _parseEnvShortCluster({ word, nextWord, index, ctx });
  }
  const equalsIndex = word.value.indexOf("=");
  const flagName =
    equalsIndex === -1 ? word.value : word.value.slice(0, equalsIndex);
  if (_ENV_VALUE_FLAGS.has(flagName)) {
    return _applyEnvValueFlag({
      isChdir: flagName === "--chdir",
      isSplitString: flagName === "--split-string",
      valueWord: equalsIndex === -1 ? nextWord : word,
      valueText:
        equalsIndex === -1
          ? nextWord?.value
          : word.value.slice(equalsIndex + 1),
      preserveTilde: equalsIndex === -1,
      nextIndex: index + (equalsIndex === -1 ? 2 : 1),
      ctx,
    });
  }
  const isSignalFlag =
    flagName.startsWith("--block-signal") ||
    flagName.startsWith("--default-signal") ||
    flagName.startsWith("--ignore-signal");
  return isSignalFlag
    ? { handled: true, nextIndex: index + 1, ctx }
    : { handled: false, nextIndex: index, ctx };
}

/** Extracts split words and nested commands from tokenized `env -S`. */
function _collectEnvSplitWords(
  options: Readonly<{ tokens: readonly ShellToken[]; ctx: CommandContext }>,
): { splitWords: ShellWord[]; nestedActions: ShellAction[] } {
  const wordTokens = options.tokens.filter((token) => {
    return token.kind === "word";
  });
  const nestedActions = wordTokens.flatMap((token) => {
    return token.word.embeddedCommands.flatMap((script) => {
      return options.ctx.parseNested(script, options.ctx);
    });
  });
  return {
    splitWords: wordTokens.map((token) => {
      return token.word;
    }),
    nestedActions,
  };
}

/** Validates raw `env -S` split-string text before tokenizing it. */
function _validateEnvSplitText(
  options: Readonly<{
    splitString: EnvSplitStringInput;
    splitCount: number;
    extra: ShellAction[];
  }>,
): string | undefined {
  const { splitString, splitCount, extra } = options;
  if (splitCount > 8) {
    extra.push(
      makeUnresolvedActionFromReason({
        label: "env -S",
        reason: "Blocked deeply nested env -S.",
      }),
    );
    return undefined;
  }
  if (
    splitString.valueWord === undefined ||
    isDynamicWord(splitString.valueWord) ||
    splitString.valueText === undefined ||
    /\\[_s#cftnrv$]/.test(splitString.valueText)
  ) {
    extra.push(
      makeUnresolvedActionFromReason({
        label: "env -S",
        reason: "Blocked env -S with unresolved command.",
      }),
    );
    return undefined;
  }
  return splitString.valueText;
}

/** Records nested actions when an `env -S` string contains shell operators. */
function _handleCompoundEnvSplit(
  options: Readonly<{
    valueText: string;
    remaining: readonly ShellWord[];
    ctx: CommandContext;
    extra: ShellAction[];
  }>,
): void {
  const { valueText, remaining, ctx, extra } = options;
  extra.push(...ctx.parseNested(valueText, ctx));
  if (remaining.length > 0) {
    extra.push(
      makeUnresolvedActionFromReason({
        label: "env -S",
        reason:
          "Blocked env -S with trailing arguments after compound command.",
      }),
    );
  }
}

type ExpandEnvSplitStringOptions = {
  splitString: EnvSplitStringInput;
  splitCount: number;
  remaining: readonly ShellWord[];
  ctx: CommandContext;
  extra: ShellAction[];
};

/** Expands an `env -S` / `--split-string` value into queued words/actions. */
function _expandEnvSplitString(
  options: Readonly<ExpandEnvSplitStringOptions>,
): { ok: true; nextQueue: ShellWord[] } | { ok: false } {
  const { splitString, splitCount, remaining, ctx, extra } = options;
  const valueText = _validateEnvSplitText({ splitString, splitCount, extra });
  if (valueText === undefined) {
    return { ok: false };
  }
  const tokenized = tokenizeShell(valueText);
  if (!tokenized.ok) {
    extra.push(
      makeUnresolvedActionFromReason({
        label: "env -S",
        reason: `Blocked env -S: ${tokenized.reason}`,
      }),
    );
    return { ok: false };
  }
  const hasOnlyWords =
    tokenized.embeddedFromHeredocs.length === 0 &&
    tokenized.tokens.every((token) => {
      return token.kind === "word";
    });
  if (!hasOnlyWords) {
    _handleCompoundEnvSplit({ valueText, remaining, ctx, extra });
    return { ok: false };
  }
  const collected = _collectEnvSplitWords({ tokens: tokenized.tokens, ctx });
  extra.push(...collected.nestedActions);
  return { ok: true, nextQueue: [...collected.splitWords, ...remaining] };
}

type EnvLoopState = {
  queue: ShellWord[];
  index: number;
  splitCount: number;
  ctx: CommandContext;
  extra: ShellAction[];
};

/** Advances `unwrapEnv` by one option token, returning `true` to continue. */
function _advanceEnvOption(
  options: Readonly<{ word: ShellWord; state: EnvLoopState }>,
): boolean {
  const { word, state } = options;
  const step = _stepEnvOption({
    word,
    nextWord: state.queue[state.index + 1],
    index: state.index,
    ctx: state.ctx,
  });
  if (!step.handled) {
    recordUnrecognizedWrapperOption({
      wrapper: "env",
      remaining: state.queue.slice(state.index + 1),
      ctx: state.ctx,
      extra: state.extra,
    });
    return false;
  }
  state.ctx = step.ctx;
  if (step.splitString === undefined) {
    state.index = step.nextIndex;
    return true;
  }
  state.splitCount += 1;
  const expanded = _expandEnvSplitString({
    splitString: step.splitString,
    splitCount: state.splitCount,
    remaining: state.queue.slice(step.nextIndex),
    ctx: state.ctx,
    extra: state.extra,
  });
  if (!expanded.ok) {
    return false;
  }
  state.queue = expanded.nextQueue;
  state.index = 0;
  return true;
}

/**
 * Checks whether `env` reads an operand as an assignment. It accepts any name,
 * as in `a.b=1`, but only the `build` policy looks beyond plain names.
 */
function _isEnvAssignment(
  options: Readonly<{ word: ShellWord; ctx: CommandContext }>,
): boolean {
  const { word, ctx } = options;
  return (
    isWrapperAssignment(word) ||
    (ctx.policy === "build" && word.value.includes("="))
  );
}

/**
 * Unwraps `env` wrapper options and assignments, updating cwd context.
 *
 * Called by `unwrapCommandPrefixes` when the leading executable is `env`.
 */
export function unwrapEnv(
  options: Readonly<{ args: readonly ShellWord[]; ctx: CommandContext }>,
): { rest: ShellWord[]; ctx: CommandContext; extra: ShellAction[] } {
  const state: EnvLoopState = {
    queue: [...options.args],
    index: 0,
    splitCount: 0,
    ctx: { ...options.ctx },
    extra: [],
  };
  while (state.index < state.queue.length) {
    const word = state.queue[state.index];
    if (word === undefined || word.value === "--") {
      state.index += word?.value === "--" ? 1 : 0;
      break;
    }
    if (isWrapperAssignment(word)) {
      state.ctx = applyGitEnvAssignment({ word, ctx: state.ctx });
      state.index += 1;
      continue;
    }
    if (!word.value.startsWith("-")) {
      break;
    }
    if (!_advanceEnvOption({ word, state })) {
      return { rest: [], ctx: state.ctx, extra: state.extra };
    }
  }
  const skipped = skipTrailingAssignments({
    args: state.queue,
    startIndex: state.index,
    ctx: state.ctx,
    isAssignment: _isEnvAssignment,
  });
  return { rest: skipped.rest, ctx: skipped.ctx, extra: state.extra };
}
