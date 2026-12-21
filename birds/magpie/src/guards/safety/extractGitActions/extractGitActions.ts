import type { ShellAction, ShellWord } from "../safety.types.ts";
import {
  attachCommandContext,
  isDynamicWord,
  makeUnresolvedActionFromReason,
  type CommandContext,
} from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";
import {
  hasShortFlagBefore,
  parseGitGlobalOptions,
} from "./gitGlobalOptionHelpers.ts";
import { extractGitPush } from "./gitPushRuleHelpers.ts";

/** Classifies `git reset` for `--hard` or unresolved flags. */
function _extractGitReset(
  options: Readonly<{ args: readonly ShellWord[]; ctx: CommandContext }>,
): ShellAction[] {
  const { args, ctx } = options;
  const doubleDashIndex = args.findIndex((word) => {
    return word.value === "--";
  });
  const optionArgs =
    doubleDashIndex === -1 ? args : args.slice(0, doubleDashIndex);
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
      makeUnresolvedActionFromReason({
        label: "git reset",
        reason: "Blocked git reset with unresolved option.",
      }),
    ];
  }
  if (!isHard) {
    return [];
  }
  return [
    attachCommandContext({
      action: {
        kind: "git-reset-hard",
        label: "git reset --hard",
        destructive: true,
        alwaysConfirm: true,
      },
      ctx,
    }),
  ];
}

type ParsedGitCleanArgs = {
  isForced: boolean;
  hasDynamicFlag: boolean;
  pathOperands: ShellWord[];
};

/** Recursively scans `git clean` flags and path operands. */
function _scanGitCleanArgsAt(
  options: Readonly<{
    args: readonly ShellWord[];
    index: number;
    afterDoubleDash: boolean;
    state: ParsedGitCleanArgs;
  }>,
): ParsedGitCleanArgs {
  const { args, index, afterDoubleDash, state } = options;
  const word = args[index];
  if (word === undefined) {
    return state;
  }
  if (!afterDoubleDash && word.value === "--") {
    return _scanGitCleanArgsAt({
      args,
      index: index + 1,
      afterDoubleDash: true,
      state,
    });
  }
  const isFlagLike =
    !afterDoubleDash &&
    (word.value.startsWith("-") ||
      (isDynamicWord(word) && word.value.startsWith("$")));
  if (!isFlagLike) {
    return _scanGitCleanArgsAt({
      args,
      index: index + 1,
      afterDoubleDash,
      state: { ...state, pathOperands: [...state.pathOperands, word] },
    });
  }
  if (isDynamicWord(word)) {
    return _scanGitCleanArgsAt({
      args,
      index: index + 1,
      afterDoubleDash,
      state: { ...state, hasDynamicFlag: true },
    });
  }
  if (word.value === "-e" || word.value === "--exclude") {
    return _scanGitCleanArgsAt({
      args,
      index: index + 2,
      afterDoubleDash,
      state,
    });
  }
  const isForceFlag =
    word.value === "--force" ||
    hasShortFlagBefore({ flag: word.value, target: "f", stop: "e" });
  return _scanGitCleanArgsAt({
    args,
    index: index + 1,
    afterDoubleDash,
    state: { ...state, isForced: state.isForced || isForceFlag },
  });
}

/** Builds a guarded delete action for one `git clean` path operand. */
function _buildGitCleanPathAction(
  options: Readonly<{ operand: ShellWord; ctx: CommandContext }>,
): ShellAction {
  const { operand, ctx } = options;
  if (isDynamicWord(operand)) {
    return makeUnresolvedActionFromReason({
      label: "forced git clean",
      reason: "Blocked git clean with unresolved path.",
    });
  }
  return attachCommandContext({
    action: {
      kind: "delete-recursive",
      label: "forced git clean target",
      target: operand.value,
      targetUnquotedTilde: operand.hasLeadingUnquotedTilde,
      destructive: true,
      alwaysConfirm: false,
    },
    ctx,
  });
}

/** Classifies `git clean` for forced (`-f`/`--force`) or unresolved flags. */
function _extractGitClean(
  options: Readonly<{ args: readonly ShellWord[]; ctx: CommandContext }>,
): ShellAction[] {
  const { args, ctx } = options;
  const { isForced, hasDynamicFlag, pathOperands } = _scanGitCleanArgsAt({
    args,
    index: 0,
    afterDoubleDash: false,
    state: { isForced: false, hasDynamicFlag: false, pathOperands: [] },
  });
  if (hasDynamicFlag && !isForced) {
    return [
      makeUnresolvedActionFromReason({
        label: "git clean",
        reason: "Blocked git clean with unresolved option.",
      }),
    ];
  }
  if (!isForced) {
    return [];
  }
  const pathActions = pathOperands.map((operand) => {
    return _buildGitCleanPathAction({ operand, ctx });
  });
  return [
    attachCommandContext({
      action: {
        kind: "git-clean-force",
        label: "forced git clean",
        destructive: true,
        alwaysConfirm: true,
      },
      ctx,
    }),
    ...pathActions,
  ];
}

/**
 * Extracts `git reset --hard`, forced `git clean`, and force `git push`
 * actions from a `git` invocation's arguments.
 *
 * Called by `shellCommandRuleHelpers` when dispatching `git` commands.
 */
export function extractGitActions(
  options: Readonly<{ args: readonly ShellWord[]; ctx: CommandContext }>,
): ShellAction[] {
  const parsed = parseGitGlobalOptions(options);
  if (parsed.error !== undefined) {
    return [parsed.error];
  }
  const subcommand = parsed.subcommand;
  if (subcommand === undefined) {
    return [];
  }
  if (isDynamicWord(subcommand)) {
    return [
      makeUnresolvedActionFromReason({
        label: "git",
        reason: "Blocked git with unresolved subcommand.",
      }),
    ];
  }
  if (subcommand.value === "reset") {
    return _extractGitReset({ args: parsed.subcommandArgs, ctx: parsed.ctx });
  }
  if (subcommand.value === "clean") {
    return _extractGitClean({ args: parsed.subcommandArgs, ctx: parsed.ctx });
  }
  if (subcommand.value === "push") {
    return extractGitPush({ args: parsed.subcommandArgs, ctx: parsed.ctx });
  }
  return [];
}
