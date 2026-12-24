import type { ShellAction, ShellWord } from "../safety.types.ts";
import {
  applyChdirOption,
  applyGitEnvAssignment,
  isWrapperAssignment,
  makeUnresolvedActionFromReason,
  recordUnrecognizedWrapperOption,
  skipTrailingAssignments,
  type CommandContext,
} from "./wrapperContextHelpers.ts";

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

type StepSudoOptionOptions = {
  word: ShellWord;
  nextWord: ShellWord | undefined;
  index: number;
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
  options: Readonly<StepSudoOptionOptions>,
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
  options: Readonly<StepSudoOptionOptions>,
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
  options: Readonly<{
    isEditMode: boolean;
    remaining: readonly ShellWord[];
    ctx: CommandContext;
    extra: ShellAction[];
  }>,
): void {
  if (options.isEditMode) {
    options.extra.push(
      makeUnresolvedActionFromReason({
        label: "sudo -e",
        reason: "Blocked unrecognized sudo option in edit mode.",
      }),
    );
    return;
  }
  recordUnrecognizedWrapperOption({
    wrapper: "sudo",
    remaining: options.remaining,
    ctx: options.ctx,
    extra: options.extra,
  });
}

type SudoPrefixState = {
  index: number;
  ctx: CommandContext;
  isEditMode: boolean;
  sawDoubleDash: boolean;
};

type SudoPrefixResult =
  | { ok: true; state: SudoPrefixState }
  | { ok: false; ctx: CommandContext; extra: ShellAction[] };

/**
 * Checks whether `sudo` reads a word as an assignment. It accepts any name, as
 * in `a.b=1`, but takes a word that starts with `/` for the command. Only the
 * `build` policy looks beyond plain names.
 */
function _isSudoAssignment(
  options: Readonly<{ word: ShellWord; ctx: CommandContext }>,
): boolean {
  const { word, ctx } = options;
  return (
    isWrapperAssignment(word) ||
    (ctx.policy === "build" && /^(?![-/]).*=/s.test(word.value))
  );
}

/** Recursively scans leading `sudo` options and assignments. */
function _scanSudoPrefixAt(
  options: Readonly<{
    args: readonly ShellWord[];
    state: SudoPrefixState;
  }>,
): SudoPrefixResult {
  const { args, state } = options;
  const word = args[state.index];
  if (word === undefined || word.value === "--") {
    const sawDoubleDash = word?.value === "--";
    return {
      ok: true,
      state: {
        ...state,
        sawDoubleDash,
        index: state.index + (sawDoubleDash ? 1 : 0),
      },
    };
  }
  if (_isSudoAssignment({ word, ctx: state.ctx })) {
    return _scanSudoPrefixAt({
      args,
      state: {
        ...state,
        ctx: applyGitEnvAssignment({ word, ctx: state.ctx }),
        index: state.index + 1,
      },
    });
  }
  if (!word.value.startsWith("-") || word.value === "-") {
    return { ok: true, state };
  }
  const step = _stepSudoOption({
    word,
    nextWord: args[state.index + 1],
    index: state.index,
    ctx: state.ctx,
  });
  if (!step.handled) {
    const extra: ShellAction[] = [];
    _recordUnrecognizedSudoOption({
      isEditMode: state.isEditMode,
      remaining: args.slice(state.index + 1),
      ctx: state.ctx,
      extra,
    });
    return { ok: false, ctx: state.ctx, extra };
  }
  return _scanSudoPrefixAt({
    args,
    state: {
      ...state,
      isEditMode: state.isEditMode || step.isEdit,
      ctx: step.ctx,
      index: step.nextIndex,
    },
  });
}

/**
 * Unwraps `sudo` wrapper options and assignments, handling `-e` and `-D`.
 *
 * Called by `unwrapCommandPrefixes` when the leading executable is `sudo`.
 */
export function unwrapSudo(
  options: Readonly<{
    args: readonly ShellWord[];
    ctx: CommandContext;
    onEditTargets: (
      targets: readonly ShellWord[],
      nextCtx: Readonly<CommandContext>,
    ) => ShellAction[];
  }>,
): { rest: ShellWord[]; ctx: CommandContext; extra: ShellAction[] } {
  const { args, ctx, onEditTargets } = options;
  const scanned = _scanSudoPrefixAt({
    args,
    state: {
      index: 0,
      ctx: { ...ctx },
      isEditMode: false,
      sawDoubleDash: false,
    },
  });
  if (!scanned.ok) {
    return { rest: [], ctx: scanned.ctx, extra: scanned.extra };
  }
  const { index, isEditMode, sawDoubleDash, ctx: nextCtx } = scanned.state;
  const skipped =
    isEditMode && sawDoubleDash
      ? { rest: args.slice(index), ctx: nextCtx }
      : skipTrailingAssignments({
          args,
          startIndex: index,
          ctx: nextCtx,
          isAssignment: _isSudoAssignment,
        });
  return isEditMode
    ? {
        rest: [],
        ctx: skipped.ctx,
        extra: onEditTargets(skipped.rest, skipped.ctx),
      }
    : { rest: skipped.rest, ctx: skipped.ctx, extra: [] };
}
