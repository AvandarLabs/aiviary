import type { ShellAction, ShellWord } from "../safety.types.ts";
import { unwrapEnv } from "./envWrapperHelpers.ts";
import { unwrapSudo } from "./sudoWrapperHelpers.ts";
import {
  applyGitEnvAssignment,
  commandNameInContext,
  isDynamicWord,
  recordUnrecognizedWrapperOption,
  type CommandContext,
} from "./wrapperContextHelpers.ts";

type SimpleWrapperSpec = {
  shortBool: Set<string>;
  shortValue: Set<string>;
  longBool: Set<string>;
  longValue: Set<string>;
  skipsPositional: number;
};

const _SIMPLE_WRAPPER_SPECS: Record<string, SimpleWrapperSpec> = {
  builtin: {
    shortBool: new Set(),
    shortValue: new Set(),
    longBool: new Set(),
    longValue: new Set(),
    skipsPositional: 0,
  },
  command: {
    shortBool: new Set(["p"]),
    shortValue: new Set(),
    longBool: new Set(),
    longValue: new Set(),
    skipsPositional: 0,
  },
  exec: {
    shortBool: new Set(["c", "l"]),
    shortValue: new Set(["a"]),
    longBool: new Set(),
    longValue: new Set(),
    skipsPositional: 0,
  },
  nohup: {
    shortBool: new Set(),
    shortValue: new Set(),
    longBool: new Set(["--help", "--version"]),
    longValue: new Set(),
    skipsPositional: 0,
  },
  nice: {
    shortBool: new Set(),
    shortValue: new Set(["n"]),
    longBool: new Set(["--help", "--version"]),
    longValue: new Set(["--adjustment"]),
    skipsPositional: 0,
  },
  timeout: {
    shortBool: new Set(["v", "f", "p"]),
    shortValue: new Set(["k", "s"]),
    longBool: new Set([
      "--preserve-status",
      "--foreground",
      "--verbose",
      "--help",
      "--version",
    ]),
    longValue: new Set(["--kill-after", "--signal"]),
    skipsPositional: 1,
  },
};

/** Matches an assignment in front of a command: `A=1`, `A+=1`, or `a[0]=1`. */
const _BASH_ASSIGNMENT_PATTERN = /^[A-Za-z_]\w*(?:\[.*\])?\+?=/s;

/** Matches the first word of `a[b c]=1`, where the subscript has a space. */
const _OPEN_SUBSCRIPT_PATTERN = /^[A-Za-z_]\w*\[[^\]]*$/;

type SimpleOptionStep =
  | { status: "continue"; nextIndex: number }
  | { status: "skip" }
  | { status: "unknown" };

/** Parses one short option cluster for a simple command wrapper. */
function _stepSimpleWrapperShortCluster(
  options: Readonly<{
    name: string;
    flagToken: string;
    spec: SimpleWrapperSpec;
    index: number;
  }>,
): SimpleOptionStep {
  const { name, flagToken, spec, index } = options;
  const chars = flagToken.slice(1);
  if (name === "command" && /[vV]/.test(chars)) {
    const validLookup = [...chars].every((character) => {
      return character === "p" || character === "v" || character === "V";
    });
    return validLookup ? { status: "skip" } : { status: "unknown" };
  }
  let charIndex = 0;
  while (charIndex < chars.length) {
    const flagChar = chars[charIndex] ?? "";
    if (spec.shortBool.has(flagChar)) {
      charIndex += 1;
      continue;
    }
    if (spec.shortValue.has(flagChar)) {
      const hasAttached = charIndex + 1 < chars.length;
      return { status: "continue", nextIndex: index + (hasAttached ? 1 : 2) };
    }
    return { status: "unknown" };
  }
  return { status: "continue", nextIndex: index + 1 };
}

/** Parses one flag token for a simple command prefix wrapper. */
function _stepSimpleWrapperOption(
  options: Readonly<{
    name: string;
    word: ShellWord;
    spec: SimpleWrapperSpec;
    index: number;
  }>,
): SimpleOptionStep {
  const { name, word, spec, index } = options;
  const wordValue = word.value;
  if (isDynamicWord(word)) {
    return { status: "unknown" };
  }
  if (name === "nice" && /^--?\d+$/.test(wordValue)) {
    return { status: "continue", nextIndex: index + 1 };
  }
  if (!wordValue.startsWith("--")) {
    return _stepSimpleWrapperShortCluster({
      name,
      flagToken: wordValue,
      spec,
      index,
    });
  }
  const equalsIndex = wordValue.indexOf("=");
  const flagName =
    equalsIndex === -1 ? wordValue : wordValue.slice(0, equalsIndex);
  if (spec.longBool.has(flagName)) {
    return { status: "continue", nextIndex: index + 1 };
  }
  if (spec.longValue.has(flagName)) {
    return {
      status: "continue",
      nextIndex: index + (equalsIndex === -1 ? 2 : 1),
    };
  }
  return { status: "unknown" };
}

type ScanSimpleWrapperOptions = {
  name: string;
  args: readonly ShellWord[];
  spec: SimpleWrapperSpec;
  index: number;
  ctx: CommandContext;
  extra: ShellAction[];
};

