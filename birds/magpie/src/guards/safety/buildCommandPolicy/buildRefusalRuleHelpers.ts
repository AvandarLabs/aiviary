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

/** Options that take the next word as their value in every listed tool. */
const _VALUE_OPTIONS = new Set([
  "-C",
  "--context",
  "--cwd",
  "--dir",
  "--directory",
  "-F",
  "--filter",
  "--prefix",
  "--project",
  "--registry",
  "--workspace",
]);

/** Options that never take the next word as their value in a listed tool. */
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
]);

/**
 * Matches `--push` or an output that pushes, with one argument per line.
 * `--push` is short for `--output=type=registry`.
 */
const _PUSH_OPTION_PATTERN =
  /^(?:--push(?:$|=(?!(?:false|0)$))|(?:--output[=\n]|-o[=\n]?)type=(?:registry|image,(?:.*,)?push=true))/m;

const _PYTHON_NAME_PATTERN = /^python[\d.]*$/;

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
    !word.value.startsWith("--no-") &&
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
  const candidates = args.flatMap((word, index) => {
    const previousWord = args[index - 1];
    return _isOption(word) || _VALUE_OPTIONS.has(previousWord?.value ?? "")
      ? []
      : [{ index, isCertain: !_mayTakeValue(previousWord) }];
  });
  const certainPosition = candidates.findIndex((candidate) => {
    return candidate.isCertain;
  });
  return certainPosition === -1
    ? candidates
    : candidates.slice(0, certainPosition + 1);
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
    const buildLines = args.slice(start).map((word) => {
      return word.value;
    });
    return _PUSH_OPTION_PATTERN.test(buildLines.join("\n"));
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

/**
 * Finds the command that a package runner, `python -m`, or `time` starts, or
 * an empty list if there is none.
 *
 * Called by `shellCommandRuleHelpers` under the `build` policy.
 */
export function findStartedCommand(
  options: Readonly<{ name: string; args: readonly ShellWord[] }>,
): ShellWord[] {
  const { name, args } = options;
  const isPython = _PYTHON_NAME_PATTERN.test(name);
  // Every match of a path is followed by the same command, so one is enough.
  const [start = args.length] = isPython
    ? [0]
    : (STARTER_PATHS.get(name) ?? []).flatMap((path) => {
        return _listStartsAfterPath({ args, path });
      });
  const starterArgs = args.slice(start);
  const certainIndex =
    _listOperandCandidates(starterArgs).find((candidate) => {
      return candidate.isCertain;
    })?.index ?? starterArgs.length;
  const moduleIndex = starterArgs.slice(0, certainIndex).findIndex((word) => {
    return word.value === "-m";
  });
  if (moduleIndex !== -1) {
    return starterArgs.slice(moduleIndex + 1);
  }
  return isPython ? [] : starterArgs.slice(certainIndex);
}
