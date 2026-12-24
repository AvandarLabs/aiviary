import type { ShellAction, ShellWord } from "../safety.types.ts";
import {
  createLiteralWord,
  isDynamicWord,
  makeUnresolvedActionFromReason,
  type CommandContext,
} from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";
import { buildDeleteTargetAction } from "./fsCommandRuleHelpers.ts";
import { isRiskySubcommand } from "./xargsCommandRuleHelpers.ts";

/** Matches a file name that stands for stdin. */
const _STDIN_FILE_PATTERN = /^\/dev\/(?:stdin|fd\/0)$/;

const _FIND_EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** Recursively splits `find` arguments into root paths and expression tokens. */
function _splitFindArgsAt(
  options: Readonly<{
    args: readonly ShellWord[];
    index: number;
    roots: readonly ShellWord[];
  }>,
): { roots: ShellWord[]; expressionArgs: ShellWord[] } {
  const { args, index, roots } = options;
  const word = args[index];
  if (word === undefined) {
    return { roots: [...roots], expressionArgs: [] };
  }
  const tokenValue = word.value;
  if (
    ["-H", "-L", "-P", "-D"].includes(tokenValue) ||
    /^-O\d*$/.test(tokenValue)
  ) {
    return _splitFindArgsAt({
      args,
      index: index + (tokenValue === "-D" ? 2 : 1),
      roots,
    });
  }
  if (tokenValue.startsWith("-") || tokenValue === "(" || tokenValue === "!") {
    return { roots: [...roots], expressionArgs: args.slice(index) };
  }
  return _splitFindArgsAt({ args, index: index + 1, roots: [...roots, word] });
}

/** Extracts the command tokens following `find -exec`/`-execdir`/`-ok`. */
function _sliceFindExecTokens(
  options: Readonly<{
    expressionArgs: readonly ShellWord[];
    startIndex: number;
  }>,
): ShellWord[] {
  const { expressionArgs, startIndex } = options;
  const endIndex = expressionArgs.findIndex((token, tokenIndex) => {
    return (
      tokenIndex >= startIndex && (token.value === ";" || token.value === "+")
    );
  });
  return endIndex === -1
    ? expressionArgs.slice(startIndex)
    : expressionArgs.slice(startIndex, endIndex);
}

/** Recursively lists `find` exec commands from `startIndex` on. */
function _listFindExecCommandsAt(
  options: Readonly<{ args: readonly ShellWord[]; startIndex: number }>,
): ShellWord[][] {
  const { args, startIndex } = options;
  const flagIndex = args.findIndex((word, argIndex) => {
    return argIndex >= startIndex && _FIND_EXEC_FLAGS.has(word.value);
  });
  if (flagIndex === -1) {
    return [];
  }
  const commandWords = _sliceFindExecTokens({
    expressionArgs: args,
    startIndex: flagIndex + 1,
  });
  return [
    commandWords,
    ..._listFindExecCommandsAt({
      args,
      startIndex: flagIndex + 1 + commandWords.length,
    }),
  ];
}

/**
 * Lists the commands that `find` runs through `-exec`, `-ok`, and the like.
 *
 * Called by `shellCommandRuleHelpers` under the `build` policy.
 */
export function listFindExecCommands(
  args: readonly ShellWord[],
): ShellWord[][] {
  return _listFindExecCommandsAt({ args, startIndex: 0 });
}

/**
 * Handles `find ... -delete` and `find ... -exec/-ok <risky>`.
 *
 * Called by `shellCommandRuleHelpers`.
 */
export function extractFindActions(
  options: Readonly<{ args: readonly ShellWord[]; ctx: CommandContext }>,
): ShellAction[] {
  const { args, ctx } = options;
  const { roots, expressionArgs } = _splitFindArgsAt({
    args,
    index: 0,
    roots: [],
  });
  const hasRiskyExec = expressionArgs.some((word, argIndex) => {
    if (!_FIND_EXEC_FLAGS.has(word.value)) {
      return false;
    }
    const subcommandWords = _sliceFindExecTokens({
      expressionArgs,
      startIndex: argIndex + 1,
    });
    return isRiskySubcommand({
      subcommandWords,
      ctx,
      checkFindPlaceholder: true,
    });
  });
  if (hasRiskyExec) {
    return [
      makeUnresolvedActionFromReason({
        label: "find -exec",
        reason: "Blocked find -exec invoking a risky command.",
      }),
    ];
  }
  const hasDelete = expressionArgs.some((word) => {
    return word.value === "-delete";
  });
  if (!hasDelete) {
    return [];
  }
  return (roots.length > 0 ? roots : [createLiteralWord(".")]).map(
    (rootWord) => {
      return buildDeleteTargetAction({
        word: rootWord,
        isRecursive: true,
        label: "find -delete",
        ctx,
      });
    },
  );
}

