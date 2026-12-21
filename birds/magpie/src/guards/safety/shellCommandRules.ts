import type {
  ShellAction,
  ShellSourceOperand,
  ShellWord,
} from "./safety.types.ts";
import { extractGitActions } from "./shellGitRules.ts";
import {
  attachCommandContext,
  commandBasename,
  containsRiskyWord,
  createUnresolvedAction,
  isDynamicWord,
  isRiskyCommandName,
  isWrapperCommandName,
  unwrapCommandPrefixes,
} from "./shellWrapperRules.ts";
import type { CommandContext } from "./shellWrapperRules.ts";

export { createUnresolvedAction };
export type { CommandContext };

/** One parsed shell redirect attached to a simple or compound command. */
export type ParsedRedirect = {
  operator: string;
  fd?: string;
  target?: ShellWord;
};

const _SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const _OUTPUT_REDIRECT_OPS = new Set([">", ">|", ">>", "&>", "&>>", "<>"]);
const _XARGS_SHORT_BOOL = new Set(["0", "p", "r", "t", "x", "o"]);
const _XARGS_SHORT_OPTIONAL = new Set(["i", "e", "l"]);
const _XARGS_SHORT_VALUE = new Set([
  "I",
  "L",
  "n",
  "P",
  "s",
  "E",
  "d",
  "a",
  "R",
  "S",
  "J",
]);
const _XARGS_LONG_BOOL = new Set([
  "--null",
  "--interactive",
  "--no-run-if-empty",
  "--verbose",
  "--exit",
  "--open-tty",
  "--show-limits",
  "--help",
  "--version",
]);
const _XARGS_LONG_VALUE = new Set([
  "--arg-file",
  "--delimiter",
  "--max-args",
  "--max-chars",
  "--max-procs",
  "--process-slot-var",
]);
const _XARGS_LONG_OPTIONAL = new Set(["--replace", "--eof", "--max-lines"]);
const _FIND_EXEC_FLAGS = new Set(["-exec", "-execdir", "-ok", "-okdir"]);

/** Converts a `ShellWord` to `ShellSourceOperand`. */
function _toSourceOperand(word: Readonly<ShellWord>): ShellSourceOperand {
  return {
    value: word.value,
    hasLeadingUnquotedTilde: word.hasLeadingUnquotedTilde,
    hasExpansion: isDynamicWord(word),
  };
}

/** Checks whether a parsed redirect writes to a non-fd output file target. */
function _isOutputFileRedirect(redirect: Readonly<ParsedRedirect>): boolean {
  const { operator, fd, target } = redirect;
  if (operator === ">&") {
    const isFdDup =
      fd !== undefined ||
      (target !== undefined &&
        !target.hasExpansion &&
        /^(?:\d+|-|\d+-)$/.test(target.value));
    return !isFdDup;
  }
  return _OUTPUT_REDIRECT_OPS.has(operator);
}

