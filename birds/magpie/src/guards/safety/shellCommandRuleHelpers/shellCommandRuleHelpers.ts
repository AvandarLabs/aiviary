import {
  extractBuildRefusals,
  listStartedCommands,
} from "../buildCommandPolicy/buildRefusalRuleHelpers.ts";
import { extractGitActions } from "../extractGitActions/extractGitActions.ts";
import type { ShellAction, ShellWord } from "../safety.types.ts";
import { unwrapCommandPrefixes } from "../shellWrapperRuleHelpers/shellWrapperRuleHelpers.ts";
import {
  attachCommandContext,
  basenameToListedName,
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
  isShellReadingStdin,
  listFindExecCommands,
} from "./nestedCommandRuleHelpers.ts";
import { extractTransferActions } from "./transferCommandRuleHelpers.ts";
import {
  extractXargsActions,
  findXargsCommand,
} from "./xargsCommandRuleHelpers.ts";

/** One parsed shell redirect attached to a simple or compound command. */
export type ParsedRedirect = {
  operator: string;
  fd?: string;
  target?: ShellWord;
};

type HeadActionOptions = {
  words: readonly ShellWord[];
  redirects: readonly ParsedRedirect[];
  ctx: CommandContext;
  /** First words of the started commands that were already checked. */
  checkedHeads: Set<ShellWord>;
};

type DispatchCommandOptions = Omit<HeadActionOptions, "words"> & {
  name: string;
  rest: readonly ShellWord[];
};

const _SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** Matches `twine==6`, which `uvx` runs but which looks like an assignment. */
const _PINNED_PACKAGE_PATTERN = /^\w+==/;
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

/** Strips wrapper prefixes such as `env` and `sudo` from command words. */
function _unwrapCommand(
  options: Readonly<{ words: readonly ShellWord[]; ctx: CommandContext }>,
): ReturnType<typeof unwrapCommandPrefixes> {
  return unwrapCommandPrefixes({
    words: options.words,
    initialCtx: options.ctx,
    onSudoEdit: (targets, nextCtx) => {
      return extractWriteTargets({
        label: "sudo -e",
        operands: targets,
        ctx: nextCtx,
      });
    },
  });
}

/** Lists the heredoc and here-string text that a command gets on stdin. */
function _listStdinTexts(redirects: readonly ParsedRedirect[]): string[] {
  return redirects.flatMap(({ operator, fd = "0", target }) => {
    const text = operator === "<<<" ? target?.value : target?.heredocBody;
    return text === undefined || fd !== "0" ? [] : [text];
  });
}

/**
 * Extracts the actions of a command that another one starts. Nested runners can
 * reach one command in many ways, so it is checked once. Otherwise the work
 * would double with every runner.
 */
function _extractStartedActions(
  options: Readonly<HeadActionOptions>,
): ShellAction[] {
  const { words, redirects, ctx, checkedHeads } = options;
  const head = words[0];
  if (head === undefined || checkedHeads.has(head)) {
    return [];
  }
  checkedHeads.add(head);
  const started = _PINNED_PACKAGE_PATTERN.test(head.value)
    ? { words, ctx, extra: [] }
    : _unwrapCommand({ words, ctx });
  return [
    ...started.extra,
    ..._extractHeadActions({ ...started, redirects, checkedHeads }),
  ];
}

/**
 * Refuses what a build must not run: the command itself, a command that it
 * starts, and a script that a shell reads from stdin.
 */
function _extractBuildPolicyActions(
  options: Readonly<DispatchCommandOptions>,
): ShellAction[] {
  const { rest, redirects, ctx, checkedHeads } = options;
  const name = basenameToListedName(options.name);
  const xargs =
    name === "xargs" ? findXargsCommand({ args: rest, ctx }) : undefined;
  const startedCommands = [
    ...(xargs === undefined ? [] : [xargs.words]),
    ...(name === "find" ? listFindExecCommands(rest) : []),
    ...listStartedCommands({ name, args: rest }),
  ];
  const stdinScripts =
    _SHELL_NAMES.has(name) && isShellReadingStdin(rest)
      ? _listStdinTexts(redirects)
      : [];
  return [
    ...extractBuildRefusals({ name, args: rest, ctx }),
    ...(xargs?.extra ?? []),
    ...startedCommands.flatMap((words) => {
      return _extractStartedActions({ words, redirects, ctx, checkedHeads });
    }),
    ...stdinScripts.flatMap((script) => {
      return ctx.parseNested(script, ctx);
    }),
  ].filter((action) => {
    return action.kind === "build-refused";
  });
}

/** Dispatches a single unwrapped command name to its mutation extractor. */
function _dispatchCommand(
  options: Readonly<DispatchCommandOptions>,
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

/** Extracts the actions of an unwrapped command from its first word. */
function _extractHeadActions(
  options: Readonly<HeadActionOptions>,
): ShellAction[] {
  const { words, redirects, ctx, checkedHeads } = options;
  const head = words[0];
  if (head === undefined) {
    return [];
  }
  const name = commandBasename(head);
  const command = {
    name,
    rest: words.slice(1),
    redirects,
    ctx,
    checkedHeads,
  };
  return [
    ...(ctx.policy === "build" ? _extractBuildPolicyActions(command) : []),
    ..._dispatchCommand(command),
  ];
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
  const unwrapped = _unwrapCommand({ words, ctx });
  return [
    ...wordEmbedded,
    ...redirectEmbedded,
    ...unwrapped.extra,
    ...extractRedirectActions({ redirects, ctx }),
    ..._extractHeadActions({
      ...unwrapped,
      redirects,
      checkedHeads: new Set(),
    }),
  ];
}
