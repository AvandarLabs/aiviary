import { extractGitActions } from "../extractGitActions/extractGitActions.ts";
import type { ShellAction, ShellWord } from "../safety.types.ts";
import { unwrapCommandPrefixes } from "../shellWrapperRuleHelpers/shellWrapperRuleHelpers.ts";
import {
  attachCommandContext,
  commandBasename,
  isDynamicWord,
  makeUnresolvedActionFromReason,
  type CommandContext,
} from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";
import {
  extractDeleteActions,
  extractSimpleWriteCmd,
  extractWriteTargets,
} from "./fsCommandRuleHelpers.ts";
import {
  extractFindActions,
  extractNestedShellCommand,
} from "./nestedCommandRuleHelpers.ts";
import { extractTransferActions } from "./transferCommandRuleHelpers.ts";
import { extractXargsActions } from "./xargsCommandRuleHelpers.ts";

/** One parsed shell redirect attached to a simple or compound command. */
export type ParsedRedirect = {
  operator: string;
  fd?: string;
  target?: ShellWord;
};

const _SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const _OUTPUT_REDIRECT_OPS = new Set([">", ">|", ">>", "&>", "&>>", "<>"]);

/** Checks whether a parsed redirect writes to a non-fd output file target. */
function _isOutputFileRedirect(redirect: Readonly<ParsedRedirect>): boolean {
  const { operator, fd, target } = redirect;
  if (operator === ">&") {
    const isFdDup =
      fd !== undefined ||
      (target !== undefined &&
        !target.hasExpansion &&
        /^(?:\d+|-|\d+-)$/.test(target.value));
    return !isFdDup;
  }
  return _OUTPUT_REDIRECT_OPS.has(operator);
}

/**
 * Extracts actions from output redirects, ignoring fd dups and `/dev/null`.
 *
 * Called by `extractSimpleCommandActions` and `parseShellActions`.
 */
export function extractRedirectActions(
  options: Readonly<{
    redirects: readonly ParsedRedirect[];
    ctx: CommandContext;
  }>,
): ShellAction[] {
  return options.redirects.flatMap((redirect): ShellAction[] => {
    if (!_isOutputFileRedirect(redirect)) {
      return [];
    }
    const { target } = redirect;
    if (target === undefined || isDynamicWord(target)) {
      return [
        makeUnresolvedActionFromReason({
          label: "output redirect",
          reason: "Blocked output redirect with unresolved target.",
        }),
      ];
    }
    if (target.value === "/dev/null") {
      return [];
    }
    return [
      attachCommandContext({
        action: {
          kind: "redirect",
          label: "output redirect",
          target: target.value,
          targetUnquotedTilde: target.hasLeadingUnquotedTilde,
          destructive: false,
          alwaysConfirm: false,
        },
        ctx: options.ctx,
      }),
    ];
  });
}

/** Dispatches a single unwrapped command name to its mutation extractor. */
function _dispatchCommand(
  options: Readonly<{
    name: string;
    rest: readonly ShellWord[];
    ctx: CommandContext;
  }>,
): ShellAction[] {
  const { name, rest, ctx } = options;
  if (name === "rm" || name === "rmdir" || name === "unlink") {
    return extractDeleteActions({ name, args: rest, ctx });
  }
  if (name === "mv" || name === "cp") {
    return extractTransferActions({ name, args: rest, ctx });
  }
  if (name === "tee" || name === "touch" || name === "mkdir") {
    return extractSimpleWriteCmd({ name, args: rest, ctx });
  }
  if (name === "git") {
    return extractGitActions({ args: rest, ctx });
  }
  if (name === "find") {
    return extractFindActions({ args: rest, ctx });
  }
  if (name === "xargs") {
    return extractXargsActions({ args: rest, ctx });
  }
  if (name === "eval" || _SHELL_NAMES.has(name)) {
    return extractNestedShellCommand({ name, args: rest, ctx });
  }
  if (name === "sudoedit") {
    return extractWriteTargets({ label: "sudoedit", operands: rest, ctx });
  }
  return [];
}

/**
 * Extracts ordered mutation and risky actions from one simple command.
 *
 * Called by `parseShellActions` for each parsed command segment.
 */
export function extractSimpleCommandActions(
  options: Readonly<{
    words: readonly ShellWord[];
    redirects: readonly ParsedRedirect[];
    ctx: CommandContext;
  }>,
): ShellAction[] {
  const { words, redirects, ctx } = options;
  const wordEmbedded = words.flatMap((word) => {
    return word.embeddedCommands.flatMap((script) => {
      return ctx.parseNested(script, ctx);
    });
  });
  const redirectEmbedded = redirects.flatMap((redirect) => {
    return (redirect.target?.embeddedCommands ?? []).flatMap((script) => {
      return ctx.parseNested(script, ctx);
    });
  });
  const unwrapped = unwrapCommandPrefixes({
    words,
    initialCtx: ctx,
    onSudoEdit: (targets, nextCtx) => {
      return extractWriteTargets({
        label: "sudo -e",
        operands: targets,
        ctx: nextCtx,
      });
    },
  });
  const redirectActions = extractRedirectActions({ redirects, ctx });
  const head = unwrapped.words[0];
  const commandActions =
    head === undefined
      ? []
      : _dispatchCommand({
          name: commandBasename(head),
          rest: unwrapped.words.slice(1),
          ctx: unwrapped.ctx,
        });
  return [
    ...wordEmbedded,
    ...redirectEmbedded,
    ...unwrapped.extra,
    ...redirectActions,
    ...commandActions,
  ];
}
