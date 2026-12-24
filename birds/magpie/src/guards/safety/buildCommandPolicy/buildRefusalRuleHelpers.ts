import { parseGitGlobalOptions } from "../extractGitActions/gitGlobalOptionHelpers.ts";
import type { ShellAction, ShellWord } from "../safety.types.ts";
import {
  isDynamicWord,
  makeBuildRefusalFromLabel,
  type CommandContext,
} from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";
import {
  CODE_HOST_COMMANDS,
  IMAGE_BUILD_PATHS,
  PUBLISH_PATHS,
  READ_ONLY_GIT_SUBCOMMANDS,
  STARTER_PATHS,
} from "./buildCommandPolicy.constants.ts";

/** Options that take the next word as their value in each tool that has them. */
const _VALUE_OPTIONS = new Set([
  "-C",
  "--context",
  "--cwd",
  "--dir",
  "--directory",
  "--extra",
  "-F",
  "--filter",
  "--from",
  "--group",
  "--package",
  "--prefix",
  "--project",
  "--python",
  "--registry",
  "--with",
  "--workspace",
]);

/**
 * Options that never take the next word as their value in a listed tool. Each
 * one is named, because `--no-sync` takes no value but `--no-group` does.
 */
const _BOOLEAN_OPTIONS = new Set([
  "--",
  "-q",
  "--quiet",
  "-r",
  "--recursive",
  "-s",
  "--silent",
  "-v",
  "--verbose",
  "-y",
  "--yes",
  "--frozen",
  "--locked",
  "--offline",
  "--no-audit",
  "--no-cache",
  "--no-dev",
  "--no-fund",
  "--no-install",
  "--no-progress",
  "--no-sync",
]);

/** Image build options that can push, when their value is the next word. */
const _PUSHING_VALUE_OPTION_PATTERN = /^(?:--output|--set|-[A-Za-z]*o)$/;

/** Matches `--push`, or `--set` of a bake target's `push`, unless turned off. */
const _PUSH_OPTION_PATTERN =
  /^(?:--push$|(?:--push|--set=[^=]*\.push)=(?!(?:false|0)$))/;

/** Matches an image output, or `--set` of a bake target's. Group 1 is its value. */
const _OUTPUT_OPTION_PATTERN =
  /^(?:--output=|-[A-Za-z]*?o=?|--set=[^=]*\.output\+?=)(.*)$/;

const _PYTHON_NAME_PATTERN = /^python[\d.]*$/;

/** Matches the Python options that take the next word as their value. */
const _PYTHON_VALUE_OPTION_PATTERN =
  /^(?:-[^-cm]*[WX]|--check-hash-based-pycs)$/;

/**
 * Matches `-m` and `-c`, also after other letters as in `-Im`. The groups hold
 * the letter and an attached value. Python reads no option after them.
 */
const _PYTHON_PROGRAM_OPTION_PATTERN = /^-[^-WXcm]*([cm])(.*)$/;

/** Checks whether a word is an option or cargo's `+toolchain`. */
function _isOption(word: Readonly<ShellWord>): boolean {
  return /^[-+]./.test(word.value);
}

/** Checks whether the word after `word` may be its value. */
function _mayTakeValue(word: Readonly<ShellWord> | undefined): boolean {
  return (
    word !== undefined &&
    /^-./.test(word.value) &&
    !word.value.includes("=") &&
    !_BOOLEAN_OPTIONS.has(word.value)
  );
}

/**
 * Lists where the first operand may be. The word after an unknown option may
 * be its value or the operand, so the list ends at the first word that can
 * only be the operand.
 */
function _listOperandCandidates(
  args: readonly ShellWord[],
): Array<{ index: number; isCertain: boolean }> {
  const isOperandAt = (index: number): boolean => {
    const word = args[index];
    return (
      word !== undefined &&
      !_isOption(word) &&
      !_VALUE_OPTIONS.has(args[index - 1]?.value ?? "")
    );
  };
  const certainIndex = args.findIndex((_word, index) => {
    return isOperandAt(index) && !_mayTakeValue(args[index - 1]);
  });
  const end = certainIndex === -1 ? args.length : certainIndex + 1;
  return args.slice(0, end).flatMap((_word, index) => {
    return isOperandAt(index)
      ? [{ index, isCertain: index === certainIndex }]
      : [];
  });
}

/**
 * Lists where the arguments after an operand path may start, in order. Each
 * step keeps distinct positions only, so long commands stay cheap to check.
 */
function _listStartsAfterPath(
  options: Readonly<{ args: readonly ShellWord[]; path: readonly string[] }>,
): number[] {
  const { args, path } = options;
  return path.reduce<number[]>(
    (starts, operand) => {
      const laterStarts = starts.flatMap((start) => {
        return _listOperandCandidates(args.slice(start)).flatMap(
          ({ index, isCertain }) => {
            const word = args[start + index];
            const isMatch =
              word !== undefined &&
              (operand === "*" ||
                word.value === operand ||
                (isCertain && isDynamicWord(word)));
            return isMatch ? [start + index + 1] : [];
          },
        );
      });
      return [...new Set(laterStarts)];
    },
    [0],
  );
}

