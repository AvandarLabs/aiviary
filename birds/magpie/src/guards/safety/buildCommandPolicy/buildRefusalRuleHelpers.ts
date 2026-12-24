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
} from "./buildCommandPolicy.constants.ts";
import {
  listStartsAfterPath,
  type ToolArguments,
} from "./operandPathHelpers.ts";

/** Image build options that can push, when their value is the next word. */
const _PUSHING_VALUE_OPTION_PATTERN = /^(?:--output|--set|-[A-Za-z]*o)$/;

/** Matches `--push`, or `--set` of a bake target's `push`, unless turned off. */
const _PUSH_OPTION_PATTERN =
  /^(?:--push$|(?:--push|--set=[^=]*\.push)=(?!(?:false|0)$))/;

/** Matches an image output, or `--set` of a bake target's. Group 1 is its value. */
const _OUTPUT_OPTION_PATTERN =
  /^(?:--output=|-[A-Za-z]*?o=?|--set=[^=]*\.output\+?=)(.*)$/;

/** Matches the Git option that writes the result to a file. */
const _GIT_OUTPUT_PATTERN = /^--output(?:=|$)/;

/**
 * Matches the `git grep` option that opens files in a program: `-O`, also after
 * letters that take no value, and any start of its long name that Git accepts.
 */
const _GIT_GREP_PROGRAM_PATTERN =
  /^(?:-[^-ABCefm]*O|--op(?:e(?:n(?:-[a-z-]*)?)?)?(?:=|$))/;

/** Refuses an option with which a Git command that reads does more than that. */
function _extractGitOptionRefusals(
  options: Readonly<{ subcommand: string; args: readonly ShellWord[] }>,
): ShellAction[] {
  const { subcommand, args } = options;
  const pathsIndex = args.findIndex((word) => {
    return word.value === "--";
  });
  const isGrep = subcommand === "grep";
  const pattern = isGrep ? _GIT_GREP_PROGRAM_PATTERN : _GIT_OUTPUT_PATTERN;
  const hasRefusedOption = args
    .slice(0, pathsIndex === -1 ? args.length : pathsIndex)
    .some((word, index) => {
      const isSearchText = isGrep && args[index - 1]?.value === "-e";
      return !isSearchText && pattern.test(word.value);
    });
  if (!hasRefusedOption) {
    return [];
  }
  return [
    isGrep
      ? makeBuildRefusalFromLabel({
          label: "git grep -O",
          hint: "It starts a program. Leave it out to print the matches.",
        })
      : makeBuildRefusalFromLabel({
          label: `git ${subcommand} --output`,
          hint: "To save the result, redirect it to a file.",
        }),
  ];
}

/** Refuses a `git` command unless it only reads. */
function _extractGitRefusals(
  options: Readonly<{ args: readonly ShellWord[]; ctx: CommandContext }>,
): ShellAction[] {
  const { subcommand, subcommandArgs } = parseGitGlobalOptions(options);
  const isReadOnly =
    subcommand !== undefined &&
    !isDynamicWord(subcommand) &&
    READ_ONLY_GIT_SUBCOMMANDS.has(subcommand.value);
  return isReadOnly
    ? _extractGitOptionRefusals({
        subcommand: subcommand.value,
        args: subcommandArgs,
      })
    : [
        makeBuildRefusalFromLabel({
          label: "git",
          hint: `Allowed Git commands: ${[...READ_ONLY_GIT_SUBCOMMANDS].join(", ")}.`,
        }),
      ];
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
function _isPublishing(options: ToolArguments): boolean {
  const { name, args } = options;
  const isPublishPath = (PUBLISH_PATHS.get(name) ?? []).some((path) => {
    return listStartsAfterPath({ name, args, path }).size > 0;
  });
  const isPushingBuild = (IMAGE_BUILD_PATHS.get(name) ?? []).some((path) => {
    const [start = args.length] = listStartsAfterPath({ name, args, path });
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
  options: ToolArguments & Readonly<{ ctx: CommandContext }>,
): ShellAction[] {
  const { name, args, ctx } = options;
  if (name === "git") {
    return _extractGitRefusals({ args, ctx });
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
