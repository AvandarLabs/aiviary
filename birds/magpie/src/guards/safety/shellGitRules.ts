import type { ShellAction, ShellWord } from "./safety.types.ts";
import {
  applyChdirOption,
  attachCommandContext,
  createUnresolvedAction,
  isDynamicWord,
} from "./shellWrapperRules.ts";
import type { CommandContext } from "./shellWrapperRules.ts";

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

const _GIT_PUSH_VALUE_FLAGS = new Set([
  "-o",
  "--push-option",
  "--repo",
  "--receive-pack",
  "--exec",
]);

/** Applies one Git global value flag (`-C`, `--git-dir`, `--work-tree`, etc.). */
function _applyGitGlobalValueFlag(
  options: Readonly<{
    flagName: string;
    eqIdx: number;
    word: ShellWord;
    nextWord: ShellWord | undefined;
    index: number;
    ctx: CommandContext;
  }>,
): { handled: boolean; nextIndex: number; ctx: CommandContext } {
  const { flagName, eqIdx, word, nextWord, index, ctx } = options;
  const valueWord = eqIdx === -1 ? nextWord : word;
  const valText = eqIdx === -1 ? valueWord?.value : word.value.slice(eqIdx + 1);
  const nextCtx =
    flagName === "-C"
      ? applyChdirOption({
          ctx,
          valueWord,
          valText,
          preserveTilde: eqIdx === -1,
        })
      : flagName === "--git-dir" || flagName === "--work-tree"
        ? { ...ctx, hasUnresolvedCwd: true }
        : ctx;
  return {
    handled: true,
    nextIndex: index + (eqIdx === -1 ? 2 : 1),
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
  const eqIdx = word.value.indexOf("=");
  const flagName = eqIdx === -1 ? word.value : word.value.slice(0, eqIdx);
  if (
    _GIT_GLOBAL_BOOL_FLAGS.has(flagName) ||
    flagName.startsWith("--list-cmds")
  ) {
    return { handled: true, nextIndex: index + 1, ctx };
  }
  if (_GIT_GLOBAL_VALUE_FLAGS.has(flagName)) {
    return _applyGitGlobalValueFlag({
      flagName,
      eqIdx,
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
          valText: word.value.slice(2),
          preserveTilde: false,
        })
      : ctx;
    return { handled: true, nextIndex: index + 1, ctx: nextCtx };
  }
  return { handled: false, nextIndex: index, ctx };
}

/** Parses `git` global options before the subcommand. */
function _parseGitGlobalOptions(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): {
  subcommand?: ShellWord;
  subArgs: ShellWord[];
  ctx: CommandContext;
  error?: ShellAction;
} {
  let index = 0;
  let nextCtx: CommandContext = { ...ctx };
  while (index < args.length) {
    const word = args[index];
    if (word === undefined) {
      break;
    }
    if (!word.value.startsWith("-") || word.value === "-") {
      return { subcommand: word, subArgs: args.slice(index + 1), ctx: nextCtx };
    }
    const step = _stepGitGlobalOption({
      word,
      nextWord: args[index + 1],
      index,
      ctx: nextCtx,
    });
    if (!step.handled) {
      const hasGuardedSub = args.slice(index + 1).some((w) => {
        return w.value === "reset" || w.value === "clean" || w.value === "push";
      });
      return hasGuardedSub
        ? {
            subArgs: [],
            ctx: nextCtx,
            error: createUnresolvedAction(
              "git",
              "Blocked git with unrecognized global option.",
            ),
          }
        : { subArgs: [], ctx: nextCtx };
    }
    nextCtx = step.ctx;
    index = step.nextIndex;
  }
  return { subArgs: [], ctx: nextCtx };
}

/** Classifies `git reset` for `--hard` or unresolved flags. */
function _extractGitReset(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  const dashIdx = args.findIndex((word) => {
    return word.value === "--";
  });
  const optionArgs = dashIdx === -1 ? args : args.slice(0, dashIdx);
  const isHard = optionArgs.some((word) => {
    return word.value === "--hard";
  });
  const hasDynamicFlag = optionArgs.some((word) => {
    return (
      isDynamicWord(word) &&
      (word.value.startsWith("-") || word.value.startsWith("$"))
    );
  });
  if (hasDynamicFlag && !isHard) {
    return [
      createUnresolvedAction(
        "git reset",
        "Blocked git reset with unresolved option.",
      ),
    ];
  }
  if (!isHard) {
    return [];
  }
  return [
    attachCommandContext(
      {
        kind: "git-reset-hard",
        label: "git reset --hard",
        destructive: true,
        alwaysConfirm: true,
      },
      ctx,
    ),
  ];
}

/** Checks whether a short option cluster contains `target` before `stop`. */
function _hasShortFlagBefore(
  flag: string,
  target: string,
  stop: string,
): boolean {
  if (flag.startsWith("--") || !flag.startsWith("-")) {
    return false;
  }
  const chars = flag.slice(1);
  const stopIdx = chars.indexOf(stop);
  return (stopIdx === -1 ? chars : chars.slice(0, stopIdx)).includes(target);
}

/** Parses `git clean` flags and path operands. */
function _parseGitCleanArgs(args: readonly ShellWord[]): {
  isForced: boolean;
  hasDynamicFlag: boolean;
  pathOperands: ShellWord[];
} {
  let index = 0;
  let isForced = false;
  let hasDynamicFlag = false;
  let afterDoubleDash = false;
  const pathOperands: ShellWord[] = [];
  while (index < args.length) {
    const word = args[index];
    if (word === undefined) {
      break;
    }
    if (!afterDoubleDash && word.value === "--") {
      afterDoubleDash = true;
      index += 1;
      continue;
    }
    const isFlagLike =
      !afterDoubleDash &&
      (word.value.startsWith("-") ||
        (isDynamicWord(word) && word.value.startsWith("$")));
    if (!isFlagLike) {
      pathOperands.push(word);
      index += 1;
      continue;
    }
    if (isDynamicWord(word)) {
      hasDynamicFlag = true;
    } else if (word.value === "-e" || word.value === "--exclude") {
      index += 2;
      continue;
    } else if (
      word.value === "--force" ||
      _hasShortFlagBefore(word.value, "f", "e")
    ) {
      isForced = true;
    }
    index += 1;
  }
  return { isForced, hasDynamicFlag, pathOperands };
}

/** Builds a guarded delete action for one `git clean` path operand. */
function _buildGitCleanPathAction(
  op: ShellWord,
  ctx: Readonly<CommandContext>,
): ShellAction {
  if (isDynamicWord(op)) {
    return createUnresolvedAction(
      "forced git clean",
      "Blocked git clean with unresolved path.",
    );
  }
  return attachCommandContext(
    {
      kind: "delete-recursive",
      label: "forced git clean target",
      target: op.value,
      targetUnquotedTilde: op.hasLeadingUnquotedTilde,
      destructive: true,
      alwaysConfirm: false,
    },
    ctx,
  );
}

/** Classifies `git clean` for forced (`-f`/`--force`) or unresolved flags. */
function _extractGitClean(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  const { isForced, hasDynamicFlag, pathOperands } = _parseGitCleanArgs(args);
  if (hasDynamicFlag && !isForced) {
    return [
      createUnresolvedAction(
        "git clean",
        "Blocked git clean with unresolved option.",
      ),
    ];
  }
  if (!isForced) {
    return [];
  }
  const pathActions = pathOperands.map((op) => {
    return _buildGitCleanPathAction(op, ctx);
  });
  return [
    attachCommandContext(
      {
        kind: "git-clean-force",
        label: "forced git clean",
        destructive: true,
        alwaysConfirm: true,
      },
      ctx,
    ),
    ...pathActions,
  ];
}

/** Checks whether a `git push` flag explicitly enables force or lease push. */
function _isGitPushForceFlag(flag: string): boolean {
  return (
    flag === "--force" ||
    flag === "--force-with-lease" ||
    flag.startsWith("--force-with-lease=") ||
    flag === "--force-if-includes" ||
    _hasShortFlagBefore(flag, "f", "o")
  );
}

/** Parses `git push` options and positional arguments. */
function _parseGitPushArgs(args: readonly ShellWord[]): {
  isForce: boolean;
  hasDynamicFlag: boolean;
  positionals: ShellWord[];
} {
  let index = 0;
  let afterDoubleDash = false;
  let isForce = false;
  let hasDynamicFlag = false;
  const positionals: ShellWord[] = [];
  while (index < args.length) {
    const word = args[index];
    if (word === undefined) {
      break;
    }
    if (!afterDoubleDash && word.value === "--") {
      afterDoubleDash = true;
      index += 1;
      continue;
    }
    if (afterDoubleDash || !word.value.startsWith("-") || word.value === "-") {
      positionals.push(word);
      index += 1;
      continue;
    }
    if (isDynamicWord(word)) {
      hasDynamicFlag = true;
    } else if (_GIT_PUSH_VALUE_FLAGS.has(word.value)) {
      index += 2;
      continue;
    } else if (_isGitPushForceFlag(word.value)) {
      isForce = true;
    }
    index += 1;
  }
  return { isForce, hasDynamicFlag, positionals };
}

/** Classifies `git push` for `-f`, `--force`, leases, and `+` refspecs. */
function _extractGitPush(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  const { isForce, hasDynamicFlag, positionals } = _parseGitPushArgs(args);
  const hasPlusRefspec = positionals.some((word) => {
    return !word.hasExpansion && word.value.startsWith("+");
  });
  if (hasDynamicFlag || positionals.some(isDynamicWord)) {
    return [
      createUnresolvedAction(
        "git push",
        "Blocked git push with unresolved flags or refspec.",
      ),
    ];
  }
  if (!isForce && !hasPlusRefspec) {
    return [];
  }
  const summary =
    positionals.length > 0
      ? positionals
          .map((w) => {
            return w.value;
          })
          .join(" ")
      : "default remote";
  return [
    attachCommandContext(
      {
        kind: "git-force-push",
        label: "git force push",
        target: summary,
        destructive: true,
        alwaysConfirm: true,
      },
      ctx,
    ),
  ];
}

/** Extracts guarded `git reset --hard`, forced `git clean`, and force `git push`. */
export function extractGitActions(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  const parsed = _parseGitGlobalOptions(args, ctx);
  if (parsed.error !== undefined) {
    return [parsed.error];
  }
  const sub = parsed.subcommand;
  if (sub === undefined) {
    return [];
  }
  if (isDynamicWord(sub)) {
    return [
      createUnresolvedAction("git", "Blocked git with unresolved subcommand."),
    ];
  }
  if (sub.value === "reset") {
    return _extractGitReset(parsed.subArgs, parsed.ctx);
  }
  if (sub.value === "clean") {
    return _extractGitClean(parsed.subArgs, parsed.ctx);
  }
  if (sub.value === "push") {
    return _extractGitPush(parsed.subArgs, parsed.ctx);
  }
  return [];
}