/** Checks whether `git` arguments name a subcommand that only reads. */
function _isReadOnlyGit(
  options: Readonly<{ args: readonly ShellWord[]; ctx: CommandContext }>,
): boolean {
  const { subcommand } = parseGitGlobalOptions(options);
  return (
    subcommand !== undefined &&
    !isDynamicWord(subcommand) &&
    READ_ONLY_GIT_SUBCOMMANDS.has(subcommand.value)
  );
}

/**
 * Checks whether an image output pushes. It is a comma-separated list of fields
 * in any order, and `type=registry` pushes unless `push` turns that off.
 */
function _isPushingOutput(output: string): boolean {
  const fields = output
    .toLowerCase()
    .split(",")
    .map((field) => {
      return field.replaceAll(/["\s]/g, "");
    });
  const pushFields = fields.filter((field) => {
    return field.startsWith("push=");
  });
  return pushFields.length === 0
    ? fields.includes("type=registry")
    : pushFields.some((field) => {
        return field !== "push=false" && field !== "push=0";
      });
}

/** Checks whether the arguments of an image build push the result. */
function _isPushingBuild(args: readonly ShellWord[]): boolean {
  return args.some(({ value }, index) => {
    const option = _PUSHING_VALUE_OPTION_PATTERN.test(value)
      ? `${value}=${args[index + 1]?.value ?? ""}`
      : value;
    const output = _OUTPUT_OPTION_PATTERN.exec(option)?.[1] ?? "";
    return _PUSH_OPTION_PATTERN.test(option) || _isPushingOutput(output);
  });
}

/** Checks whether arguments make a package or container tool publish. */
function _isPublishing(
  options: Readonly<{ name: string; args: readonly ShellWord[] }>,
): boolean {
  const { name, args } = options;
  const isPublishPath = (PUBLISH_PATHS.get(name) ?? []).some((path) => {
    return _listStartsAfterPath({ args, path }).length > 0;
  });
  const isPushingBuild = (IMAGE_BUILD_PATHS.get(name) ?? []).some((path) => {
    const [start = args.length] = _listStartsAfterPath({ args, path });
    return _isPushingBuild(args.slice(start));
  });
  return isPublishPath || isPushingBuild;
}

/**
 * Refuses one unwrapped command that writes Git state or publishes.
 *
 * Called by `shellCommandRuleHelpers` under the `build` policy.
 */
export function extractBuildRefusals(
  options: Readonly<{
    name: string;
    args: readonly ShellWord[];
    ctx: CommandContext;
  }>,
): ShellAction[] {
  const { name, args, ctx } = options;
  if (name === "git") {
    return _isReadOnlyGit({ args, ctx })
      ? []
      : [
          makeBuildRefusalFromLabel({
            label: "git",
            hint: `Allowed Git commands: ${[...READ_ONLY_GIT_SUBCOMMANDS].join(", ")}.`,
          }),
        ];
  }
  if (CODE_HOST_COMMANDS.has(name)) {
    return [makeBuildRefusalFromLabel({ label: name })];
  }
  if (!_isPublishing({ name, args })) {
    return [];
  }
  const literalArgs = args.filter((word) => {
    return !isDynamicWord(word);
  });
  return [
    makeBuildRefusalFromLabel({
      label: `publishing with ${name}`,
      hint: _isPublishing({ name, args: literalArgs })
        ? undefined
        : "If this does not publish, write the subcommand literally instead of using an expansion.",
    }),
  ];
}

/** Lists the module that `python -m` runs, followed by its arguments. */
function _listPythonModuleWords(args: readonly ShellWord[]): ShellWord[] {
  const endIndex = args.findIndex((word, index) => {
    const isValue = _PYTHON_VALUE_OPTION_PATTERN.test(
      args[index - 1]?.value ?? "",
    );
    return (
      !isValue &&
      (!_isOption(word) || _PYTHON_PROGRAM_OPTION_PATTERN.test(word.value))
    );
  });
  const endWord = args[endIndex];
  const [, letter, attachedName = ""] =
    _PYTHON_PROGRAM_OPTION_PATTERN.exec(endWord?.value ?? "") ?? [];
  if (endWord === undefined || letter !== "m") {
    return [];
  }
  const laterWords = args.slice(endIndex + 1);
  return attachedName === ""
    ? laterWords
    : [{ ...endWord, value: attachedName }, ...laterWords];
}

/**
 * Lists the commands that a package runner, `python -m`, or `time` may start.
 * There are several when the word after an unknown option may be its value or
 * the command.
 *
 * Called by `shellCommandRuleHelpers` under the `build` policy.
 */
export function listStartedCommands(
  options: Readonly<{ name: string; args: readonly ShellWord[] }>,
): ShellWord[][] {
  const { name, args } = options;
  if (_PYTHON_NAME_PATTERN.test(name)) {
    return [_listPythonModuleWords(args)];
  }
  const commandIndexes = (STARTER_PATHS.get(name) ?? []).flatMap((path) => {
    return _listStartsAfterPath({ args, path }).flatMap((start) => {
      return _listOperandCandidates(args.slice(start)).map(({ index }) => {
        return start + index;
      });
    });
  });
  return [...new Set(commandIndexes)].map((index) => {
    return args.slice(index);
  });
}
