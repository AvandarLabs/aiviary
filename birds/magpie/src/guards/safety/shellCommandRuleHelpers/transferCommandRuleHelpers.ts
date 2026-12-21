import type { ShellAction, ShellWord } from "../safety.types.ts";
import {
  attachCommandContext,
  isDynamicWord,
  makeUnresolvedActionFromReason,
  type CommandContext,
} from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";

type TransferParseState = {
  operands: ShellWord[];
  targetDir?: ShellWord;
  noTargetDir: boolean;
  preserveParents: boolean;
  hasDynamicFlag: boolean;
};

type StepTransferOptionOptions = {
  name: "mv" | "cp";
  word: ShellWord;
  nextWord: ShellWord | undefined;
  index: number;
  state: TransferParseState;
};

/** Parses clustered short flags (`-t`, `-T`) for `mv` or `cp`. */
function _stepTransferShortFlags(
  options: Readonly<StepTransferOptionOptions>,
): { nextIndex: number; state: TransferParseState } {
  const { word, nextWord, index, state } = options;
  const flags = word.value.slice(1);
  const targetFlagIndex = flags.indexOf("t");
  if (targetFlagIndex !== -1) {
    const rest = flags.slice(targetFlagIndex + 1);
    const targetDir =
      rest.length > 0
        ? { ...word, value: rest, hasLeadingUnquotedTilde: false }
        : nextWord;
    return {
      nextIndex: index + (rest.length > 0 ? 1 : 2),
      state: { ...state, targetDir },
    };
  }
  return {
    nextIndex: index + 1,
    state: flags.includes("T") ? { ...state, noTargetDir: true } : state,
  };
}

/** Applies one option token in `mv` or `cp` argument parsing. */
function _stepTransferOption(options: Readonly<StepTransferOptionOptions>): {
  nextIndex: number;
  state: TransferParseState;
} {
  const { name, word, nextWord, index, state } = options;
  if (isDynamicWord(word)) {
    return { nextIndex: index + 1, state: { ...state, hasDynamicFlag: true } };
  }
  if (word.value === "-t" || word.value === "--target-directory") {
    return { nextIndex: index + 2, state: { ...state, targetDir: nextWord } };
  }
  if (word.value.startsWith("--target-directory=")) {
    return {
      nextIndex: index + 1,
      state: {
        ...state,
        targetDir: {
          ...word,
          value: word.value.slice("--target-directory=".length),
          hasLeadingUnquotedTilde: false,
        },
      },
    };
  }
  if (word.value === "-S" || word.value === "--suffix") {
    return { nextIndex: index + 2, state };
  }
  if (word.value === "-T" || word.value === "--no-target-directory") {
    return { nextIndex: index + 1, state: { ...state, noTargetDir: true } };
  }
  if (name === "cp" && word.value === "--parents") {
    return { nextIndex: index + 1, state: { ...state, preserveParents: true } };
  }
  return word.value.startsWith("--")
    ? { nextIndex: index + 1, state }
    : _stepTransferShortFlags(options);
}

/** Recursively parses `mv` or `cp` flags, target-directory options, and operands. */
function _scanTransferArgsAt(
  options: Readonly<{
    name: "mv" | "cp";
    args: readonly ShellWord[];
    index: number;
    afterDoubleDash: boolean;
    state: TransferParseState;
  }>,
): TransferParseState {
  const { name, args, index, afterDoubleDash, state } = options;
  const word = args[index];
  if (word === undefined) {
    return state;
  }
  if (!afterDoubleDash && word.value === "--") {
    return _scanTransferArgsAt({
      name,
      args,
      index: index + 1,
      afterDoubleDash: true,
      state,
    });
  }
  if (!afterDoubleDash && word.value.startsWith("-") && word.value !== "-") {
    const stepped = _stepTransferOption({
      name,
      word,
      nextWord: args[index + 1],
      index,
      state,
    });
    return _scanTransferArgsAt({
      name,
      args,
      index: stepped.nextIndex,
      afterDoubleDash,
      state: stepped.state,
    });
  }
  return _scanTransferArgsAt({
    name,
    args,
    index: index + 1,
    afterDoubleDash,
    state: { ...state, operands: [...state.operands, word] },
  });
}

