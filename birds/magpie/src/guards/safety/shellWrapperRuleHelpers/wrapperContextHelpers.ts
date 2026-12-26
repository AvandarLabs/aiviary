import { posix } from "node:path";
import {
  BUILD_GUARDED_COMMANDS,
  SUBCOMMAND_PROGRAM_PATTERN,
} from "../buildCommandPolicy/buildCommandPolicy.constants.ts";
import type { ShellAction, ShellWord } from "../safety.types.ts";

/** What a script may get from the command around it, for the build policy. */
export type ScriptInputs = Readonly<{
  /** Each holds `$0` and the arguments that `$@` and `$1` may stand for. */
  argumentLists: ReadonlyArray<readonly ShellWord[]>;
  /** Whether the script may drop some of its first arguments. */
  hasShift: boolean;
  /** Text that a shell may read from stdin and run. */
  stdinTexts: readonly string[];
}>;

/** How much more text the `build` policy may follow. It is spent as it goes. */
export type FollowBudget = { remainingCharacters: number };

/** Context inherited across unwrapped wrappers and linear `cd` chains. */
export type CommandContext = {
  cwdOverride?: string;
  cwdOverrideUnquotedTilde?: boolean;
  hasUnresolvedCwd: boolean;
  /** `build` also refuses Git writes and publishing, at every nesting level. */
  policy?: "build";
  /** Set only under the `build` policy. */
  inputs?: ScriptInputs;
  /** Whether `inputs` already covers the script that is parsed next. */
  hasCompleteInputs?: boolean;
  /** One object for the whole command, set only under the `build` policy. */
  followBudget?: FollowBudget;
  parseNested: (script: string, ctx: Readonly<CommandContext>) => ShellAction[];
};

const _RISKY_BASENAMES = new Set([
  "rm",
  "rmdir",
  "unlink",
  "mv",
  "cp",
  "tee",
  "touch",
  "mkdir",
  "git",
  "find",
  "xargs",
  "eval",
  "sudoedit",
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
]);

const _WRAPPER_BASENAMES = new Set([
  "builtin",
  "sudo",
  "env",
  "command",
  "exec",
  "nohup",
  "nice",
  "timeout",
]);

/** Matches a word that is nothing but expansions, such as `$A` or `$(b)`. */
const _ONLY_EXPANSION_PATTERN = /^(?:\$(?:\w+|[@*]))+$|^[$`].*[})`]$/s;

/** Builds an `unresolved` action with a concise block reason. */
export function makeUnresolvedActionFromReason(
  options: Readonly<{ label: string; reason: string }>,
): ShellAction {
  return {
    kind: "unresolved",
    label: options.label,
    destructive: true,
    alwaysConfirm: false,
    reason: options.reason,
  };
}

/** Builds an action that a build refuses whatever the person would answer. */
export function createBuildRefusalFromLabel(
  options: Readonly<{ label: string; hint?: string }>,
): ShellAction {
  const { label, hint } = options;
  const reason = `Blocked ${label}: Magpie handles Git and publishing during a build.`;
  return {
    kind: "build-refused",
    label,
    destructive: true,
    alwaysConfirm: false,
    reason: hint === undefined ? reason : `${reason} ${hint}`,
  };
}

/**
 * Converts `unresolved` actions to build refusals under the `build` policy. A
 * command that a package runner starts keeps only its build refusals, so text
 * that the parser cannot follow would otherwise go unnoticed there.
 */
export function unresolvedActionsToBuildRefusals(
  options: Readonly<{ actions: readonly ShellAction[]; ctx: CommandContext }>,
): ShellAction[] {
  return options.actions.map((action) => {
    return options.ctx.policy === "build" && action.kind === "unresolved"
      ? { ...action, kind: "build-refused" }
      : action;
  });
}

/** Builds an unquoted word without any expansion. */
export function createLiteralWord(value: string): ShellWord {
  return {
    raw: value,
    value,
    hasExpansion: false,
    hasGlob: false,
    hasLeadingUnquotedTilde: false,
    hasUnresolvedTilde: false,
    hasQuote: false,
    isAssignment: false,
    embeddedCommands: [],
  };
}

