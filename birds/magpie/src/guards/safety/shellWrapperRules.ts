import { posix } from "node:path";
import type { ShellAction, ShellWord } from "./safety.types.ts";

/** Context inherited across unwrapped wrappers and linear `cd` chains. */
export type CommandContext = {
  cwdOverride?: string;
  cwdOverrideUnquotedTilde?: boolean;
  hasUnresolvedCwd: boolean;
  parseNested: (script: string, ctx: Readonly<CommandContext>) => ShellAction[];
};

const _ENV_BOOL_FLAGS = new Set([
  "-i",
  "--ignore-environment",
  "-0",
  "--null",
  "-v",
  "--debug",
  "-",
]);
const _ENV_VALUE_FLAGS = new Set([
  "-u",
  "--unset",
  "-C",
  "--chdir",
  "-P",
  "-S",
  "--split-string",
  "--argv0",
]);
const _SUDO_BOOL_FLAGS = new Set([
  "-A",
  "--askpass",
  "-b",
  "--background",
  "-E",
  "--preserve-env",
  "-H",
  "--set-home",
  "-i",
  "--login",
  "-K",
  "--remove-timestamp",
  "-k",
  "--reset-timestamp",
  "-l",
  "--list",
  "-n",
  "--non-interactive",
  "-P",
  "--preserve-groups",
  "-S",
  "--stdin",
  "-s",
  "--shell",
  "-V",
  "--version",
  "-v",
  "--validate",
  "-B",
  "--bell",
  "-N",
  "--no-update",
]);
const _SUDO_VALUE_FLAGS = new Set([
  "-C",
  "--close-from",
  "-D",
  "--chdir",
  "-g",
  "--group",
  "-h",
  "--host",
  "-p",
  "--prompt",
  "-R",
  "--chroot",
  "-r",
  "--role",
  "-t",
  "--type",
  "-T",
  "--command-timeout",
  "-U",
  "--other-user",
  "-u",
  "--user",
]);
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
]);

/** Builds an `unresolved` action with a concise block reason. */
export function createUnresolvedAction(
  label: string,
  reason: string,
): ShellAction {
  return {
    kind: "unresolved",
    label,
    destructive: true,
    alwaysConfirm: false,
    reason,
  };
}

/** Extracts the executable basename from a command word. */
export function commandBasename(word: Readonly<ShellWord>): string {
  return posix.basename(word.value);
}

/** Checks whether a word contains any unresolvable expansion or glob. */
export function isDynamicWord(word: Readonly<ShellWord>): boolean {
  return word.hasExpansion || word.hasGlob || word.hasUnresolvedTilde;
}

/** Checks whether any word in `words` names a recognized risky command. */
export function containsRiskyWord(words: readonly ShellWord[]): boolean {
  return words.some((word) => {
    return _RISKY_BASENAMES.has(commandBasename(word));
  });
}