/** Builds one `mv` source mutation action. */
function _buildMoveSourceAction(
  options: Readonly<{ source: ShellWord; ctx: CommandContext }>,
): ShellAction {
  const { source, ctx } = options;
  if (isDynamicWord(source)) {
    return makeUnresolvedActionFromReason({
      label: "move source",
      reason: "Blocked mv: unresolved source path.",
    });
  }
  return attachCommandContext({
    action: {
      kind: "move-source",
      label: "move source",
      target: source.value,
      targetUnquotedTilde: source.hasLeadingUnquotedTilde,
      destructive: true,
      alwaysConfirm: false,
    },
    ctx,
  });
}

/** Builds the destination mutation action for `mv` or `cp`. */
function _buildTransferDestAction(
  options: Readonly<{
    name: "mv" | "cp";
    destination: ShellWord;
    sources: readonly ShellWord[];
    hasTargetDirFlag: boolean;
    parsed: TransferParseState;
    ctx: CommandContext;
  }>,
): ShellAction {
  const { name, destination, sources, hasTargetDirFlag, parsed, ctx } = options;
  if (isDynamicWord(destination)) {
    return makeUnresolvedActionFromReason({
      label: `${name} destination`,
      reason: `Blocked ${name}: unresolved destination path.`,
    });
  }
  return attachCommandContext({
    action: {
      kind: name === "mv" ? "move-dest" : "copy-dest",
      label: name === "mv" ? "move destination" : "copy destination",
      target: destination.value,
      targetUnquotedTilde: destination.hasLeadingUnquotedTilde,
      sources: sources.map((word) => {
        return {
          value: word.value,
          hasLeadingUnquotedTilde: word.hasLeadingUnquotedTilde,
          hasExpansion: isDynamicWord(word),
        };
      }),
      targetDirectoryFlag: hasTargetDirFlag,
      noTargetDirectoryFlag: parsed.noTargetDir,
      preserveParentsFlag: parsed.preserveParents,
      destructive: false,
      alwaysConfirm: false,
    },
    ctx,
  });
}

/**
 * Extracts `mv` (both sides) or `cp` (destination + sources) actions.
 *
 * Called by `shellCommandRuleHelpers`.
 */
export function extractTransferActions(
  options: Readonly<{
    name: "mv" | "cp";
    args: readonly ShellWord[];
    ctx: CommandContext;
  }>,
): ShellAction[] {
  const { name, args, ctx } = options;
  const parsed = _scanTransferArgsAt({
    name,
    args,
    index: 0,
    afterDoubleDash: false,
    state: {
      operands: [],
      noTargetDir: false,
      preserveParents: false,
      hasDynamicFlag: false,
    },
  });
  if (parsed.hasDynamicFlag) {
    return [
      makeUnresolvedActionFromReason({
        label: name,
        reason: `Blocked ${name}: unresolved option flag.`,
      }),
    ];
  }
  const hasTargetDirFlag = parsed.targetDir !== undefined;
  const sources = hasTargetDirFlag
    ? parsed.operands
    : parsed.operands.slice(0, -1);
  const destination = hasTargetDirFlag
    ? parsed.targetDir
    : parsed.operands[parsed.operands.length - 1];
  if (destination === undefined || sources.length === 0) {
    return [];
  }
  const sourceActions =
    name === "mv"
      ? sources.map((source) => {
          return _buildMoveSourceAction({ source, ctx });
        })
      : [];
  return [
    ...sourceActions,
    _buildTransferDestAction({
      name,
      destination,
      sources,
      hasTargetDirFlag,
      parsed,
      ctx,
    }),
  ];
}