/** Handles `eval` nested shell scripts. */
function _extractEvalCommand(
  options: Readonly<{ args: readonly ShellWord[]; ctx: CommandContext }>,
): ShellAction[] {
  const { ctx } = options;
  // Bash drops a `--` in front of the script. Ordinary launches keep it,
  // because their results must not change.
  const hasEndOfOptions = options.args[0]?.value === "--";
  const args =
    ctx.policy === "build" && hasEndOfOptions
      ? options.args.slice(1)
      : options.args;
  if (args.length === 0) {
    return [];
  }
  if (args.some(isDynamicWord)) {
    return [
      makeUnresolvedActionFromReason({
        label: "eval",
        reason: "Blocked eval with unresolved command text.",
      }),
    ];
  }
  return ctx.parseNested(
    args
      .map((word) => {
        return word.value;
      })
      .join(" "),
    ctx,
  );
}

/** Parses one short option cluster (`-flags` or `+flags`) for `sh`/`bash`. */
function _parseShellShortFlags(flagToken: string): {
  setsCommand: boolean;
  consumedArgs: number;
} {
  const isMinus = flagToken.startsWith("-");
  const chars = [...flagToken.slice(1)];
  return {
    setsCommand: isMinus && chars.includes("c"),
    consumedArgs: chars.filter((character) => {
      return character === "o" || character === "O";
    }).length,
  };
}

/** Recursively scans leading options of `sh`/`bash`/`zsh`/`dash`/`ksh`. */
function _scanShellOptionsAt(
  options: Readonly<{
    args: readonly ShellWord[];
    index: number;
    hasCommandFlag: boolean;
    hasDynamicOption: boolean;
  }>,
): {
  operandIndex: number;
  hasCommandFlag: boolean;
  hasDynamicOption: boolean;
} {
  const { args, index, hasCommandFlag, hasDynamicOption } = options;
  const word = args[index];
  const optionValue = word?.value ?? "";
  if (word === undefined || optionValue === "--" || optionValue === "-") {
    return {
      operandIndex:
        index + (optionValue === "--" || optionValue === "-" ? 1 : 0),
      hasCommandFlag,
      hasDynamicOption,
    };
  }
  if (!optionValue.startsWith("-") && !optionValue.startsWith("+")) {
    return { operandIndex: index, hasCommandFlag, hasDynamicOption };
  }
  if (isDynamicWord(word)) {
    return _scanShellOptionsAt({
      args,
      index: index + 1,
      hasCommandFlag,
      hasDynamicOption: true,
    });
  }
  if (optionValue === "--rcfile" || optionValue === "--init-file") {
    return _scanShellOptionsAt({
      args,
      index: index + 2,
      hasCommandFlag,
      hasDynamicOption,
    });
  }
  if (optionValue.startsWith("--")) {
    return _scanShellOptionsAt({
      args,
      index: index + 1,
      hasCommandFlag,
      hasDynamicOption,
    });
  }
  const parsed = _parseShellShortFlags(optionValue);
  return _scanShellOptionsAt({
    args,
    index: index + 1 + parsed.consumedArgs,
    hasCommandFlag: hasCommandFlag || parsed.setsCommand,
    hasDynamicOption,
  });
}

/**
 * Lists `$0` and the arguments of a script that a shell reads from stdin, or
 * returns `undefined` if the shell gets its script in another way.
 *
 * Called by `shellCommandRuleHelpers` under the `build` policy.
 */
export function listStdinScriptArguments(
  args: readonly ShellWord[],
): ShellWord[] | undefined {
  const { operandIndex, hasCommandFlag } = _scanShellOptionsAt({
    args,
    index: 0,
    hasCommandFlag: false,
    hasDynamicOption: false,
  });
  const hasStdinFlag = args.slice(0, operandIndex).some((word) => {
    return /^-[A-Za-z]*s/.test(word.value);
  });
  const operand = args[operandIndex];
  if (hasCommandFlag) {
    return undefined;
  }
  if (!hasStdinFlag && _STDIN_FILE_PATTERN.test(operand?.value ?? "")) {
    return args.slice(operandIndex);
  }
  // The word in front of the arguments takes the place of `$0`.
  return hasStdinFlag || operand === undefined
    ? args.slice(operandIndex - 1)
    : undefined;
}

/**
 * Handles `sh`/`bash`/`zsh`/`dash`/`ksh -c` and `eval` nested scripts.
 *
 * Called by `shellCommandRuleHelpers`.
 */
export function extractNestedShellCommand(
  options: Readonly<{
    name: string;
    args: readonly ShellWord[];
    ctx: CommandContext;
  }>,
): ShellAction[] {
  const { name, args, ctx } = options;
  if (name === "eval") {
    return _extractEvalCommand({ args, ctx });
  }
  const scanned = _scanShellOptionsAt({
    args,
    index: 0,
    hasCommandFlag: false,
    hasDynamicOption: false,
  });
  if (scanned.hasDynamicOption) {
    return [
      makeUnresolvedActionFromReason({
        label: name,
        reason: `Blocked ${name} with unresolved option.`,
      }),
    ];
  }
  if (!scanned.hasCommandFlag) {
    return [];
  }
  const script = args[scanned.operandIndex];
  return script === undefined || isDynamicWord(script)
    ? [
        makeUnresolvedActionFromReason({
          label: `${name} -c`,
          reason: `Blocked ${name} -c with unresolved script.`,
        }),
      ]
    : ctx.parseNested(script.value, {
        ...ctx,
        inputs: ctx.inputs && {
          ...ctx.inputs,
          argumentLists: [args.slice(scanned.operandIndex + 1)],
          hasShift: false,
        },
      });
}
