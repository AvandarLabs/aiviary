import type { ShellAction, ShellWord } from "../safety.types.ts";
import {
  attachCommandContext,
  isDynamicWord,
  makeUnresolvedActionFromReason,
  type CommandContext,
} from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";
import { hasShortFlagBefore } from "./gitGlobalOptionHelpers.ts";

const _GIT_PUSH_VALUE_FLAGS = new Set([
  "-o",
  "--push-option",
  "--receive-pack",
  "--exec",
  "--recurse-submodules",
]);

type ParsedGitPushArgs = {
  isForce: boolean;
  isMirror: boolean;
  isAll: boolean;
  isTags: boolean;
  hasUnresolvedOption: boolean;
  explicitRepo: string | undefined;
  positionals: ShellWord[];
};

type GitPushOperands = {
  repository: string;
  hasEmptyPositionalRepo: boolean;
  refspecs: ShellWord[];
};

/** Checks whether a `git push` flag explicitly enables force or lease push. */
function _isGitPushForceFlag(flag: string): boolean {
  return (
    flag === "--force" ||
    flag === "--force-with-lease" ||
    flag.startsWith("--force-with-lease=") ||
    flag === "--force-if-includes" ||
    hasShortFlagBefore({ flag, target: "f", stop: "o" })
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
  options: Readonly<{
    word: ShellWord;
    nextWord: ShellWord | undefined;
    index: number;
    state: ParsedGitPushArgs;
  }>,
): { nextIndex: number; state: ParsedGitPushArgs } {
  const { word, nextWord, index, state } = options;
  if (word.value === "--repo") {
    if (
      nextWord === undefined ||
      nextWord.value === "" ||
      isDynamicWord(nextWord)
    ) {
      return {
        nextIndex: index + (nextWord === undefined ? 1 : 2),
        state: { ...state, hasUnresolvedOption: true },
      };
    }
    return {
      nextIndex: index + 2,
      state: { ...state, explicitRepo: nextWord.value },
    };
  }
  const repoValue = word.value.slice("--repo=".length);
  return repoValue === "" || isDynamicWord(word)
    ? { nextIndex: index + 1, state: { ...state, hasUnresolvedOption: true } }
    : { nextIndex: index + 1, state: { ...state, explicitRepo: repoValue } };
}

/** Processes one option token during `git push` argument parsing. */
function _stepGitPushOption(
  options: Readonly<{
    word: ShellWord;
    nextWord: ShellWord | undefined;
    index: number;
    state: ParsedGitPushArgs;
  }>,
): { nextIndex: number; state: ParsedGitPushArgs } {
  const { word, nextWord, index, state } = options;
  if (word.value === "--repo" || word.value.startsWith("--repo=")) {
    return _stepGitPushRepoOption(options);
  }
  if (isDynamicWord(word)) {
    return {
      nextIndex: index + 1,
      state: { ...state, hasUnresolvedOption: true },
    };
  }
  if (_GIT_PUSH_VALUE_FLAGS.has(word.value)) {
    const isMissingOrDynamic =
      nextWord === undefined || isDynamicWord(nextWord);
    return {
      nextIndex: index + (nextWord === undefined ? 1 : 2),
      state: {
        ...state,
        hasUnresolvedOption: state.hasUnresolvedOption || isMissingOrDynamic,
      },
    };
  }
  const nextState: ParsedGitPushArgs = {
    ...state,
    isMirror: state.isMirror || word.value === "--mirror",
    isAll: state.isAll || word.value === "--all",
    isTags: state.isTags || word.value === "--tags",
    isForce: state.isForce || _isGitPushForceFlag(word.value),
  };
  if (_shortPushClusterConsumesNext(word.value)) {
    const isMissingOrDynamic =
      nextWord === undefined || isDynamicWord(nextWord);
    return {
      nextIndex: index + (nextWord === undefined ? 1 : 2),
      state: {
        ...nextState,
        hasUnresolvedOption:
          nextState.hasUnresolvedOption || isMissingOrDynamic,
      },
    };
  }
  return { nextIndex: index + 1, state: nextState };
}

/** Recursively scans `git push` options, explicit `--repo`, and positionals. */
function _scanGitPushArgsAt(
  options: Readonly<{
    args: readonly ShellWord[];
    index: number;
    afterDoubleDash: boolean;
    state: ParsedGitPushArgs;
  }>,
): ParsedGitPushArgs {
  const { args, index, afterDoubleDash, state } = options;
  const word = args[index];
  if (word === undefined) {
    return state;
  }
  if (!afterDoubleDash && word.value === "--") {
    return _scanGitPushArgsAt({
      args,
      index: index + 1,
      afterDoubleDash: true,
      state,
    });
  }
  if (afterDoubleDash || !word.value.startsWith("-") || word.value === "-") {
    return _scanGitPushArgsAt({
      args,
      index: index + 1,
      afterDoubleDash,
      state: { ...state, positionals: [...state.positionals, word] },
    });
  }
  const stepped = _stepGitPushOption({
    word,
    nextWord: args[index + 1],
    index,
    state,
  });
  return _scanGitPushArgsAt({
    args,
    index: stepped.nextIndex,
    afterDoubleDash,
    state: stepped.state,
  });
}

/** Splits parsed `git push` operands into effective repository and refspecs. */
function _extractGitPushOperands(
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
  options: Readonly<{ parsed: ParsedGitPushArgs; operands: GitPushOperands }>,
): string {
  const { parsed, operands } = options;
  const parts = [
    operands.repository,
    ...operands.refspecs.map((word) => {
      return word.value;
    }),
    ...(parsed.isAll ? ["--all"] : []),
    ...(parsed.isTags ? ["--tags"] : []),
  ];
  return parts.join(" ");
}

/**
 * Classifies `git push` for force, lease, `--mirror`, and `+` refspecs.
 *
 * Called by `extractGitActions` when the `git` subcommand is `push`.
 */
export function extractGitPush(
  options: Readonly<{ args: readonly ShellWord[]; ctx: CommandContext }>,
): ShellAction[] {
  const parsed = _scanGitPushArgsAt({
    args: options.args,
    index: 0,
    afterDoubleDash: false,
    state: {
      isForce: false,
      isMirror: false,
      isAll: false,
      isTags: false,
      hasUnresolvedOption: false,
      explicitRepo: undefined,
      positionals: [],
    },
  });
  const operands = _extractGitPushOperands(parsed);
  if (
    parsed.hasUnresolvedOption ||
    operands.hasEmptyPositionalRepo ||
    parsed.positionals.some(isDynamicWord)
  ) {
    return [
      makeUnresolvedActionFromReason({
        label: "git push",
        reason:
          "Blocked git push with unresolved flags, repository, or refspec.",
      }),
    ];
  }
  const hasPlusRefspec = operands.refspecs.some((word) => {
    return !word.hasExpansion && word.value.startsWith("+");
  });
  if (!parsed.isForce && !parsed.isMirror && !hasPlusRefspec) {
    return [];
  }
  return [
    attachCommandContext({
      action: {
        kind: "git-force-push",
        label: parsed.isMirror ? "git push --mirror" : "git force push",
        target: _buildGitPushTargetSummary({ parsed, operands }),
        destructive: true,
        alwaysConfirm: true,
      },
      ctx: options.ctx,
    }),
  ];
}