/** Extracts the executable basename from a command word. */
export function commandBasename(word: Readonly<ShellWord>): string {
  return posix.basename(word.value);
}

/**
 * Extracts the name of the program that a command word runs. The `build` policy
 * ignores its case, because macOS also finds `env` as `ENV`. It names a word
 * that is only an expansion `$`.
 */
export function commandNameInContext(
  options: Readonly<{ word: ShellWord; ctx: CommandContext }>,
): string {
  const { word, ctx } = options;
  const basename = commandBasename(word);
  if (ctx.policy !== "build") {
    return basename;
  }
  return isDynamicWord(word) && _ONLY_EXPANSION_PATTERN.test(word.value)
    ? "$"
    : basename.toLowerCase();
}

/**
 * Converts a command basename to the name that the build policy lists. A
 * case-insensitive disk, as on macOS, also finds `git` as `GIT`. A package
 * runner takes a version after the name, as in `npm@latest` or `twine==6`.
 */
export function basenameToListedName(basename: string): string {
  return basename.toLowerCase().replace(/(?<=.)[[@=<>~!].*$/s, "");
}

/** Checks whether a word contains any unresolvable expansion or glob. */
export function isDynamicWord(word: Readonly<ShellWord>): boolean {
  return word.hasExpansion || word.hasGlob || word.hasUnresolvedTilde;
}

/** Checks whether a command word names a recognized risky executable. */
export function isRiskyCommandName(word: Readonly<ShellWord>): boolean {
  return _RISKY_BASENAMES.has(commandBasename(word));
}

/** Checks whether a command word names a recognized prefix wrapper. */
export function isWrapperCommandName(word: Readonly<ShellWord>): boolean {
  return _WRAPPER_BASENAMES.has(commandBasename(word));
}

/** Checks whether `words` contains a recognized risky command or wrapper. */
export function containsRiskyWord(words: readonly ShellWord[]): boolean {
  return words.some((word) => {
    return isRiskyCommandName(word) || isWrapperCommandName(word);
  });
}

/** Options for composing two literal shell working-directory overrides. */
export type JoinCwdOverrideOptions = {
  parentCwd: string | undefined;
  parentUnquotedTilde: boolean;
  nextCwd: string;
  nextUnquotedTilde: boolean;
};

/** Composes two literal cwd overrides while preserving leading tilde state. */
export function joinCwdOverride(options: Readonly<JoinCwdOverrideOptions>): {
  cwdOverride: string;
  cwdOverrideUnquotedTilde: boolean;
} {
  const { parentCwd, parentUnquotedTilde, nextCwd, nextUnquotedTilde } =
    options;
  if (nextUnquotedTilde || nextCwd.startsWith("/")) {
    return {
      cwdOverride: nextCwd,
      cwdOverrideUnquotedTilde: nextUnquotedTilde,
    };
  }
  if (parentCwd === undefined) {
    return { cwdOverride: nextCwd, cwdOverrideUnquotedTilde: false };
  }
  return {
    cwdOverride: posix.join(parentCwd, nextCwd),
    cwdOverrideUnquotedTilde: parentUnquotedTilde,
  };
}

/** Attaches context `cwdOverride` to a literal action, or fails if unknown. */
export function attachCommandContext(
  options: Readonly<{ action: ShellAction; ctx: CommandContext }>,
): ShellAction {
  const { action, ctx } = options;
  if (ctx.hasUnresolvedCwd) {
    return makeUnresolvedActionFromReason({
      label: action.label,
      reason: `Blocked ${action.label}: working directory context changed ambiguously.`,
    });
  }
  if (action.cwdOverride === undefined && ctx.cwdOverride !== undefined) {
    return {
      ...action,
      cwdOverride: ctx.cwdOverride,
      cwdOverrideUnquotedTilde: ctx.cwdOverrideUnquotedTilde,
    };
  }
  return { ...action };
}

/** Options for applying a `-C`, `--chdir`, or `-D` directory flag. */
export type ApplyChdirOptionOptions = {
  ctx: CommandContext;
  valueWord: ShellWord | undefined;
  valueText: string | undefined;
  preserveTilde: boolean;
};

/** Applies a `-C`/`--chdir`/`-D` directory option onto `ctx`. */
export function applyChdirOption(
  options: Readonly<ApplyChdirOptionOptions>,
): CommandContext {
  const { ctx, valueWord, valueText, preserveTilde } = options;
  if (
    valueWord === undefined ||
    isDynamicWord(valueWord) ||
    valueText === undefined
  ) {
    return { ...ctx, hasUnresolvedCwd: true };
  }
  const joined = joinCwdOverride({
    parentCwd: ctx.cwdOverride,
    parentUnquotedTilde: ctx.cwdOverrideUnquotedTilde ?? false,
    nextCwd: valueText,
    nextUnquotedTilde: preserveTilde && valueWord.hasLeadingUnquotedTilde,
  });
  return { ...ctx, ...joined };
}

/** Flags `GIT_DIR=` or `GIT_WORK_TREE=` assignments as ambiguous cwd. */
export function applyGitEnvAssignment(
  options: Readonly<{ word: ShellWord; ctx: CommandContext }>,
): CommandContext {
  const { word, ctx } = options;
  if (
    word.value.startsWith("GIT_DIR=") ||
    word.value.startsWith("GIT_WORK_TREE=")
  ) {
    return { ...ctx, hasUnresolvedCwd: true };
  }
  return ctx;
}

/** Checks whether a wrapper argument sets an environment variable. */
export function isWrapperAssignment(word: Readonly<ShellWord>): boolean {
  return word.isAssignment || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.value);
}

