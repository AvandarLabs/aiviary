import { MAX_STARTED_COMMANDS } from "../buildCommandPolicy/buildCommandPolicy.constants.ts";
import { extractBuildRefusals } from "../buildCommandPolicy/buildRefusalRuleHelpers.ts";
import {
  iterateArgumentExpansions,
  iterateStdinTexts,
  NO_SCRIPT_INPUTS,
  redirectScriptInputs,
} from "../buildCommandPolicy/scriptInputHelpers.ts";
import { iterateStartedCommands } from "../buildCommandPolicy/startedCommandHelpers.ts";
import { extractGitActions } from "../extractGitActions/extractGitActions.ts";
import type { ShellAction, ShellWord } from "../safety.types.ts";
import { unwrapCommandPrefixes } from "../shellWrapperRuleHelpers/shellWrapperRuleHelpers.ts";
import {
  attachCommandContext,
  basenameToListedName,
  commandNameInContext,
  isDynamicWord,
  isWrapperCommandName,
  createBuildRefusalFromLabel,
  makeUnresolvedActionFromReason,
  unresolvedActionsToBuildRefusals,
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
  listFindExecCommands,
  listStdinScriptArguments,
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
  ctx: CommandContext;
  /** First words of the started commands that were already checked. */
  checkedHeads: Set<ShellWord>;
};

type DispatchCommandOptions = Omit<HeadActionOptions, "words"> & {
  name: string;
  rest: readonly ShellWord[];
};

const _SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
/** Commands that run a script in the shell itself. */
const _SOURCE_NAMES = new Set(["source", "."]);
/** Matches `twine==6` or `twine[x]==6`, which look like an assignment. */
const _PINNED_PACKAGE_PATTERN = /^\w+(?:\[[^\]]*\])?==/;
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

/** Checks whether the unwrapping stopped at its limit, before the command. */
function _isStillWrapped(
  options: Readonly<{ words: readonly ShellWord[]; ctx: CommandContext }>,
): boolean {
  const { words, ctx } = options;
  const word = words[0];
  if (word === undefined) {
    return false;
  }
  const name = commandNameInContext({ word, ctx });
  return word.isAssignment || isWrapperCommandName({ ...word, value: name });
}

/**
 * Strips wrapper prefixes such as `env` and `sudo` from command words. A build
 * refuses wrappers that the parser cannot follow to the command.
 */
function _unwrapCommand(
  options: Readonly<{ words: readonly ShellWord[]; ctx: CommandContext }>,
): ReturnType<typeof unwrapCommandPrefixes> {
  const { words, ctx } = options;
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
  const extra = unresolvedActionsToBuildRefusals({
    actions: unwrapped.extra,
    ctx,
  });
  if (ctx.policy === "build" && _isStillWrapped(unwrapped)) {
    const label = "a command behind too many wrappers";
    return {
      ...unwrapped,
      words: [],
      extra: [...extra, createBuildRefusalFromLabel({ label })],
    };
  }
  return { ...unwrapped, extra };
}

/** Finds the commands that `xargs`, `find`, or a package runner starts. */
function _findStartedCommands(
  options: Readonly<{
    name: string;
    rest: readonly ShellWord[];
    ctx: CommandContext;
  }>,
): { commands: Iterable<ShellWord[]>; extra: ShellAction[] } {
  const { name, rest, ctx } = options;
  if (name === "xargs") {
    const { words, extra } = findXargsCommand({ args: rest, ctx });
    return {
      commands: [words],
      extra: unresolvedActionsToBuildRefusals({ actions: extra, ctx }),
    };
  }
  const commands =
    name === "find"
      ? listFindExecCommands(rest)
      : iterateStartedCommands({ name, args: rest });
  return { commands, extra: [] };
}

/**
 * Extracts the actions of the commands that another one starts. Nested runners
 * can reach one command in many ways, so each is checked once. Otherwise the
 * work would double with every runner.
 */
function _extractStartedActions(
  options: Readonly<
    Omit<HeadActionOptions, "words"> & { commands: Iterable<ShellWord[]> }
  >,
): ShellAction[] {
  const { commands, ctx, checkedHeads } = options;
  const actions: ShellAction[] = [];
  for (const words of commands) {
    const head = words[0];
    if (head === undefined || checkedHeads.has(head)) {
      continue;
    }
    if (checkedHeads.size >= MAX_STARTED_COMMANDS) {
      const label = `a command that starts more than ${MAX_STARTED_COMMANDS} other commands`;
      return [...actions, createBuildRefusalFromLabel({ label })];
    }
    checkedHeads.add(head);
    const started = _PINNED_PACKAGE_PATTERN.test(head.value)
      ? { words, ctx, extra: [] }
      : _unwrapCommand({ words, ctx });
    actions.push(
      ...started.extra,
      ..._extractHeadActions({ ...started, checkedHeads }),
    );
  }
  return actions;
}

