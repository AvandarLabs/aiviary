import type { ShellAction, ShellWord } from "../safety.types.ts";
import {
  applyChdirOption,
  makeUnresolvedActionFromReason,
  type CommandContext,
} from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";

const _GIT_GLOBAL_BOOL_FLAGS = new Set([
  "--bare",
  "--no-pager",
  "-p",
  "--paginate",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
  "--no-lazy-fetch",
  "--no-advice",
  "-h",
  "--help",
  "-v",
  "--version",
  "--html-path",
  "--man-path",
  "--info-path",
  "--exec-path",
]);

const _GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--config-env",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--attr-source",
]);

/** Parsed global `git` flags and remaining subcommand arguments. */
export type ParsedGitGlobalOptions = {
  subcommand?: ShellWord;
  subcommandArgs: ShellWord[];
  ctx: CommandContext;
  error?: ShellAction;
};

type ApplyGitGlobalValueOptions = {
  flagName: string;
  equalsIndex: number;
  word: ShellWord;
  nextWord: ShellWord | undefined;
  index: number;
  ctx: CommandContext;
};

/** Applies one Git global value flag (`-C`, `--git-dir`, `--work-tree`). */
function _applyGitGlobalValueFlag(
  options: Readonly<ApplyGitGlobalValueOptions>,
): { handled: boolean; nextIndex: number; ctx: CommandContext } {
  const { flagName, equalsIndex, word, nextWord, index, ctx } = options;
  const valueWord = equalsIndex === -1 ? nextWord : word;
  const valueText =
    equalsIndex === -1 ? valueWord?.value : word.value.slice(equalsIndex + 1);
  const nextCtx =
    flagName === "-C"
      ? applyChdirOption({
          ctx,
          valueWord,
          valueText,
          preserveTilde: equalsIndex === -1,
        })
      : flagName === "--git-dir" || flagName === "--work-tree"
        ? { ...ctx, hasUnresolvedCwd: true }
        : ctx;
  return {
    handled: true,
    nextIndex: index + (equalsIndex === -1 ? 2 : 1),
    ctx: nextCtx,
  };
}

/** Processes one Git global flag before the subcommand. */
function _stepGitGlobalOption(
  options: Readonly<{
    word: ShellWord;
    nextWord: ShellWord | undefined;
    index: number;
    ctx: CommandContext;
  }>,
): { handled: boolean; nextIndex: number; ctx: CommandContext } {
  const { word, nextWord, index, ctx } = options;
  const equalsIndex = word.value.indexOf("=");
  const flagName =
    equalsIndex === -1 ? word.value : word.value.slice(0, equalsIndex);
  // `-P` is `--no-pager`. Ordinary launches do not know it, because their
  // results must not change.
  const isBuildFlag = ctx.policy === "build" && word.value === "-P";
  if (
    isBuildFlag ||
    _GIT_GLOBAL_BOOL_FLAGS.has(flagName) ||
    flagName.startsWith("--list-cmds")
  ) {
    return { handled: true, nextIndex: index + 1, ctx };
  }
  if (_GIT_GLOBAL_VALUE_FLAGS.has(flagName)) {
    return _applyGitGlobalValueFlag({
      flagName,
      equalsIndex,
      word,
      nextWord,
      index,
      ctx,
    });
  }
  if (/^-[Cc].+/.test(word.value)) {
    const nextCtx = word.value.startsWith("-C")
      ? applyChdirOption({
          ctx,
          valueWord: word,
          valueText: word.value.slice(2),
          preserveTilde: false,
        })
      : ctx;
    return { handled: true, nextIndex: index + 1, ctx: nextCtx };
  }
  return { handled: false, nextIndex: index, ctx };
}

/** Blocks unrecognized git global options when a guarded subcommand follows. */
function _handleUnknownGitGlobalOption(
  options: Readonly<{
    remainingArgs: readonly ShellWord[];
    ctx: CommandContext;
  }>,
): ParsedGitGlobalOptions {
  const hasGuardedSub = options.remainingArgs.some((candidate) => {
    return (
      candidate.value === "reset" ||
      candidate.value === "clean" ||
      candidate.value === "push"
    );
  });
  return hasGuardedSub
    ? {
        subcommandArgs: [],
        ctx: options.ctx,
        error: makeUnresolvedActionFromReason({
          label: "git",
          reason: "Blocked git with unrecognized global option.",
        }),
      }
    : { subcommandArgs: [], ctx: options.ctx };
}

/** Recursively scans `git` global options starting at `index`. */
function _scanGitGlobalOptionsAt(
  options: Readonly<{
    args: readonly ShellWord[];
    index: number;
    ctx: CommandContext;
  }>,
): ParsedGitGlobalOptions {
  const { args, index, ctx } = options;
  const word = args[index];
  if (word === undefined) {
    return { subcommandArgs: [], ctx };
  }
  if (!word.value.startsWith("-") || word.value === "-") {
    return {
      subcommand: word,
      subcommandArgs: args.slice(index + 1),
      ctx,
    };
  }
  const step = _stepGitGlobalOption({
    word,
    nextWord: args[index + 1],
    index,
    ctx,
  });
  if (!step.handled) {
    return _handleUnknownGitGlobalOption({
      remainingArgs: args.slice(index + 1),
      ctx,
    });
  }
  return _scanGitGlobalOptionsAt({
    args,
    index: step.nextIndex,
    ctx: step.ctx,
  });
}

/**
 * Parses `git` global options before the subcommand.
 *
 * Called by `extractGitActions`.
 */
export function parseGitGlobalOptions(
  options: Readonly<{ args: readonly ShellWord[]; ctx: CommandContext }>,
): ParsedGitGlobalOptions {
  return _scanGitGlobalOptionsAt({
    args: options.args,
    index: 0,
    ctx: { ...options.ctx },
  });
}

/**
 * Checks whether a short option cluster contains `target` before `stop`.
 *
 * Called by `extractGitActions` and `gitPushRuleHelpers`.
 */
export function hasShortFlagBefore(
  options: Readonly<{ flag: string; target: string; stop: string }>,
): boolean {
  const { flag, target, stop } = options;
  if (flag.startsWith("--") || !flag.startsWith("-")) {
    return false;
  }
  const chars = flag.slice(1);
  const stopIndex = chars.indexOf(stop);
  return (stopIndex === -1 ? chars : chars.slice(0, stopIndex)).includes(
    target,
  );
}
