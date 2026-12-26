import { parseGitGlobalOptions } from "../extractGitActions/gitGlobalOptionHelpers.ts";
import type { ShellAction, ShellWord } from "../safety.types.ts";
import {
  createLiteralWord,
  isDynamicWord,
  createBuildRefusalFromLabel,
  type CommandContext,
} from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";
import {
  CODE_HOST_COMMANDS,
  IMAGE_BUILD_PATHS,
  PUBLISH_PATHS,
  READ_ONLY_GIT_SUBCOMMANDS,
  SUBCOMMAND_PROGRAM_PATTERN,
} from "./buildCommandPolicy.constants.ts";
import {
  listStartsAfterPath,
  type ToolArguments,
} from "./operandPathHelpers.ts";

/** Image build options that can push, when their value is the next word. */
const _PUSHING_VALUE_OPTION_PATTERN = /^(?:--output|--set|-[A-Za-z]*o)$/;

/**
 * Matches `--push`, or `--set` of a bake target's `push`, unless turned off.
 */
const _PUSH_OPTION_PATTERN =
  /^(?:--push$|(?:--push|--set=[^=]*\.push)=(?!(?:false|0)$))/;

/**
 * Matches an image output, or `--set` of a bake target's. Group 1 is its value.
 */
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

/** Matches the `git grep` options that take any next word as their value. */
const _GIT_GREP_TEXT_OPTION_PATTERN = /^-[^-ABCefm]*[ef]$/;

/**
 * Checks whether `git grep` opens files in a program. It reads the words in
 * order, as Git does: after `-e`, even `--` or another `-e` is only a pattern.
 */
function _isGrepStartingProgram(args: readonly ShellWord[]): boolean {
  let isText = false;
  const lastReadWord = args.find(({ value }) => {
    const isValue = isText;
    isText = !isValue && _GIT_GREP_TEXT_OPTION_PATTERN.test(value);
    return (
      !isValue && (value === "--" || _GIT_GREP_PROGRAM_PATTERN.test(value))
    );
  });
  return lastReadWord !== undefined && lastReadWord.value !== "--";
}

/**
 * Refuses an option with which a Git command that reads does more than that.
 */
function _extractGitOptionRefusals(
  options: Readonly<{ subcommand: string; args: readonly ShellWord[] }>,
): ShellAction[] {
  const { subcommand, args } = options;
  if (subcommand === "grep") {
    return _isGrepStartingProgram(args)
      ? [
          createBuildRefusalFromLabel({
            label: "git grep -O",
            hint: "It starts a program. Leave it out to print the matches.",
          }),
        ]
      : [];
  }
  // A `--` in front does not make it a path: in `git blame --contents --`, the
  // `--` is only a value, and Git still reads the options after it.
  const hasOutputOption = args.some((word) => {
    return _GIT_OUTPUT_PATTERN.test(word.value);
  });
  return hasOutputOption
    ? [
        createBuildRefusalFromLabel({
          label: `git ${subcommand} --output`,
          hint: "To save the result, redirect it to a file.",
        }),
      ]
    : [];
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
        createBuildRefusalFromLabel({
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
function _isPublishing(options: Readonly<ToolArguments>): boolean {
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
  options: Readonly<ToolArguments & { ctx: CommandContext }>,
): ShellAction[] {
  const { ctx } = options;
  const [, tool, subcommand = ""] =
    SUBCOMMAND_PROGRAM_PATTERN.exec(options.name) ?? [];
  const name = tool ?? options.name;
  const args =
    tool === undefined
      ? options.args
      : [createLiteralWord(subcommand), ...options.args];
  if (name === "git") {
    return _extractGitRefusals({ args, ctx });
  }
  if (CODE_HOST_COMMANDS.has(name)) {
    return [createBuildRefusalFromLabel({ label: name })];
  }
  if (!_isPublishing({ name, args })) {
    return [];
  }
  const literalArgs = args.filter((word) => {
    return !isDynamicWord(word);
  });
  return [
    createBuildRefusalFromLabel({
      label: `publishing with ${name}`,
      hint: _isPublishing({ name, args: literalArgs })
        ? undefined
        : "If this does not publish, write the subcommand literally instead of using an expansion.",
    }),
  ];
}
