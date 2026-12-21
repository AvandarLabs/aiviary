import { posix } from "node:path";
import type { ShellAction, ShellWord } from "./safety.types.ts";
import { tokenizeShell } from "./shellTokenizer.ts";
import type { ShellToken } from "./shellTokenizer.ts";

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

const _ENV_SHORT_BOOL = new Set(["i", "0", "v"]);
const _ENV_SHORT_VALUE = new Set(["u", "C", "P", "S"]);
const _SUDO_SHORT_BOOL = new Set([
  "A",
  "b",
  "E",
  "e",
  "H",
  "i",
  "K",
  "k",
  "l",
  "n",
  "P",
  "S",
  "s",
  "V",
  "v",
  "B",
  "N",
]);
const _SUDO_SHORT_VALUE = new Set([
  "C",
  "D",
  "g",
  "h",
  "p",
  "R",
  "r",
  "t",
  "T",
  "U",
  "u",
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
  action: Readonly<ShellAction>,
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
  return { ...action };
}

/** Options for applying a `-C`, `--chdir`, or `-D` directory flag. */
export type ApplyChdirOptionOptions = {
  ctx: Readonly<CommandContext>;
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

type EnvSplitStringInput = {
  valueWord: ShellWord | undefined;
  valueText: string | undefined;
};

type EnvOptionStep = {
  handled: boolean;
  nextIndex: number;
  ctx: CommandContext;
  splitString?: EnvSplitStringInput;
};

type ApplyEnvValueFlagOptions = {
  isChdir: boolean;
  isSplitString: boolean;
  valueWord: ShellWord | undefined;
  valueText: string | undefined;
  preserveTilde: boolean;
  nextIndex: number;
  ctx: CommandContext;
};

type StepWrapperOptionOptions = {
  word: ShellWord;
  nextWord: ShellWord | undefined;
  index: number;
  ctx: CommandContext;
};

/** Applies one `env` value option (`-C`/`--chdir`, `-S`/`--split-string`). */
function _applyEnvValueFlag(
  options: Readonly<ApplyEnvValueFlagOptions>,
): EnvOptionStep {
  const { isChdir, isSplitString, valueWord, valueText, preserveTilde } =
    options;
  if (isChdir) {
    return {
      handled: true,
      nextIndex: options.nextIndex,
      ctx: applyChdirOption({
        ctx: options.ctx,
        valueWord,
        valueText,
        preserveTilde,
      }),
    };
  }
  if (isSplitString) {
    return {
      handled: true,
      nextIndex: options.nextIndex,
      ctx: options.ctx,
      splitString: { valueWord, valueText },
    };
  }
  return { handled: true, nextIndex: options.nextIndex, ctx: options.ctx };
}

/** Parses a clustered short `env` flag token such as `-iS` or `-S"cmd"`. */
function _parseEnvShortCluster(
  options: Readonly<StepWrapperOptionOptions>,
): EnvOptionStep {
  const { word, nextWord, index, ctx } = options;
  const chars = word.value.slice(1);
  let charIndex = 0;
  while (charIndex < chars.length) {
    const flagChar = chars[charIndex] ?? "";
    if (_ENV_SHORT_BOOL.has(flagChar)) {
      charIndex += 1;
      continue;
    }
    if (!_ENV_SHORT_VALUE.has(flagChar)) {
      return { handled: false, nextIndex: index, ctx };
    }
    const attached = chars.slice(charIndex + 1);
    const hasAttached = attached.length > 0;
    return _applyEnvValueFlag({
      isChdir: flagChar === "C",
      isSplitString: flagChar === "S",
      valueWord: hasAttached ? word : nextWord,
      valueText: hasAttached ? attached : nextWord?.value,
      preserveTilde: !hasAttached,
      nextIndex: index + (hasAttached ? 1 : 2),
      ctx,
    });
  }
  return { handled: true, nextIndex: index + 1, ctx };
}

/** Processes one `env` flag token, updating index, context, and `-S`. */
function _stepEnvOption(
  options: Readonly<StepWrapperOptionOptions>,
): EnvOptionStep {
  const { word, nextWord, index, ctx } = options;
  if (_ENV_BOOL_FLAGS.has(word.value)) {
    return { handled: true, nextIndex: index + 1, ctx };
  }
  if (!word.value.startsWith("--") && word.value.length > 1) {
    return _parseEnvShortCluster({ word, nextWord, index, ctx });
  }
  const equalsIndex = word.value.indexOf("=");
  const flagName =
    equalsIndex === -1 ? word.value : word.value.slice(0, equalsIndex);
  if (_ENV_VALUE_FLAGS.has(flagName)) {
    return _applyEnvValueFlag({
      isChdir: flagName === "--chdir",
      isSplitString: flagName === "--split-string",
      valueWord: equalsIndex === -1 ? nextWord : word,
      valueText:
        equalsIndex === -1
          ? nextWord?.value
          : word.value.slice(equalsIndex + 1),
      preserveTilde: equalsIndex === -1,
      nextIndex: index + (equalsIndex === -1 ? 2 : 1),
      ctx,
    });
  }
  const isSignalFlag =
    flagName.startsWith("--block-signal") ||
    flagName.startsWith("--default-signal") ||
    flagName.startsWith("--ignore-signal");
  return isSignalFlag
    ? { handled: true, nextIndex: index + 1, ctx }
    : { handled: false, nextIndex: index, ctx };
}

/** Extracts split words and nested commands from tokenized `env -S`. */
function _collectEnvSplitWords(
  tokens: readonly ShellToken[],
  ctx: Readonly<CommandContext>,
  extra: ShellAction[],
): ShellWord[] {
  const splitWords: ShellWord[] = [];
  tokens.forEach((token) => {
    if (token.kind === "word") {
      token.word.embeddedCommands.forEach((script) => {
        extra.push(...ctx.parseNested(script, ctx));
      });
      splitWords.push(token.word);
    }
  });
  return splitWords;
}

/** Validates raw `env -S` split-string text before tokenizing it. */
function _validateEnvSplitText(
  splitString: Readonly<EnvSplitStringInput>,
  splitCount: number,
  extra: ShellAction[],
): string | undefined {
  if (splitCount > 8) {
    extra.push(
      createUnresolvedAction("env -S", "Blocked deeply nested env -S."),
    );
    return undefined;
  }
  if (
    splitString.valueWord === undefined ||
    isDynamicWord(splitString.valueWord) ||
    splitString.valueText === undefined ||
    /\\[_s#cftnrv$]/.test(splitString.valueText)
  ) {
    extra.push(
      createUnresolvedAction(
        "env -S",
        "Blocked env -S with unresolved command.",
      ),
    );
    return undefined;
  }
  return splitString.valueText;
}

/** Records nested actions when an `env -S` string contains shell operators. */
function _handleCompoundEnvSplit(
  valueText: string,
  remaining: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
  extra: ShellAction[],
): void {
  extra.push(...ctx.parseNested(valueText, ctx));
  if (remaining.length > 0) {
    extra.push(
      createUnresolvedAction(
        "env -S",
        "Blocked env -S with trailing arguments after compound command.",
      ),
    );
  }
}

type ExpandEnvSplitStringOptions = {
  splitString: Readonly<EnvSplitStringInput>;
  splitCount: number;
  remaining: readonly ShellWord[];
  ctx: Readonly<CommandContext>;
  extra: ShellAction[];
};

/** Expands an `env -S` / `--split-string` value into queued words/actions. */
function _expandEnvSplitString(
  options: Readonly<ExpandEnvSplitStringOptions>,
): { ok: true; nextQueue: ShellWord[] } | { ok: false } {
  const { splitString, splitCount, remaining, ctx, extra } = options;
  const valueText = _validateEnvSplitText(splitString, splitCount, extra);
  if (valueText === undefined) {
    return { ok: false };
  }
  const tokenized = tokenizeShell(valueText);
  if (!tokenized.ok) {
    extra.push(
      createUnresolvedAction("env -S", `Blocked env -S: ${tokenized.reason}`),
    );
    return { ok: false };
  }
  const hasOnlyWords =
    tokenized.embeddedFromHeredocs.length === 0 &&
    tokenized.tokens.every((token) => {
      return token.kind === "word";
    });
  if (!hasOnlyWords) {
    _handleCompoundEnvSplit(valueText, remaining, ctx, extra);
    return { ok: false };
  }
  return {
    ok: true,
    nextQueue: [
      ..._collectEnvSplitWords(tokenized.tokens, ctx, extra),
      ...remaining,
    ],
  };
}

/** Flags `GIT_DIR=` or `GIT_WORK_TREE=` assignments as ambiguous cwd. */
function _applyGitEnvAssignment(
  word: Readonly<ShellWord>,
  ctx: CommandContext,
): CommandContext {
  if (
    word.value.startsWith("GIT_DIR=") ||
    word.value.startsWith("GIT_WORK_TREE=")
  ) {
    return { ...ctx, hasUnresolvedCwd: true };
  }
  return ctx;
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

/** Checks whether a wrapper argument sets an environment variable. */
function _isWrapperAssignment(word: Readonly<ShellWord>): boolean {
  return word.isAssignment || /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.value);
}

/** Skips trailing `NAME=VALUE` wrapper arguments, flagging Git env vars. */
function _skipTrailingAssignments(
  args: readonly ShellWord[],
  startIndex: number,
  ctx: Readonly<CommandContext>,
): { rest: ShellWord[]; ctx: CommandContext } {
  let index = startIndex;
  let nextCtx: CommandContext = { ...ctx };
  while (index < args.length) {
    const word = args[index];
    if (word === undefined || !_isWrapperAssignment(word)) {
      break;
    }
    nextCtx = _applyGitEnvAssignment(word, nextCtx);
    index += 1;
  }
  return { rest: args.slice(index), ctx: nextCtx };
}

type EnvLoopState = {
  queue: ShellWord[];
  index: number;
  splitCount: number;
  ctx: CommandContext;
  extra: ShellAction[];
};

/** Advances `_unwrapEnv` by one option token, returning `true` to continue. */
function _advanceEnvOption(word: ShellWord, state: EnvLoopState): boolean {
  const step = _stepEnvOption({
    word,
    nextWord: state.queue[state.index + 1],
    index: state.index,
    ctx: state.ctx,
  });
  if (!step.handled) {
    _recordUnrecognizedWrapperOption(
      "env",
      state.queue.slice(state.index + 1),
      state.extra,
    );
    return false;
  }
  state.ctx = step.ctx;
  if (step.splitString === undefined) {
    state.index = step.nextIndex;
    return true;
  }
  state.splitCount += 1;
  const expanded = _expandEnvSplitString({
    splitString: step.splitString,
    splitCount: state.splitCount,
    remaining: state.queue.slice(step.nextIndex),
    ctx: state.ctx,
    extra: state.extra,
  });
  if (!expanded.ok) {
    return false;
  }
  state.queue = expanded.nextQueue;
  state.index = 0;
  return true;
}

/** Unwraps `env` wrapper options and assignments, updating cwd context. */
function _unwrapEnv(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): { rest: ShellWord[]; ctx: CommandContext; extra: ShellAction[] } {
  const state: EnvLoopState = {
    queue: [...args],
    index: 0,
    splitCount: 0,
    ctx: { ...ctx },
    extra: [],
  };
  while (state.index < state.queue.length) {
    const word = state.queue[state.index];
    if (word === undefined || word.value === "--") {
      state.index += word?.value === "--" ? 1 : 0;
      break;
    }
    if (_isWrapperAssignment(word)) {
      state.ctx = _applyGitEnvAssignment(word, state.ctx);
      state.index += 1;
      continue;
    }
    if (!word.value.startsWith("-")) {
      break;
    }
    if (!_advanceEnvOption(word, state)) {
      return { rest: [], ctx: state.ctx, extra: state.extra };
    }
  }
  const skipped = _skipTrailingAssignments(state.queue, state.index, state.ctx);
  return {
    rest: skipped.rest,
    ctx: skipped.ctx,
    extra: state.extra,
  };
}

type SudoOptionStep = {
  handled: boolean;
  nextIndex: number;
  ctx: CommandContext;
  isEdit: boolean;
};

type ApplySudoValueCtxOptions = {
  isChroot: boolean;
  isChdir: boolean;
  valueWord: ShellWord | undefined;
  valueText: string | undefined;
  preserveTilde: boolean;
  ctx: CommandContext;
};

/** Applies context changes for `sudo` chroot (`-R`) or chdir (`-D`) options. */
function _applySudoValueCtx(
  options: Readonly<ApplySudoValueCtxOptions>,
): CommandContext {
  if (options.isChroot) {
    return { ...options.ctx, hasUnresolvedCwd: true };
  }
  if (options.isChdir) {
    return applyChdirOption({
      ctx: options.ctx,
      valueWord: options.valueWord,
      valueText: options.valueText,
      preserveTilde: options.preserveTilde,
    });
  }
  return options.ctx;
}

/** Parses a clustered short `sudo` flag token such as `-ne` or `-nD dir`. */
function _parseSudoShortCluster(
  options: Readonly<StepWrapperOptionOptions>,
): SudoOptionStep {
  const { word, nextWord, index, ctx } = options;
  const chars = word.value.slice(1);
  let isEdit = false;
  let charIndex = 0;
  while (charIndex < chars.length) {
    const flagChar = chars[charIndex] ?? "";
    if (_SUDO_SHORT_BOOL.has(flagChar)) {
      isEdit = isEdit || flagChar === "e";
      charIndex += 1;
      continue;
    }
    if (!_SUDO_SHORT_VALUE.has(flagChar)) {
      return { handled: false, nextIndex: index, ctx, isEdit: false };
    }
    const attached = chars.slice(charIndex + 1);
    const hasAttached = attached.length > 0;
    return {
      handled: true,
      nextIndex: index + (hasAttached ? 1 : 2),
      ctx: _applySudoValueCtx({
        isChroot: flagChar === "R",
        isChdir: flagChar === "D",
        valueWord: hasAttached ? word : nextWord,
        valueText: hasAttached ? attached : nextWord?.value,
        preserveTilde: !hasAttached,
        ctx,
      }),
      isEdit,
    };
  }
  return { handled: true, nextIndex: index + 1, ctx, isEdit };
}

/** Processes one `sudo` flag token, updating cwd or edit mode. */
function _stepSudoOption(
  options: Readonly<StepWrapperOptionOptions>,
): SudoOptionStep {
  const { word, nextWord, index, ctx } = options;
  if (word.value === "--edit") {
    return { handled: true, nextIndex: index + 1, ctx, isEdit: true };
  }
  if (!word.value.startsWith("--") && word.value.length > 1) {
    return _parseSudoShortCluster({ word, nextWord, index, ctx });
  }
  const equalsIndex = word.value.indexOf("=");
  const flagName =
    equalsIndex === -1 ? word.value : word.value.slice(0, equalsIndex);
  if (_SUDO_BOOL_FLAGS.has(flagName)) {
    return { handled: true, nextIndex: index + 1, ctx, isEdit: false };
  }
  if (_SUDO_VALUE_FLAGS.has(flagName)) {
    return {
      handled: true,
      nextIndex: index + (equalsIndex === -1 ? 2 : 1),
      ctx: _applySudoValueCtx({
        isChroot: flagName === "--chroot",
        isChdir: flagName === "--chdir",
        valueWord: equalsIndex === -1 ? nextWord : word,
        valueText:
          equalsIndex === -1
            ? nextWord?.value
            : word.value.slice(equalsIndex + 1),
        preserveTilde: equalsIndex === -1,
        ctx,
      }),
      isEdit: false,
    };
  }
  return { handled: false, nextIndex: index, ctx, isEdit: false };
}

/** Records an unrecognized `sudo` option failure for edit or command mode. */
function _recordUnrecognizedSudoOption(
  isEditMode: boolean,
  remaining: readonly ShellWord[],
  extra: ShellAction[],
): void {
  if (isEditMode) {
    extra.push(
      createUnresolvedAction(
        "sudo -e",
        "Blocked unrecognized sudo option in edit mode.",
      ),
    );
    return;
  }
  _recordUnrecognizedWrapperOption("sudo", remaining, extra);
}

type FinalizeUnwrappedSudoOptions = {
  args: readonly ShellWord[];
  index: number;
  isEditMode: boolean;
  sawDoubleDash: boolean;
  ctx: CommandContext;
  extra: ShellAction[];
  onEditTargets: (
    targets: readonly ShellWord[],
    nextCtx: Readonly<CommandContext>,
  ) => ShellAction[];
};

/** Finalizes unwrapped `sudo` operands for edit or command dispatch. */
function _finalizeUnwrappedSudo(
  options: Readonly<FinalizeUnwrappedSudoOptions>,
): { rest: ShellWord[]; ctx: CommandContext; extra: ShellAction[] } {
  const { args, index, isEditMode, sawDoubleDash, ctx, extra, onEditTargets } =
    options;
  const skipped =
    isEditMode && sawDoubleDash
      ? { rest: args.slice(index), ctx }
      : _skipTrailingAssignments(args, index, ctx);
  return isEditMode
    ? {
        rest: [],
        ctx: skipped.ctx,
        extra: [...extra, ...onEditTargets(skipped.rest, skipped.ctx)],
      }
    : { rest: skipped.rest, ctx: skipped.ctx, extra };
}

type SudoLoopState = {
  index: number;
  ctx: CommandContext;
  isEditMode: boolean;
  sawDoubleDash: boolean;
  extra: ShellAction[];
};

/** Scans leading `sudo` options and assignments into `state`. */
function _scanSudoPrefix(
  args: readonly ShellWord[],
  state: SudoLoopState,
): boolean {
  while (state.index < args.length) {
    const word = args[state.index];
    if (word === undefined || word.value === "--") {
      state.sawDoubleDash = word?.value === "--";
      state.index += state.sawDoubleDash ? 1 : 0;
      return true;
    }
    if (_isWrapperAssignment(word)) {
      state.ctx = _applyGitEnvAssignment(word, state.ctx);
      state.index += 1;
      continue;
    }
    if (!word.value.startsWith("-") || word.value === "-") {
      return true;
    }
    const step = _stepSudoOption({
      word,
      nextWord: args[state.index + 1],
      index: state.index,
      ctx: state.ctx,
    });
    if (!step.handled) {
      _recordUnrecognizedSudoOption(
        state.isEditMode,
        args.slice(state.index + 1),
        state.extra,
      );
      return false;
    }
    state.isEditMode = state.isEditMode || step.isEdit;
    state.ctx = step.ctx;
    state.index = step.nextIndex;
  }
  return true;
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
  const state: SudoLoopState = {
    index: 0,
    ctx: { ...ctx },
    isEditMode: false,
    sawDoubleDash: false,
    extra: [],
  };
  if (!_scanSudoPrefix(args, state)) {
    return { rest: [], ctx: state.ctx, extra: state.extra };
  }
  return _finalizeUnwrappedSudo({
    args,
    index: state.index,
    isEditMode: state.isEditMode,
    sawDoubleDash: state.sawDoubleDash,
    ctx: state.ctx,
    extra: state.extra,
    onEditTargets,
  });
}

type SimpleWrapperSpec = {
  shortBool: ReadonlySet<string>;
  shortValue: ReadonlySet<string>;
  longBool: ReadonlySet<string>;
  longValue: ReadonlySet<string>;
  skipsPositional: number;
};

const _SIMPLE_WRAPPER_SPECS: Readonly<Record<string, SimpleWrapperSpec>> = {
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

type SimpleOptionStep =
  | { status: "continue"; nextIndex: number }
  | { status: "skip" }
  | { status: "unknown" };

/** Parses one short option cluster for a simple command wrapper. */
function _stepSimpleWrapperShortCluster(
  name: string,
  flagToken: string,
  spec: Readonly<SimpleWrapperSpec>,
  index: number,
): SimpleOptionStep {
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
  name: string,
  word: Readonly<ShellWord>,
  spec: Readonly<SimpleWrapperSpec>,
  index: number,
): SimpleOptionStep {
  const wordValue = word.value;
  if (isDynamicWord(word)) {
    return { status: "unknown" };
  }
  if (name === "nice" && /^--?\d+$/.test(wordValue)) {
    return { status: "continue", nextIndex: index + 1 };
  }
  if (!wordValue.startsWith("--")) {
    return _stepSimpleWrapperShortCluster(name, wordValue, spec, index);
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

/** Unwraps `builtin`, `command`, `exec`, `nohup`, `nice`, and `timeout`. */
function _unwrapSimpleWrapper(
  name: string,
  args: readonly ShellWord[],
  extra: ShellAction[],
): { rest: ShellWord[]; skipCommand: boolean } {
  const spec = _SIMPLE_WRAPPER_SPECS[name];
  if (spec === undefined) {
    return { rest: [...args], skipCommand: false };
  }
  let index = 0;
  while (index < args.length) {
    const word = args[index];
    const wordValue = word?.value ?? "";
    if (word === undefined || wordValue === "--") {
      index += wordValue === "--" ? 1 : 0;
      break;
    }
    if (!wordValue.startsWith("-") || wordValue === "-") {
      break;
    }
    const step = _stepSimpleWrapperOption(name, word, spec, index);
    if (step.status === "skip") {
      return { rest: [], skipCommand: true };
    }
    if (step.status === "unknown") {
      _recordUnrecognizedWrapperOption(name, args.slice(index + 1), extra);
      return { rest: [], skipCommand: false };
    }
    index = step.nextIndex;
  }
  if (spec.skipsPositional > 0 && index < args.length) {
    index += spec.skipsPositional;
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

/** Strips leading assignments and wrapper prefixes (`env`, `sudo`, etc.). */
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
      const unwrapped =
        name === "env"
          ? _unwrapEnv(current.slice(1), ctx)
          : _unwrapSudo(current.slice(1), ctx, onSudoEdit);
      current = unwrapped.rest;
      ctx = unwrapped.ctx;
      extra.push(...unwrapped.extra);
      continue;
    }
    if (_SIMPLE_WRAPPER_SPECS[name] === undefined) {
      break;
    }
    const unwrapped = _unwrapSimpleWrapper(name, current.slice(1), extra);
    if (unwrapped.skipCommand) {
      return { words: [], ctx, extra };
    }
    current = unwrapped.rest;
  }
  return { words: current, ctx, extra };
}