/** Extracts mutation actions from output redirects, ignoring fd dup and null. */
export function extractRedirectActions(
  redirects: readonly ParsedRedirect[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  const actions: ShellAction[] = [];
  redirects.forEach((redirect) => {
    if (!_isOutputFileRedirect(redirect)) {
      return;
    }
    const { target } = redirect;
    if (target === undefined || isDynamicWord(target)) {
      actions.push(
        createUnresolvedAction(
          "output redirect",
          "Blocked output redirect with unresolved target.",
        ),
      );
      return;
    }
    if (target.value === "/dev/null") {
      return;
    }
    actions.push(
      attachCommandContext(
        {
          kind: "redirect",
          label: "output redirect",
          target: target.value,
          targetUnquotedTilde: target.hasLeadingUnquotedTilde,
          destructive: false,
          alwaysConfirm: false,
        },
        ctx,
      ),
    );
  });
  return actions;
}

/** Extracts literal or unresolved write actions for `tee`/`touch`/`mkdir`/`sudo -e`. */
function _extractWriteTargets(
  label: string,
  operands: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
  skipDashAndNull = false,
): ShellAction[] {
  const actions: ShellAction[] = [];
  operands.forEach((word) => {
    if (isDynamicWord(word)) {
      actions.push(
        createUnresolvedAction(
          label,
          `Blocked ${label}: unresolved target argument.`,
        ),
      );
      return;
    }
    if (skipDashAndNull && (word.value === "-" || word.value === "/dev/null")) {
      return;
    }
    actions.push(
      attachCommandContext(
        {
          kind: "write",
          label,
          target: word.value,
          targetUnquotedTilde: word.hasLeadingUnquotedTilde,
          destructive: false,
          alwaysConfirm: false,
        },
        ctx,
      ),
    );
  });
  return actions;
}

/** Checks whether a `rm` option token enables recursive deletion. */
function _isRmRecursiveFlag(flag: string): boolean {
  return (
    flag === "--recursive" ||
    (!flag.startsWith("--") && /[rR]/.test(flag.slice(1)))
  );
}

/** Builds one delete action for a target word. */
function _buildDeleteTargetAction(
  options: Readonly<{
    word: ShellWord;
    isRecursive: boolean;
    label: string;
    ctx: Readonly<CommandContext>;
  }>,
): ShellAction {
  const { word, isRecursive, label, ctx } = options;
  if (isDynamicWord(word)) {
    return createUnresolvedAction(
      label,
      `Blocked ${label}: unresolved target path.`,
    );
  }
  return attachCommandContext(
    {
      kind: isRecursive ? "delete-recursive" : "delete",
      label,
      target: word.value,
      targetUnquotedTilde: word.hasLeadingUnquotedTilde,
      destructive: true,
      alwaysConfirm: isRecursive,
    },
    ctx,
  );
}

/** Parses `rm`, `rmdir`, or `unlink` flags and delete targets. */
function _extractDeleteActions(
  name: "rm" | "rmdir" | "unlink",
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  let isRecursive = false;
  let afterDoubleDash = false;
  let hasDynamicFlag = false;
  const targets: ShellWord[] = [];
  args.forEach((word) => {
    if (!afterDoubleDash && word.value === "--") {
      afterDoubleDash = true;
      return;
    }
    if (!afterDoubleDash && word.value.startsWith("-") && word.value !== "-") {
      if (isDynamicWord(word)) {
        hasDynamicFlag = true;
      } else if (name === "rm" && _isRmRecursiveFlag(word.value)) {
        isRecursive = true;
      }
      return;
    }
    targets.push(word);
  });
  if (hasDynamicFlag) {
    return [
      createUnresolvedAction(name, `Blocked ${name}: unresolved option flag.`),
    ];
  }
  const label = isRecursive ? "recursive delete" : `delete (${name})`;
  return targets.map((word) => {
    return _buildDeleteTargetAction({ word, isRecursive, label, ctx });
  });
}

type TransferParseState = {
  operands: ShellWord[];
  targetDir?: ShellWord;
  noTargetDir: boolean;
  preserveParents: boolean;
  hasDynamicFlag: boolean;
};

/** Applies one option token in `mv` or `cp` argument parsing. */
function _stepTransferOption(
  options: Readonly<{
    name: "mv" | "cp";
    word: ShellWord;
    nextWord: ShellWord | undefined;
    index: number;
    state: TransferParseState;
  }>,
): number {
  const { name, word, nextWord, index, state } = options;
  if (isDynamicWord(word)) {
    state.hasDynamicFlag = true;
    return index + 1;
  }
  if (word.value === "-t" || word.value === "--target-directory") {
    state.targetDir = nextWord;
    return index + 2;
  }
  if (word.value.startsWith("--target-directory=")) {
    state.targetDir = {
      ...word,
      value: word.value.slice("--target-directory=".length),
      hasLeadingUnquotedTilde: false,
    };
    return index + 1;
  }
  if (word.value === "-S" || word.value === "--suffix") {
    return index + 2;
  }
  if (word.value === "-T" || word.value === "--no-target-directory") {
    state.noTargetDir = true;
    return index + 1;
  }
  if (name === "cp" && word.value === "--parents") {
    state.preserveParents = true;
    return index + 1;
  }
  if (!word.value.startsWith("--")) {
    const flags = word.value.slice(1);
    const tPos = flags.indexOf("t");
    if (tPos !== -1) {
      const rest = flags.slice(tPos + 1);
      state.targetDir =
        rest.length > 0
          ? { ...word, value: rest, hasLeadingUnquotedTilde: false }
          : nextWord;
      return index + (rest.length > 0 ? 1 : 2);
    }
    if (flags.includes("T")) {
      state.noTargetDir = true;
    }
  }
  return index + 1;
}

/** Parses `mv` or `cp` flags, target-directory options, and operands. */
function _parseTransferArgs(
  name: "mv" | "cp",
  args: readonly ShellWord[],
): TransferParseState {
  const state: TransferParseState = {
    operands: [],
    noTargetDir: false,
    preserveParents: false,
    hasDynamicFlag: false,
  };
  let index = 0;
  let afterDoubleDash = false;
  while (index < args.length) {
    const word = args[index];
    if (word === undefined) {
      break;
    }
    if (!afterDoubleDash && word.value === "--") {
      afterDoubleDash = true;
      index += 1;
      continue;
    }
    if (!afterDoubleDash && word.value.startsWith("-") && word.value !== "-") {
      index = _stepTransferOption({
        name,
        word,
        nextWord: args[index + 1],
        index,
        state,
      });
      continue;
    }
    state.operands.push(word);
    index += 1;
  }
  return state;
}

/** Builds one `mv` source mutation action. */
function _buildMoveSourceAction(
  src: ShellWord,
  ctx: Readonly<CommandContext>,
): ShellAction {
  if (isDynamicWord(src)) {
    return createUnresolvedAction(
      "move source",
      "Blocked mv: unresolved source path.",
    );
  }
  return attachCommandContext(
    {
      kind: "move-source",
      label: "move source",
      target: src.value,
      targetUnquotedTilde: src.hasLeadingUnquotedTilde,
      destructive: true,
      alwaysConfirm: false,
    },
    ctx,
  );
}

/** Builds the destination mutation action for `mv` or `cp`. */
function _buildTransferDestAction(
  options: Readonly<{
    name: "mv" | "cp";
    dest: ShellWord;
    sources: readonly ShellWord[];
    hasTargetDirFlag: boolean;
    parsed: Readonly<TransferParseState>;
    ctx: Readonly<CommandContext>;
  }>,
): ShellAction {
  const { name, dest, sources, hasTargetDirFlag, parsed, ctx } = options;
  if (isDynamicWord(dest)) {
    return createUnresolvedAction(
      `${name} destination`,
      `Blocked ${name}: unresolved destination path.`,
    );
  }
  return attachCommandContext(
    {
      kind: name === "mv" ? "move-dest" : "copy-dest",
      label: name === "mv" ? "move destination" : "copy destination",
      target: dest.value,
      targetUnquotedTilde: dest.hasLeadingUnquotedTilde,
      sources: sources.map(_toSourceOperand),
      targetDirectoryFlag: hasTargetDirFlag,
      noTargetDirectoryFlag: parsed.noTargetDir,
      preserveParentsFlag: parsed.preserveParents,
      destructive: false,
      alwaysConfirm: false,
    },
    ctx,
  );
}

/** Extracts `mv` (both sides) or `cp` (destination + sources) actions. */
function _extractTransferActions(
  name: "mv" | "cp",
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  const parsed = _parseTransferArgs(name, args);
  if (parsed.hasDynamicFlag) {
    return [
      createUnresolvedAction(name, `Blocked ${name}: unresolved option flag.`),
    ];
  }
  const hasTargetDirFlag = parsed.targetDir !== undefined;
  const sources = hasTargetDirFlag
    ? parsed.operands
    : parsed.operands.slice(0, -1);
  const dest = hasTargetDirFlag
    ? parsed.targetDir
    : parsed.operands[parsed.operands.length - 1];
  if (dest === undefined || sources.length === 0) {
    return [];
  }
  const sourceActions =
    name === "mv"
      ? sources.map((src) => {
          return _buildMoveSourceAction(src, ctx);
        })
      : [];
  const destAction = _buildTransferDestAction({
    name,
    dest,
    sources,
    hasTargetDirFlag,
    parsed,
    ctx,
  });
  return [...sourceActions, destAction];
}

/** Parses `tee`, `touch`, or `mkdir` flags and extracts operand targets. */
function _extractSimpleWriteCmd(
  name: "tee" | "touch" | "mkdir",
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  let index = 0;
  let afterDoubleDash = false;
  const targets: ShellWord[] = [];
  while (index < args.length) {
    const word = args[index];
    if (word === undefined) {
      break;
    }
    if (!afterDoubleDash && word.value === "--") {
      afterDoubleDash = true;
      index += 1;
      continue;
    }
    if (!afterDoubleDash && word.value.startsWith("-") && word.value !== "-") {
      const val = word.value;
      const takesArg =
        (name === "touch" &&
          ["-d", "--date", "-r", "--reference", "-t", "-A"].includes(val)) ||
        (name === "mkdir" && ["-m", "--mode", "-Z", "--context"].includes(val));
      index += takesArg ? 2 : 1;
      continue;
    }
    targets.push(word);
    index += 1;
  }
  return _extractWriteTargets(
    name,
    targets,
    ctx,
    name === "tee" || name === "touch",
  );
}

/** Splits `find` arguments into leading root paths and expression tokens. */
function _splitFindArgs(args: readonly ShellWord[]): {
  roots: ShellWord[];
  exprArgs: ShellWord[];
} {
  const roots: ShellWord[] = [];
  let index = 0;
  while (index < args.length) {
    const val = args[index]?.value ?? "";
    if (["-H", "-L", "-P", "-D"].includes(val) || /^-O\d*$/.test(val)) {
      index += val === "-D" ? 2 : 1;
      continue;
    }
    if (val.startsWith("-") || val === "(" || val === "!") {
      break;
    }
    const rootWord = args[index];
    if (rootWord !== undefined) {
      roots.push(rootWord);
    }
    index += 1;
  }
  return { roots, exprArgs: args.slice(index) };
}

const _DEFAULT_FIND_ROOT: ShellWord = {
  raw: ".",
  value: ".",
  hasExpansion: false,
  hasGlob: false,
  hasLeadingUnquotedTilde: false,
  hasUnresolvedTilde: false,
  hasQuote: false,
  isAssignment: false,
  embeddedCommands: [],
};

/** Checks whether a subcommand passed to `xargs` or `find -exec` is risky. */
function _isRiskySubcommand(
  subWords: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
  checkFindPlaceholder: boolean,
): boolean {
  const first = subWords[0];
  if (first === undefined) {
    return false;
  }
  if (
    isDynamicWord(first) ||
    (checkFindPlaceholder && first.value.includes("{}"))
  ) {
    return true;
  }
  const startsWithWrapper = isWrapperCommandName(first);
  const unwrapped = unwrapCommandPrefixes(subWords, ctx, (targets, nextCtx) => {
    return _extractWriteTargets("sudo -e", targets, nextCtx);
  });
  if (unwrapped.extra.length > 0) {
    return true;
  }
  const head = unwrapped.words[0];
  if (head === undefined) {
    return startsWithWrapper;
  }
  return (
    isDynamicWord(head) ||
    (checkFindPlaceholder && head.value.includes("{}")) ||
    isRiskyCommandName(head)
  );
}

/** Extracts the command tokens following `find -exec`/`-execdir`/`-ok`. */
function _sliceFindExecTokens(
  exprArgs: readonly ShellWord[],
  startIndex: number,
): ShellWord[] {
  const endIdx = exprArgs.findIndex((token, idx) => {
    return idx >= startIndex && (token.value === ";" || token.value === "+");
  });
  return endIdx === -1
    ? exprArgs.slice(startIndex)
    : exprArgs.slice(startIndex, endIdx);
}

/** Handles `find ... -delete` and `find ... -exec/-ok <risky>`. */
function _extractFindActions(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  const { roots, exprArgs } = _splitFindArgs(args);
  const hasRiskyExec = exprArgs.some((word, idx) => {
    if (!_FIND_EXEC_FLAGS.has(word.value)) {
      return false;
    }
    const subWords = _sliceFindExecTokens(exprArgs, idx + 1);
    return _isRiskySubcommand(subWords, ctx, true);
  });
  if (hasRiskyExec) {
    return [
      createUnresolvedAction(
        "find -exec",
        "Blocked find -exec invoking a risky command.",
      ),
    ];
  }
  const hasDelete = exprArgs.some((word) => {
    return word.value === "-delete";
  });
  if (!hasDelete) {
    return [];
  }
  return (roots.length > 0 ? roots : [_DEFAULT_FIND_ROOT]).map((rootWord) => {
    return _buildDeleteTargetAction({
      word: rootWord,
      isRecursive: true,
      label: "find -delete",
      ctx,
    });
  });
}

/** Handles `eval` nested shell scripts. */
function _extractEvalCommand(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  if (args.length === 0) {
    return [];
  }
  if (args.some(isDynamicWord)) {
    return [
      createUnresolvedAction(
        "eval",
        "Blocked eval with unresolved command text.",
      ),
    ];
  }
  return ctx.parseNested(
    args
      .map((w) => {
        return w.value;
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
  const chars = flagToken.slice(1);
  let setsCommand = false;
  let consumedArgs = 0;
  [...chars].forEach((ch) => {
    if (isMinus && ch === "c") {
      setsCommand = true;
    }
    if (ch === "o" || ch === "O") {
      consumedArgs += 1;
    }
  });
  return { setsCommand, consumedArgs };
}

/** Scans leading options of `sh`/`bash`/`zsh`/`dash`/`ksh` before operands. */
function _scanShellOptions(args: readonly ShellWord[]): {
  operandIndex: number;
  hasCommandFlag: boolean;
  hasDynamicOption: boolean;
} {
  let index = 0;
  let hasCommandFlag = false;
  let hasDynamicOption = false;
  while (index < args.length) {
    const word = args[index];
    const val = word?.value ?? "";
    if (word === undefined || val === "--" || val === "-") {
      index += val === "--" || val === "-" ? 1 : 0;
      break;
    }
    if (!val.startsWith("-") && !val.startsWith("+")) {
      break;
    }
    if (isDynamicWord(word)) {
      hasDynamicOption = true;
      index += 1;
      continue;
    }
    if (val === "--rcfile" || val === "--init-file") {
      index += 2;
      continue;
    }
    if (val.startsWith("--")) {
      index += 1;
      continue;
    }
    const parsed = _parseShellShortFlags(val);
    hasCommandFlag = hasCommandFlag || parsed.setsCommand;
    index += 1 + parsed.consumedArgs;
  }
  return { operandIndex: index, hasCommandFlag, hasDynamicOption };
}

/** Handles `sh`/`bash`/`zsh`/`dash`/`ksh -c` and `eval` nested shell scripts. */
function _extractNestedShellCommand(
  name: string,
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  if (name === "eval") {
    return _extractEvalCommand(args, ctx);
  }
  const scanned = _scanShellOptions(args);
  if (scanned.hasDynamicOption) {
    return [
      createUnresolvedAction(name, `Blocked ${name} with unresolved option.`),
    ];
  }
  if (!scanned.hasCommandFlag) {
    return [];
  }
  const script = args[scanned.operandIndex];
  return script === undefined || isDynamicWord(script)
    ? [
        createUnresolvedAction(
          `${name} -c`,
          `Blocked ${name} -c with unresolved script.`,
        ),
      ]
    : ctx.parseNested(script.value, ctx);
}

/** Parses one long `--...` `xargs` option token. */
function _stepXargsLongOption(
  val: string,
  nextWord: Readonly<ShellWord> | undefined,
  index: number,
): { handled: boolean; nextIndex: number } {
  const eqIdx = val.indexOf("=");
  const flagName = eqIdx === -1 ? val : val.slice(0, eqIdx);
  if (_XARGS_LONG_BOOL.has(flagName)) {
    return { handled: true, nextIndex: index + 1 };
  }
  if (_XARGS_LONG_VALUE.has(flagName)) {
    return { handled: true, nextIndex: index + (eqIdx === -1 ? 2 : 1) };
  }
  if (_XARGS_LONG_OPTIONAL.has(flagName)) {
    if (eqIdx !== -1) {
      return { handled: true, nextIndex: index + 1 };
    }
    const nextIsOptionalValue =
      nextWord !== undefined &&
      !nextWord.value.startsWith("-") &&
      !isDynamicWord(nextWord) &&
      !isRiskyCommandName(nextWord) &&
      !isWrapperCommandName(nextWord);
    return { handled: true, nextIndex: index + (nextIsOptionalValue ? 2 : 1) };
  }
  return { handled: false, nextIndex: index };
}

/** Parses one short or long `xargs` option token. */
function _stepXargsOption(
  word: Readonly<ShellWord>,
  nextWord: Readonly<ShellWord> | undefined,
  index: number,
): { handled: boolean; nextIndex: number } {
  if (word.value.startsWith("--")) {
    return _stepXargsLongOption(word.value, nextWord, index);
  }
  const chars = word.value.slice(1);
  let charIdx = 0;
  while (charIdx < chars.length) {
    const ch = chars[charIdx] ?? "";
    if (_XARGS_SHORT_BOOL.has(ch)) {
      charIdx += 1;
      continue;
    }
    if (_XARGS_SHORT_OPTIONAL.has(ch)) {
      return { handled: true, nextIndex: index + 1 };
    }
    if (_XARGS_SHORT_VALUE.has(ch)) {
      const hasAttached = charIdx + 1 < chars.length;
      return { handled: true, nextIndex: index + (hasAttached ? 1 : 2) };
    }
    return { handled: false, nextIndex: index };
  }
  return { handled: true, nextIndex: index + 1 };
}

/** Scans `xargs` leading options and returns subcommand start or an error. */
function _scanXargsOptions(
  args: readonly ShellWord[],
): { ok: true; subIndex: number } | { ok: false; action?: ShellAction } {
  let index = 0;
  while (index < args.length) {
    const word = args[index];
    const val = word?.value ?? "";
    if (word === undefined || val === "--") {
      return { ok: true, subIndex: index + (val === "--" ? 1 : 0) };
    }
    if (!val.startsWith("-") || val === "-") {
      return { ok: true, subIndex: index };
    }
    if (isDynamicWord(word)) {
      return {
        ok: false,
        action: createUnresolvedAction(
          "xargs",
          "Blocked xargs with unresolved option.",
        ),
      };
    }
    const step = _stepXargsOption(word, args[index + 1], index);
    if (!step.handled) {
      const restAfter = args.slice(index + 1);
      return containsRiskyWord(restAfter) || restAfter.some(isDynamicWord)
        ? {
            ok: false,
            action: createUnresolvedAction(
              "xargs",
              "Blocked xargs with unrecognized option before risky command.",
            ),
          }
        : { ok: false };
    }
    index = step.nextIndex;
  }
  return { ok: true, subIndex: index };
}

/** Handles `xargs` invoking a recognized risky command with piped targets. */
function _extractXargsActions(
  args: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  const scanned = _scanXargsOptions(args);
  if (!scanned.ok) {
    return scanned.action !== undefined ? [scanned.action] : [];
  }
  if (_isRiskySubcommand(args.slice(scanned.subIndex), ctx, false)) {
    return [
      createUnresolvedAction(
        "xargs",
        "Blocked xargs invoking a risky command with piped targets.",
      ),
    ];
  }
  return [];
}

/** Dispatches a single unwrapped command name to its mutation extractor. */
function _dispatchCommand(
  name: string,
  rest: readonly ShellWord[],
  ctx: Readonly<CommandContext>,
): ShellAction[] {
  if (name === "rm" || name === "rmdir" || name === "unlink") {
    return _extractDeleteActions(name, rest, ctx);
  }
  if (name === "mv" || name === "cp") {
    return _extractTransferActions(name, rest, ctx);
  }
  if (name === "tee" || name === "touch" || name === "mkdir") {
    return _extractSimpleWriteCmd(name, rest, ctx);
  }
  if (name === "git") {
    return extractGitActions(rest, ctx);
  }
  if (name === "find") {
    return _extractFindActions(rest, ctx);
  }
  if (name === "xargs") {
    return _extractXargsActions(rest, ctx);
  }
  if (name === "eval" || _SHELL_NAMES.has(name)) {
    return _extractNestedShellCommand(name, rest, ctx);
  }
  if (name === "sudoedit") {
    return _extractWriteTargets("sudoedit", rest, ctx);
  }
  return [];
}

/** Extracts ordered mutation and risky actions from one simple command. */
export function extractSimpleCommandActions(
  options: Readonly<{
    words: readonly ShellWord[];
    redirects: readonly ParsedRedirect[];
    ctx: Readonly<CommandContext>;
  }>,
): ShellAction[] {
  const { words, redirects, ctx } = options;
  const actions: ShellAction[] = [];
  words.forEach((word) => {
    word.embeddedCommands.forEach((script) => {
      actions.push(...ctx.parseNested(script, ctx));
    });
  });
  redirects.forEach((redirect) => {
    redirect.target?.embeddedCommands.forEach((script) => {
      actions.push(...ctx.parseNested(script, ctx));
    });
  });
  const unwrapped = unwrapCommandPrefixes(words, ctx, (targets, nextCtx) => {
    return _extractWriteTargets("sudo -e", targets, nextCtx);
  });
  actions.push(...unwrapped.extra);
  actions.push(...extractRedirectActions(redirects, unwrapped.ctx));
  const head = unwrapped.words[0];
  if (head === undefined) {
    return actions;
  }
  actions.push(
    ..._dispatchCommand(
      commandBasename(head),
      unwrapped.words.slice(1),
      unwrapped.ctx,
    ),
  );
  return actions;
}