/** Options for recording a wrapper option that this parser does not know. */
export type RecordUnrecognizedWrapperOptionOptions = {
  wrapper: string;
  remaining: readonly ShellWord[];
  ctx: CommandContext;
  extra: ShellAction[];
};

/** Records an unrecognized wrapper option when risky commands follow. */
export function recordUnrecognizedWrapperOption(
  options: Readonly<RecordUnrecognizedWrapperOptionOptions>,
): void {
  const { wrapper, remaining, ctx, extra } = options;
  const hasBuildGuardedWord = remaining.some((word) => {
    const name = basenameToListedName(commandBasename(word));
    return (
      BUILD_GUARDED_COMMANDS.has(name) || SUBCOMMAND_PROGRAM_PATTERN.test(name)
    );
  });
  if (ctx.policy === "build" && hasBuildGuardedWord) {
    extra.push(
      createBuildRefusalFromLabel({
        label: `unrecognized ${wrapper} option before a guarded command`,
      }),
    );
  }
  if (containsRiskyWord(remaining)) {
    extra.push(
      makeUnresolvedActionFromReason({
        label: wrapper,
        reason: `Blocked unrecognized ${wrapper} option before risky command.`,
      }),
    );
  }
}

/** Skips trailing `NAME=VALUE` wrapper arguments, flagging Git env vars. */
export function skipTrailingAssignments(
  options: Readonly<{
    args: readonly ShellWord[];
    startIndex: number;
    ctx: CommandContext;
    isAssignment: (
      options: Readonly<{ word: ShellWord; ctx: CommandContext }>,
    ) => boolean;
  }>,
): { rest: ShellWord[]; ctx: CommandContext } {
  const tail = options.args.slice(options.startIndex);
  const firstNonAssignment = tail.findIndex((word) => {
    return !options.isAssignment({ word, ctx: options.ctx });
  });
  const leadingAssignments =
    firstNonAssignment === -1 ? tail : tail.slice(0, firstNonAssignment);
  const nextCtx = leadingAssignments.reduce<CommandContext>(
    (currentCtx, word) => {
      return applyGitEnvAssignment({ word, ctx: currentCtx });
    },
    { ...options.ctx },
  );
  return {
    rest: firstNonAssignment === -1 ? [] : tail.slice(firstNonAssignment),
    ctx: nextCtx,
  };
}