/** Checks whether an action is a refusal of the build policy. */
function _isBuildRefusal(action: Readonly<ShellAction>): boolean {
  return action.kind === "build-refused";
}

/**
 * Checks text that a script may run many times. It stops at the first refusal,
 * because collecting all of them could use up the memory.
 */
function _extractFirstRefusal<Item>(
  options: Readonly<{
    items: Iterable<Item>;
    extractActions: (item: Item) => ShellAction[];
  }>,
): ShellAction[] {
  for (const item of options.items) {
    const refusal = options.extractActions(item).find(_isBuildRefusal);
    if (refusal !== undefined) {
      return [refusal];
    }
  }
  return [];
}

/** Refuses what a script that a shell reads from stdin must not run. */
function _extractStdinScriptRefusals(
  options: Readonly<Omit<DispatchCommandOptions, "checkedHeads">>,
): ShellAction[] {
  const { name, rest, ctx } = options;
  const isScriptRunner = _SHELL_NAMES.has(name) || _SOURCE_NAMES.has(name);
  const argumentList = isScriptRunner
    ? listStdinScriptArguments(rest)
    : undefined;
  if (argumentList === undefined) {
    return [];
  }
  const inputs = { ...NO_SCRIPT_INPUTS, argumentLists: [argumentList] };
  return _extractFirstRefusal({
    items: iterateStdinTexts(ctx),
    extractActions: (script) => {
      return ctx.parseNested(script, { ...ctx, inputs });
    },
  });
}

/**
 * Refuses what a build must not run: the command itself, a command that it
 * starts, and a script that a shell reads from stdin.
 */
function _extractBuildPolicyActions(
  options: Readonly<DispatchCommandOptions>,
): ShellAction[] {
  const { rest, ctx, checkedHeads } = options;
  const name = basenameToListedName(options.name);
  const { commands, extra } = _findStartedCommands({ name, rest, ctx });
  return [
    ...extractBuildRefusals({ name, args: rest, ctx }),
    ...extra,
    ..._extractStartedActions({ commands, ctx, checkedHeads }),
    ..._extractStdinScriptRefusals({ name, rest, ctx }),
  ].filter(_isBuildRefusal);
}

/**
 * Refuses what a command runs through `$@` or `$1`, for all known arguments.
 */
function _extractArgumentRefusals(
  options: Readonly<{ words: readonly ShellWord[]; ctx: CommandContext }>,
): ShellAction[] {
  return _extractFirstRefusal({
    items: iterateArgumentExpansions(options),
    extractActions: (command) => {
      return _extractStartedActions({
        commands: [command],
        ctx: options.ctx,
        checkedHeads: new Set(),
      });
    },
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
  const { words, ctx, checkedHeads } = options;
  const head = words[0];
  if (head === undefined) {
    return [];
  }
  // The parser drops the keyword `time`, so its options can come first.
  const isTimeOption = ctx.policy === "build" && head.value.startsWith("-");
  const command = {
    name: isTimeOption ? "time" : commandNameInContext({ word: head, ctx }),
    rest: isTimeOption ? words : words.slice(1),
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
  const substitutionCtx = { ...ctx, hasCompleteInputs: true };
  const wordEmbedded = words.flatMap((word) => {
    return word.embeddedCommands.flatMap((script) => {
      return ctx.parseNested(script, substitutionCtx);
    });
  });
  const redirectEmbedded = redirects.flatMap((redirect) => {
    return (redirect.target?.embeddedCommands ?? []).flatMap((script) => {
      return ctx.parseNested(script, substitutionCtx);
    });
  });
  const inputs =
    ctx.inputs && redirectScriptInputs({ redirects, inputs: ctx.inputs });
  const commandCtx = { ...ctx, inputs };
  const unwrapped = _unwrapCommand({ words, ctx: commandCtx });
  return [
    ...wordEmbedded,
    ...redirectEmbedded,
    ...unwrapped.extra,
    ...extractRedirectActions({ redirects, ctx }),
    ..._extractHeadActions({ ...unwrapped, checkedHeads: new Set() }),
    ..._extractArgumentRefusals({ words, ctx: commandCtx }),
  ];
}
