import { posix } from "node:path";
import type { ShellWord } from "../safety.types.ts";
import {
  joinCwdOverride,
  type CommandContext,
} from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";

/** Unwraps `command` wrapper flags before a directory builtin if applicable. */
function _unwrapCommandDirPrefix(args: readonly ShellWord[]): ShellWord[] {
  const stopIndex = args.findIndex((word) => {
    return (
      word.value === "--" || !word.value.startsWith("-") || word.value === "-"
    );
  });
  const flagSlice = stopIndex === -1 ? args : args.slice(0, stopIndex);
  const isLookupOnly = flagSlice.some((word) => {
    return (
      !word.value.startsWith("--") &&
      word.value.startsWith("-") &&
      /[vV]/.test(word.value)
    );
  });
  if (isLookupOnly || stopIndex === -1) {
    return [];
  }
  const restStart = args[stopIndex]?.value === "--" ? stopIndex + 1 : stopIndex;
  return args.slice(restStart);
}

/** Strips leading `builtin` or `command` prefixes for directory commands. */
function _unwrapDirBuiltinWords(words: readonly ShellWord[]): ShellWord[] {
  let current = [...words];
  let steps = 0;
  while (current.length > 0 && steps < 8) {
    steps += 1;
    const head = current[0];
    if (head === undefined) {
      return [];
    }
    const headName = posix.basename(head.value);
    if (headName === "builtin") {
      const rest = current.slice(1);
      current = rest[0]?.value === "--" ? rest.slice(1) : rest;
      continue;
    }
    if (headName === "command") {
      current = _unwrapCommandDirPrefix(current.slice(1));
      continue;
    }
    break;
  }
  return current;
}

/** Extracts the literal operand of `cd` if statically resolvable. */
function _findStaticCdTarget(
  effectiveWords: readonly ShellWord[],
): ShellWord | undefined {
  const target = effectiveWords.slice(1).find((word) => {
    return word.value !== "--" && word.value !== "-L" && word.value !== "-P";
  });
  if (
    target === undefined ||
    target.value === "-" ||
    target.hasExpansion ||
    target.hasGlob ||
    target.hasUnresolvedTilde
  ) {
    return undefined;
  }
  return target;
}

/** Options for applying a `cd`, `pushd`, or `popd` onto command context. */
export type ApplyDirectoryChangeOptions = {
  words: readonly ShellWord[];
  trailingOperator: string | undefined;
  previousOperator: string | undefined;
  isConditionalContext: boolean;
  ctx: CommandContext;
};

/**
 * Updates working-directory context after a `cd`, `pushd`, or `popd`.
 *
 * Called by `parseShellActions` after each simple command segment.
 */
export function applyDirectoryChange(
  options: Readonly<ApplyDirectoryChangeOptions>,
): { ctx: CommandContext; changedCwd: boolean } {
  const { trailingOperator, previousOperator, isConditionalContext, ctx } =
    options;
  const effectiveWords = _unwrapDirBuiltinWords(options.words);
  const head = effectiveWords[0];
  if (head === undefined) {
    return { ctx: { ...ctx }, changedCwd: false };
  }
  const commandName = posix.basename(head.value);
  if (commandName === "pushd" || commandName === "popd") {
    return { ctx: { ...ctx, hasUnresolvedCwd: true }, changedCwd: true };
  }
  if (commandName !== "cd") {
    return { ctx: { ...ctx }, changedCwd: false };
  }
  const target = _findStaticCdTarget(effectiveWords);
  const isPipeline = previousOperator === "|" || previousOperator === "|&";
  if (
    target === undefined ||
    isConditionalContext ||
    isPipeline ||
    trailingOperator !== "&&"
  ) {
    return { ctx: { ...ctx, hasUnresolvedCwd: true }, changedCwd: true };
  }
  const joined = joinCwdOverride({
    parentCwd: ctx.cwdOverride,
    parentUnquotedTilde: ctx.cwdOverrideUnquotedTilde ?? false,
    nextCwd: target.value,
    nextUnquotedTilde: target.hasLeadingUnquotedTilde,
  });
  return { ctx: { ...ctx, ...joined }, changedCwd: true };
}