/** Recursively scans leading options of a simple wrapper command. */
function _scanSimpleWrapperAt(options: Readonly<ScanSimpleWrapperOptions>): {
  rest: ShellWord[];
  skipCommand: boolean;
} {
  const { name, args, spec, index, ctx, extra } = options;
  const word = args[index];
  const wordValue = word?.value ?? "";
  if (word === undefined || wordValue === "--") {
    const startAfterFlags = index + (wordValue === "--" ? 1 : 0);
    const finalIndex =
      spec.skipsPositional > 0 && startAfterFlags < args.length
        ? startAfterFlags + spec.skipsPositional
        : startAfterFlags;
    return { rest: args.slice(finalIndex), skipCommand: false };
  }
  if (!wordValue.startsWith("-") || wordValue === "-") {
    const finalIndex =
      spec.skipsPositional > 0 && index < args.length
        ? index + spec.skipsPositional
        : index;
    return { rest: args.slice(finalIndex), skipCommand: false };
  }
  const step = _stepSimpleWrapperOption({ name, word, spec, index });
  if (step.status === "skip") {
    return { rest: [], skipCommand: true };
  }
  if (step.status === "unknown") {
    recordUnrecognizedWrapperOption({
      wrapper: name,
      remaining: args.slice(index + 1),
      ctx,
      extra,
    });
    return { rest: [], skipCommand: false };
  }
  return _scanSimpleWrapperAt({
    name,
    args,
    spec,
    index: step.nextIndex,
    ctx,
    extra,
  });
}

/**
 * Counts the words of the assignments in front of a command. The `build` policy
 * also counts the forms that Bash accepts besides `NAME=VALUE`.
 */
function _countAssignmentWords(
  options: Readonly<{ words: readonly ShellWord[]; ctx: CommandContext }>,
): number {
  const { words, ctx } = options;
  let isInSubscript = false;
  const commandIndex = words.findIndex(({ value, isAssignment }) => {
    if (ctx.policy !== "build") {
      return !isAssignment;
    }
    const isInAssignment = isInSubscript || _OPEN_SUBSCRIPT_PATTERN.test(value);
    isInSubscript = isInAssignment && !/\]\+?=/.test(value);
    return !isInAssignment && !_BASH_ASSIGNMENT_PATTERN.test(value);
  });
  return commandIndex === -1 ? words.length : commandIndex;
}

/** Strips leading `NAME=VALUE` assignments, flagging Git env overrides. */
function _stripLeadingAssignments(
  options: Readonly<{ words: readonly ShellWord[]; ctx: CommandContext }>,
): { words: ShellWord[]; ctx: CommandContext } {
  const commandIndex = _countAssignmentWords(options);
  const assignments = options.words.slice(0, commandIndex);
  const nextCtx = assignments.reduce<CommandContext>(
    (currentCtx, word) => {
      return applyGitEnvAssignment({ word, ctx: currentCtx });
    },
    { ...options.ctx },
  );
  return { words: options.words.slice(commandIndex), ctx: nextCtx };
}

/**
 * Strips leading assignments and wrapper prefixes (`env`, `sudo`, `command`,
 * `builtin`, `exec`, `nohup`, `nice`, `timeout`).
 *
 * Called by `shellCommandRuleHelpers` before classifying a simple command.
 */
export function unwrapCommandPrefixes(
  options: Readonly<{
    words: readonly ShellWord[];
    initialCtx: CommandContext;
    onSudoEdit: (
      targets: readonly ShellWord[],
      ctx: Readonly<CommandContext>,
    ) => ShellAction[];
  }>,
): { words: ShellWord[]; ctx: CommandContext; extra: ShellAction[] } {
  let current = [...options.words];
  let ctx: CommandContext = { ...options.initialCtx };
  const extra: ShellAction[] = [];
  let steps = 0;
  while (current.length > 0 && steps < 16) {
    steps += 1;
    const stripped = _stripLeadingAssignments({ words: current, ctx });
    current = stripped.words;
    ctx = stripped.ctx;
    const head = current[0];
    if (head === undefined) {
      break;
    }
    const name = commandNameInContext({ word: head, ctx });
    if (name === "env" || name === "sudo") {
      const unwrapped =
        name === "env"
          ? unwrapEnv({ args: current.slice(1), ctx })
          : unwrapSudo({
              args: current.slice(1),
              ctx,
              onEditTargets: options.onSudoEdit,
            });
      current = unwrapped.rest;
      ctx = unwrapped.ctx;
      extra.push(...unwrapped.extra);
      continue;
    }
    const spec = _SIMPLE_WRAPPER_SPECS[name];
    if (spec === undefined) {
      break;
    }
    const unwrapped = _scanSimpleWrapperAt({
      name,
      args: current.slice(1),
      spec,
      index: 0,
      ctx,
      extra,
    });
    if (unwrapped.skipCommand) {
      return { words: [], ctx, extra };
    }
    current = unwrapped.rest;
  }
  return { words: current, ctx, extra };
}
