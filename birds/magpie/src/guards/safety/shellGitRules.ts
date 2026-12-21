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
  "--receive-pack",
  "--exec",
  "--recurse-submodules",
]);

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

type StepGitGlobalOptionOptions = {
  word: ShellWord;
  nextWord: ShellWord | undefined;
  index: number;
  ctx: CommandContext;
};

/** Processes one Git global flag before the subcommand. */
function _stepGitGlobalOption(options: Readonly<StepGitGlobalOptionOptions>): {
  handled: boolean;
  nextIndex: number;
  ctx: CommandContext;
} {
  const { word, nextWord, index, ctx } = options;
  const equalsIndex = word.value.indexOf("=");
  const flagName =
    equalsIndex === -1 ? word.value : word.value.slice(0, equalsIndex);
  if (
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

type ParsedGitGlobalOptions = {
  subcommand?: ShellWord;
  subcommandArgs: ShellWord[];
  ctx: CommandContext;
  error?: ShellAction;
};

/** Blocks unrecognized git global options when a guarded subcommand follows. */
function _handleUnknownGitGlobalOption(
  remainingArgs: readonly ShellWord[],
  ctx: CommandContext,
): ParsedGitGlobalOptions {
  const hasGuardedSub = remainingArgs.some((candidate) => {
    return (
      candidate.value === "reset" ||
      candidate.value === "clean" ||
      candidate.value === "push"
    );
  });
  return hasGuardedSub
    ? {
        subcommandArgs: [],
        ctx,
        error: createUnresolvedAction(
          "git",
          "Blocked git with unrecognized global option.",
        ),
      }
    : { subcommandArgs: [], ctx };
}

/** Parses `git` global options before the subcommand. */
function _parseGitGlobalOptions(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ParsedGitGlobalOptions {
  let index = 0;
  let nextCtx: CommandContext = { ...ctx };
  while (index < args.length) {
    const word = args[index];
    if (word === undefined) {
      break;
    }
    if (!word.value.startsWith("-") || word.value === "-") {
      return {
        subcommand: word,
        subcommandArgs: args.slice(index + 1),
        ctx: nextCtx,
      };
    }
    const step = _stepGitGlobalOption({
      word,
      nextWord: args[index + 1],
      index,
      ctx: nextCtx,
    });
    if (!step.handled) {
      return _handleUnknownGitGlobalOption(args.slice(index + 1), nextCtx);
    }
    nextCtx = step.ctx;
    index = step.nextIndex;
  }
  return { subcommandArgs: [], ctx: nextCtx };
}

/** Classifies `git reset` for `--hard` or unresolved flags. */
function _extractGitReset(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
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
  const stopIndex = chars.indexOf(stop);
  return (stopIndex === -1 ? chars : chars.slice(0, stopIndex)).includes(
    target,
  );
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
  operand: ShellWord,
  ctx: Readonly<CommandContext>,
): ShellAction {
  if (isDynamicWord(operand)) {
    return createUnresolvedAction(
      "forced git clean",
      "Blocked git clean with unresolved path.",
    );
  }
  return attachCommandContext(
    {
      kind: "delete-recursive",
      label: "forced git clean target",
      target: operand.value,
      targetUnquotedTilde: operand.hasLeadingUnquotedTilde,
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
  const pathActions = pathOperands.map((operand) => {
    return _buildGitCleanPathAction(operand, ctx);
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

type ParsedGitPushArgs = {
  isForce: boolean;
  isMirror: boolean;
  isAll: boolean;
  isTags: boolean;
  hasUnresolvedOption: boolean;
  explicitRepo: string | undefined;
  positionals: ShellWord[];
};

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

/** Checks whether a short `git push` flag cluster ends with value flag `-o`. */
function _shortPushClusterConsumesNext(flag: string): boolean {
  if (flag.startsWith("--") || !flag.startsWith("-")) {
    return false;
  }
  const chars = flag.slice(1);
  const optionIndex = chars.indexOf("o");
  return optionIndex !== -1 && optionIndex === chars.length - 1;
}

/** Handles one `--repo` or `--repo=<value>` option on `git push`. */
function _stepGitPushRepoOption(
  word: Readonly<ShellWord>,
  nextWord: Readonly<ShellWord> | undefined,
  index: number,
  state: ParsedGitPushArgs,
): number {
  if (word.value === "--repo") {
    if (
      nextWord === undefined ||
      nextWord.value === "" ||
      isDynamicWord(nextWord)
    ) {
      state.hasUnresolvedOption = true;
      return index + (nextWord === undefined ? 1 : 2);
    }
    state.explicitRepo = nextWord.value;
    return index + 2;
  }
  const repoValue = word.value.slice("--repo=".length);
  if (repoValue === "" || isDynamicWord(word)) {
    state.hasUnresolvedOption = true;
  } else {
    state.explicitRepo = repoValue;
  }
  return index + 1;
}

/** Processes one option token during `git push` argument parsing. */
function _stepGitPushOption(
  word: Readonly<ShellWord>,
  nextWord: Readonly<ShellWord> | undefined,
  index: number,
  state: ParsedGitPushArgs,
): number {
  if (word.value === "--repo" || word.value.startsWith("--repo=")) {
    return _stepGitPushRepoOption(word, nextWord, index, state);
  }
  if (isDynamicWord(word)) {
    state.hasUnresolvedOption = true;
    return index + 1;
  }
  if (_GIT_PUSH_VALUE_FLAGS.has(word.value)) {
    if (nextWord === undefined || isDynamicWord(nextWord)) {
      state.hasUnresolvedOption = true;
    }
    return index + (nextWord === undefined ? 1 : 2);
  }
  if (word.value === "--mirror") {
    state.isMirror = true;
    return index + 1;
  }
  if (word.value === "--all") {
    state.isAll = true;
    return index + 1;
  }
  if (word.value === "--tags") {
    state.isTags = true;
    return index + 1;
  }
  if (_isGitPushForceFlag(word.value)) {
    state.isForce = true;
  }
  if (_shortPushClusterConsumesNext(word.value)) {
    if (nextWord === undefined || isDynamicWord(nextWord)) {
      state.hasUnresolvedOption = true;
    }
    return index + (nextWord === undefined ? 1 : 2);
  }
  return index + 1;
}

/** Parses `git push` options, explicit `--repo`, and positional arguments. */
function _parseGitPushArgs(args: readonly ShellWord[]): ParsedGitPushArgs {
  const state: ParsedGitPushArgs = {
    isForce: false,
    isMirror: false,
    isAll: false,
    isTags: false,
    hasUnresolvedOption: false,
    explicitRepo: undefined,
    positionals: [],
  };
  let index = 0;
  let afterDoubleDash = false;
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
      state.positionals.push(word);
      index += 1;
      continue;
    }
    index = _stepGitPushOption(word, args[index + 1], index, state);
  }
  return state;
}

type GitPushOperands = {
  repository: string;
  hasEmptyPositionalRepo: boolean;
  refspecs: readonly ShellWord[];
};

/** Splits parsed `git push` operands into effective repository and refspecs. */
function _resolveGitPushOperands(
  parsed: Readonly<ParsedGitPushArgs>,
): GitPushOperands {
  const [positionalRepository, ...refspecs] = parsed.positionals;
  if (positionalRepository !== undefined) {
    return {
      repository: positionalRepository.value,
      hasEmptyPositionalRepo: positionalRepository.value === "",
      refspecs,
    };
  }
  return {
    repository: parsed.explicitRepo ?? "default remote",
    hasEmptyPositionalRepo: false,
    refspecs: [],
  };
}

/** Builds a concise explicit remote and refspec display string for pushes. */
function _buildGitPushTargetSummary(
  parsed: Readonly<ParsedGitPushArgs>,
  operands: Readonly<GitPushOperands>,
): string {
  const parts = [
    operands.repository,
    ...operands.refspecs.map((word) => {
      return word.value;
    }),
  ];
  if (parsed.isAll) {
    parts.push("--all");
  }
  if (parsed.isTags) {
    parts.push("--tags");
  }
  return parts.join(" ");
}

/** Classifies `git push` for force, lease, `--mirror`, and `+` refspecs. */
function _extractGitPush(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  const parsed = _parseGitPushArgs(args);
  const operands = _resolveGitPushOperands(parsed);
  if (
    parsed.hasUnresolvedOption ||
    operands.hasEmptyPositionalRepo ||
    parsed.positionals.some(isDynamicWord)
  ) {
    return [
      createUnresolvedAction(
        "git push",
        "Blocked git push with unresolved flags, repository, or refspec.",
      ),
    ];
  }
  const hasPlusRefspec = operands.refspecs.some((word) => {
    return !word.hasExpansion && word.value.startsWith("+");
  });
  if (!parsed.isForce && !parsed.isMirror && !hasPlusRefspec) {
    return [];
  }
  return [
    attachCommandContext(
      {
        kind: "git-force-push",
        label: parsed.isMirror ? "git push --mirror" : "git force push",
        target: _buildGitPushTargetSummary(parsed, operands),
        destructive: true,
        alwaysConfirm: true,
      },
      ctx,
    ),
  ];
}

/** Extracts `git reset --hard`, forced `git clean`, and force `git push`. */
export function extractGitActions(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  const parsed = _parseGitGlobalOptions(args, ctx);
  if (parsed.error !== undefined) {
    return [parsed.error];
  }
  const subcommand = parsed.subcommand;
  if (subcommand === undefined) {
    return [];
  }
  if (isDynamicWord(subcommand)) {
    return [
      createUnresolvedAction("git", "Blocked git with unresolved subcommand."),
    ];
  }
  if (subcommand.value === "reset") {
    return _extractGitReset(parsed.subcommandArgs, parsed.ctx);
  }
  if (subcommand.value === "clean") {
    return _extractGitClean(parsed.subcommandArgs, parsed.ctx);
  }
  if (subcommand.value === "push") {
    return _extractGitPush(parsed.subcommandArgs, parsed.ctx);
  }
  return [];
}
