import type { ShellAction, ShellWord } from "../safety.types.ts";
import {
  attachCommandContext,
  isDynamicWord,
  makeUnresolvedActionFromReason,
  type CommandContext,
} from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";

/**
 * Extracts literal or unresolved write actions for simple write commands.
 *
 * Called by `shellCommandRuleHelpers` and `nestedCommandRuleHelpers`.
 */
export function extractWriteTargets(
  options: Readonly<{
    label: string;
    operands: readonly ShellWord[];
    ctx: CommandContext;
    skipDashAndNull?: boolean;
  }>,
): ShellAction[] {
  const { label, operands, ctx, skipDashAndNull = false } = options;
  return operands.flatMap((word): ShellAction[] => {
    if (isDynamicWord(word)) {
      return [
        makeUnresolvedActionFromReason({
          label,
          reason: `Blocked ${label}: unresolved target argument.`,
        }),
      ];
    }
    if (skipDashAndNull && (word.value === "-" || word.value === "/dev/null")) {
      return [];
    }
    return [
      attachCommandContext({
        action: {
          kind: "write",
          label,
          target: word.value,
          targetUnquotedTilde: word.hasLeadingUnquotedTilde,
          destructive: false,
          alwaysConfirm: false,
        },
        ctx,
      }),
    ];
  });
}

/**
 * Builds one delete action for a target word.
 *
 * Called by `extractDeleteActions` and `nestedCommandRuleHelpers`.
 */
export function buildDeleteTargetAction(
  options: Readonly<{
    word: ShellWord;
    isRecursive: boolean;
    label: string;
    ctx: CommandContext;
  }>,
): ShellAction {
  const { word, isRecursive, label, ctx } = options;
  if (isDynamicWord(word)) {
    return makeUnresolvedActionFromReason({
      label,
      reason: `Blocked ${label}: unresolved target path.`,
    });
  }
  return attachCommandContext({
    action: {
      kind: isRecursive ? "delete-recursive" : "delete",
      label,
      target: word.value,
      targetUnquotedTilde: word.hasLeadingUnquotedTilde,
      destructive: true,
      alwaysConfirm: isRecursive,
    },
    ctx,
  });
}

/**
 * Parses `rm`, `rmdir`, or `unlink` flags and delete targets.
 *
 * Called by `shellCommandRuleHelpers`.
 */
export function extractDeleteActions(
  options: Readonly<{
    name: "rm" | "rmdir" | "unlink";
    args: readonly ShellWord[];
    ctx: CommandContext;
  }>,
): ShellAction[] {
  const { name, args, ctx } = options;
  const doubleDashIndex = args.findIndex((word) => {
    return word.value === "--";
  });
  const beforeDoubleDash =
    doubleDashIndex === -1 ? args : args.slice(0, doubleDashIndex);
  const afterDoubleDash =
    doubleDashIndex === -1 ? [] : args.slice(doubleDashIndex + 1);
  const flagWords = beforeDoubleDash.filter((word) => {
    return word.value.startsWith("-") && word.value !== "-";
  });
  if (flagWords.some(isDynamicWord)) {
    return [
      makeUnresolvedActionFromReason({
        label: name,
        reason: `Blocked ${name}: unresolved option flag.`,
      }),
    ];
  }
  const isRecursive =
    name === "rm" &&
    flagWords.some((word) => {
      return (
        word.value === "--recursive" ||
        (!word.value.startsWith("--") && /[rR]/.test(word.value.slice(1)))
      );
    });
  const targets = [
    ...beforeDoubleDash.filter((word) => {
      return !word.value.startsWith("-") || word.value === "-";
    }),
    ...afterDoubleDash,
  ];
  const label = isRecursive ? "recursive delete" : `delete (${name})`;
  return targets.map((word) => {
    return buildDeleteTargetAction({ word, isRecursive, label, ctx });
  });
}

/** Returns token advance count for one flag of `tee`, `touch`, or `mkdir`. */
function _stepSimpleWriteFlag(
  options: Readonly<{ name: "tee" | "touch" | "mkdir"; flagValue: string }>,
): number {
  const { name, flagValue } = options;
  if (name === "mkdir") {
    if (flagValue === "--mode") {
      return 2;
    }
    if (flagValue.startsWith("--")) {
      return 1;
    }
    const shortChars = flagValue.slice(1);
    const modeIndex = shortChars.indexOf("m");
    return modeIndex !== -1 && modeIndex + 1 === shortChars.length ? 2 : 1;
  }
  if (name === "touch") {
    return ["-d", "--date", "-r", "--reference", "-t", "-A"].includes(flagValue)
      ? 2
      : 1;
  }
  return 1;
}

/** Recursively extracts operand targets for `tee`, `touch`, or `mkdir`. */
function _scanSimpleWriteTargetsAt(
  options: Readonly<{
    name: "tee" | "touch" | "mkdir";
    args: readonly ShellWord[];
    index: number;
    afterDoubleDash: boolean;
    targets: readonly ShellWord[];
  }>,
): ShellWord[] {
  const { name, args, index, afterDoubleDash, targets } = options;
  const word = args[index];
  if (word === undefined) {
    return [...targets];
  }
  if (!afterDoubleDash && word.value === "--") {
    return _scanSimpleWriteTargetsAt({
      name,
      args,
      index: index + 1,
      afterDoubleDash: true,
      targets,
    });
  }
  if (!afterDoubleDash && word.value.startsWith("-") && word.value !== "-") {
    return _scanSimpleWriteTargetsAt({
      name,
      args,
      index: index + _stepSimpleWriteFlag({ name, flagValue: word.value }),
      afterDoubleDash,
      targets,
    });
  }
  return _scanSimpleWriteTargetsAt({
    name,
    args,
    index: index + 1,
    afterDoubleDash,
    targets: [...targets, word],
  });
}

/**
 * Parses `tee`, `touch`, or `mkdir` flags and extracts operand targets.
 *
 * Called by `shellCommandRuleHelpers`.
 */
export function extractSimpleWriteCmd(
  options: Readonly<{
    name: "tee" | "touch" | "mkdir";
    args: readonly ShellWord[];
    ctx: CommandContext;
  }>,
): ShellAction[] {
  const { name, args, ctx } = options;
  const targets = _scanSimpleWriteTargetsAt({
    name,
    args,
    index: 0,
    afterDoubleDash: false,
    targets: [],
  });
  return extractWriteTargets({
    label: name,
    operands: targets,
    ctx,
    skipDashAndNull: name === "tee" || name === "touch",
  });
}