/** Composes two literal cwd overrides while preserving leading tilde state. */
export function joinCwdOverride(
  options: Readonly<{
    parentCwd: string | undefined;
    parentUnquotedTilde: boolean;
    nextCwd: string;
    nextUnquotedTilde: boolean;
  }>,
): { cwdOverride: string; cwdOverrideUnquotedTilde: boolean } {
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

/** Attaches context `cwdOverride` to a literal action, or fails if cwd unknown. */
export function attachCommandContext(
  action: ShellAction,
  ctx: Readonly<CommandContext>,
): ShellAction {
  if (ctx.hasUnresolvedCwd) {
    return createUnresolvedAction(
      action.label,
      `Blocked ${action.label}: working directory context changed ambiguously.`,
    );
  }
  if (action.cwdOverride === undefined && ctx.cwdOverride !== undefined) {
    return {
      ...action,
      cwdOverride: ctx.cwdOverride,
      cwdOverrideUnquotedTilde: ctx.cwdOverrideUnquotedTilde,
    };
  }
  return action;
}

/** Applies a `-C`/`--chdir`/`-D` directory option onto `ctx`. */
export function applyChdirOption(
  options: Readonly<{
    ctx: Readonly<CommandContext>;
    valueWord: ShellWord | undefined;
    valText: string | undefined;
    preserveTilde: boolean;
  }>,
): CommandContext {
  const { ctx, valueWord, valText, preserveTilde } = options;
  if (
    valueWord === undefined ||
    isDynamicWord(valueWord) ||
    valText === undefined
  ) {
    return { ...ctx, hasUnresolvedCwd: true };
  }
  const joined = joinCwdOverride({
    parentCwd: ctx.cwdOverride,
    parentUnquotedTilde: ctx.cwdOverrideUnquotedTilde ?? false,
    nextCwd: valText,
    nextUnquotedTilde: preserveTilde && valueWord.hasLeadingUnquotedTilde,
  });
  return { ...ctx, ...joined };
}

/** Processes one `env` flag token, returning next index, updated ctx, and extras. */
function _stepEnvOption(
  options: Readonly<{
    word: ShellWord;
    nextWord: ShellWord | undefined;
    index: number;
    ctx: CommandContext;
    extra: ShellAction[];
  }>,
): { handled: boolean; nextIndex: number; ctx: CommandContext } {
  const { word, nextWord, index, ctx, extra } = options;
  if (_ENV_BOOL_FLAGS.has(word.value) || /^-[i0v]+$/.test(word.value)) {
    return { handled: true, nextIndex: index + 1, ctx };
  }
  const eqIdx = word.value.indexOf("=");
  const flagName = eqIdx === -1 ? word.value : word.value.slice(0, eqIdx);
  if (_ENV_VALUE_FLAGS.has(flagName)) {
    const valueWord = eqIdx === -1 ? nextWord : word;
    const valText =
      eqIdx === -1 ? valueWord?.value : word.value.slice(eqIdx + 1);
    let nextCtx = ctx;
    if (flagName === "-C" || flagName === "--chdir") {
      nextCtx = applyChdirOption({
        ctx,
        valueWord,
        valText,
        preserveTilde: eqIdx === -1,
      });
    } else if (flagName === "-S" || flagName === "--split-string") {
      if (
        valueWord === undefined ||
        isDynamicWord(valueWord) ||
        valText === undefined
      ) {
        extra.push(
          createUnresolvedAction(
            "env -S",
            "Blocked env -S with unresolved command.",
          ),
        );
      } else {
        extra.push(...nextCtx.parseNested(valText, nextCtx));
      }
    }
    return {
      handled: true,
      nextIndex: index + (eqIdx === -1 ? 2 : 1),
      ctx: nextCtx,
    };
  }
  if (/^-[uCPS].+/.test(word.value)) {
    const nextCtx = word.value.startsWith("-C")
      ? applyChdirOption({
          ctx,
          valueWord: word,
          valText: word.value.slice(2),
          preserveTilde: false,
        })
      : ctx;
    return { handled: true, nextIndex: index + 1, ctx: nextCtx };
  }
  const isSignalFlag =
    flagName.startsWith("--block-signal") ||
    flagName.startsWith("--default-signal") ||
    flagName.startsWith("--ignore-signal");
  return isSignalFlag
    ? { handled: true, nextIndex: index + 1, ctx }
    : { handled: false, nextIndex: index, ctx };
}

/** Records an unrecognized wrapper option when risky commands follow. */
function _recordUnrecognizedWrapperOption(
  wrapper: string,
  remaining: readonly ShellWord[],
  extra: ShellAction[],
): void {
  if (containsRiskyWord(remaining)) {
    extra.push(
      createUnresolvedAction(
        wrapper,
        `Blocked unrecognized ${wrapper} option before risky command.`,
      ),
    );
  }
}

/** Skips trailing `NAME=VALUE` wrapper arguments after `--` or options. */
function _skipTrailingAssignments(
  args: readonly ShellWord[],
  startIndex: number,
): ShellWord[] {
  let index = startIndex;
  while (index < args.length && args[index]?.isAssignment) {
    index += 1;
  }
  return args.slice(index);
}

/** Unwraps `env` wrapper options and assignments, updating cwd context. */
function _unwrapEnv(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): { rest: ShellWord[]; ctx: CommandContext; extra: ShellAction[] } {
  let index = 0;
  let nextCtx: CommandContext = { ...ctx };
  const extra: ShellAction[] = [];
  while (index < args.length) {
    const word = args[index];
    if (word === undefined || word.value === "--") {
      index += word?.value === "--" ? 1 : 0;
      break;
    }
    if (word.isAssignment) {
      if (
        word.value.startsWith("GIT_DIR=") ||
        word.value.startsWith("GIT_WORK_TREE=")
      ) {
        nextCtx = { ...nextCtx, hasUnresolvedCwd: true };
      }
      index += 1;
      continue;
    }
    if (!word.value.startsWith("-")) {
      break;
    }
    const step = _stepEnvOption({
      word,
      nextWord: args[index + 1],
      index,
      ctx: nextCtx,
      extra,
    });
    if (!step.handled) {
      _recordUnrecognizedWrapperOption("env", args.slice(index + 1), extra);
      return { rest: [], ctx: nextCtx, extra };
    }
    nextCtx = step.ctx;
    index = step.nextIndex;
  }
  return { rest: _skipTrailingAssignments(args, index), ctx: nextCtx, extra };
}

/** Processes one `sudo` flag token, updating cwd or edit mode. */
function _stepSudoOption(
  options: Readonly<{
    word: ShellWord;
    nextWord: ShellWord | undefined;
    index: number;
    ctx: CommandContext;
  }>,
): {
  handled: boolean;
  nextIndex: number;
  ctx: CommandContext;
  isEdit: boolean;
} {
  const { word, nextWord, index, ctx } = options;
  if (word.value === "-e" || word.value === "--edit") {
    return { handled: true, nextIndex: index + 1, ctx, isEdit: true };
  }
  const eqIdx = word.value.indexOf("=");
  const flagName = eqIdx === -1 ? word.value : word.value.slice(0, eqIdx);
  if (
    _SUDO_BOOL_FLAGS.has(flagName) ||
    /^-[AbEHiKklLnPSsVvBN]+$/.test(word.value)
  ) {
    return { handled: true, nextIndex: index + 1, ctx, isEdit: false };
  }
  if (_SUDO_VALUE_FLAGS.has(flagName)) {
    const valueWord = eqIdx === -1 ? nextWord : word;
    const valText =
      eqIdx === -1 ? valueWord?.value : word.value.slice(eqIdx + 1);
    const nextCtx =
      flagName === "-R" || flagName === "--chroot"
        ? { ...ctx, hasUnresolvedCwd: true }
        : flagName === "-D" || flagName === "--chdir"
          ? applyChdirOption({
              ctx,
              valueWord,
              valText,
              preserveTilde: eqIdx === -1,
            })
          : ctx;
    return {
      handled: true,
      nextIndex: index + (eqIdx === -1 ? 2 : 1),
      ctx: nextCtx,
      isEdit: false,
    };
  }
  if (/^-[CDghpRrtTUu].+/.test(word.value)) {
    const nextCtx = word.value.startsWith("-R")
      ? { ...ctx, hasUnresolvedCwd: true }
      : word.value.startsWith("-D")
        ? applyChdirOption({
            ctx,
            valueWord: word,
            valText: word.value.slice(2),
            preserveTilde: false,
          })
        : ctx;
    return { handled: true, nextIndex: index + 1, ctx: nextCtx, isEdit: false };
  }
  return { handled: false, nextIndex: index, ctx, isEdit: false };
}

/** Unwraps `sudo` wrapper options and assignments, handling `-e` and `-D`. */
function _unwrapSudo(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
  onEditTargets: (
    targets: readonly ShellWord[],
    nextCtx: Readonly<CommandContext>,
  ) => ShellAction[],
): { rest: ShellWord[]; ctx: CommandContext; extra: ShellAction[] } {
  let index = 0;
  let nextCtx: CommandContext = { ...ctx };
  let isEditMode = false;
  const extra: ShellAction[] = [];
  while (index < args.length) {
    const word = args[index];
    if (word === undefined || word.value === "--") {
      index += word?.value === "--" ? 1 : 0;
      break;
    }
    if (!word.value.startsWith("-") || word.value === "-") {
      break;
    }
    const step = _stepSudoOption({
      word,
      nextWord: args[index + 1],
      index,
      ctx: nextCtx,
    });
    if (!step.handled) {
      _recordUnrecognizedWrapperOption("sudo", args.slice(index + 1), extra);
      return { rest: [], ctx: nextCtx, extra };
    }
    isEditMode = isEditMode || step.isEdit;
    nextCtx = step.ctx;
    index = step.nextIndex;
  }
  const rest = _skipTrailingAssignments(args, index);
  return isEditMode
    ? {
        rest: [],
        ctx: nextCtx,
        extra: [...extra, ...onEditTargets(rest, nextCtx)],
      }
    : { rest, ctx: nextCtx, extra };
}

/** Unwraps `command`, `exec`, `nohup`, `nice`, and `timeout` wrappers. */
function _unwrapSimpleWrapper(
  name: string,
  args: readonly ShellWord[],
): { rest: ShellWord[]; skipCommand: boolean } {
  let index = 0;
  while (index < args.length) {
    const val = args[index]?.value ?? "";
    if (name === "command" && (val === "-v" || val === "-V")) {
      return { rest: [], skipCommand: true };
    }
    if (val === "--") {
      index += 1;
      break;
    }
    if (!val.startsWith("-")) {
      break;
    }
    const takesArg =
      (name === "exec" && val === "-a") ||
      (name === "nice" && val === "-n") ||
      (name === "timeout" &&
        (val === "-k" ||
          val === "-s" ||
          val === "--kill-after" ||
          val === "--signal"));
    index += takesArg ? 2 : 1;
  }
  if (name === "timeout" && index < args.length) {
    index += 1;
  }
  return { rest: args.slice(index), skipCommand: false };
}

/** Strips leading `NAME=VALUE` assignments, flagging Git env overrides. */
function _stripLeadingAssignments(
  words: ShellWord[],
  ctx: Readonly<CommandContext>,
): CommandContext {
  let nextCtx: CommandContext = { ...ctx };
  while (words.length > 0 && words[0]?.isAssignment) {
    const assign = words.shift();
    if (
      assign !== undefined &&
      (assign.value.startsWith("GIT_DIR=") ||
        assign.value.startsWith("GIT_WORK_TREE="))
    ) {
      nextCtx = { ...nextCtx, hasUnresolvedCwd: true };
    }
  }
  return nextCtx;
}

/** Strips leading shell assignments and wrapper prefixes (`env`, `sudo`, etc.). */
export function unwrapCommandPrefixes(
  words: readonly ShellWord[],
  initialCtx: Readonly<CommandContext>,
  onSudoEdit: (
    targets: readonly ShellWord[],
    ctx: Readonly<CommandContext>,
  ) => ShellAction[],
): { words: ShellWord[]; ctx: CommandContext; extra: ShellAction[] } {
  let current = [...words];
  let ctx: CommandContext = { ...initialCtx };
  const extra: ShellAction[] = [];
  let steps = 0;
  while (current.length > 0 && steps < 16) {
    steps += 1;
    ctx = _stripLeadingAssignments(current, ctx);
    const head = current[0];
    if (head === undefined) {
      break;
    }
    const name = commandBasename(head);
    if (name === "env" || name === "sudo") {
      const res =
        name === "env"
          ? _unwrapEnv(current.slice(1), ctx)
          : _unwrapSudo(current.slice(1), ctx, onSudoEdit);
      current = res.rest;
      ctx = res.ctx;
      extra.push(...res.extra);
      continue;
    }
    if (!["command", "exec", "nohup", "nice", "timeout"].includes(name)) {
      break;
    }
    const res = _unwrapSimpleWrapper(name, current.slice(1));
    if (res.skipCommand) {
      return { words: [], ctx, extra };
    }
    current = res.rest;
  }
  return { words: current, ctx, extra };
}
