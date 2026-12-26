import type { ShellWord } from "../safety.types.ts";
import type { ParsedRedirect } from "../shellCommandRuleHelpers/shellCommandRuleHelpers.ts";
import type { CommandContext } from "../shellWrapperRuleHelpers/wrapperContextHelpers.ts";
import type { tokenizeShell } from "../tokenizeShell/tokenizeShell.ts";
import type { ShellToken } from "../tokenizeShell/tokenizeShell.types.ts";

const _REDIRECT_OPS = new Set([
  ">",
  ">|",
  ">>",
  "&>",
  "&>>",
  "<>",
  ">&",
  "<&",
  "<",
  "<<",
  "<<-",
  "<<<",
]);

const _COMMAND_SKIP_KEYWORDS = new Set([
  "then",
  "elif",
  "else",
  "do",
  "!",
  "time",
  "coproc",
  "{",
  "}",
]);

/** The tokens of a script that could be read. */
export type TokenizedScript = Extract<
  ReturnType<typeof tokenizeShell>,
  { ok: true }
>;

/** The words and redirects of one simple command, and where it ends. */
export type SegmentResult = {
  words: ShellWord[];
  redirects: ParsedRedirect[];
  trailingOperator: string | undefined;
  nextIndex: number;
};

/** Consumes tokens belonging to one simple command up to the next separator. */
export function readSimpleSegment(
  options: Readonly<{ tokens: readonly ShellToken[]; startIndex: number }>,
): SegmentResult {
  const { tokens, startIndex } = options;
  const words: ShellWord[] = [];
  const redirects: ParsedRedirect[] = [];
  let index = startIndex;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === undefined) {
      break;
    }
    if (token.kind === "operator") {
      if (_REDIRECT_OPS.has(token.value)) {
        const nextToken = tokens[index + 1];
        const target = nextToken?.kind === "word" ? nextToken.word : undefined;
        redirects.push({ operator: token.value, fd: token.fd, target });
        index += target !== undefined ? 2 : 1;
        continue;
      }
      return {
        words,
        redirects,
        trailingOperator: token.value,
        nextIndex: index + 1,
      };
    }
    if (
      words.length === 0 &&
      !token.word.hasQuote &&
      _COMMAND_SKIP_KEYWORDS.has(token.word.value)
    ) {
      index += 1;
      continue;
    }
    words.push(token.word);
    index += 1;
  }
  return { words, redirects, trailingOperator: undefined, nextIndex: index };
}

/** Consumes consecutive redirects immediately following `)` in a subshell. */
export function readPostGroupRedirects(
  options: Readonly<{ tokens: readonly ShellToken[]; startIndex: number }>,
): { redirects: ParsedRedirect[]; nextIndex: number } {
  const { tokens, startIndex } = options;
  const redirects: ParsedRedirect[] = [];
  let index = startIndex;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token?.kind === "operator" && _REDIRECT_OPS.has(token.value)) {
      const targetToken = tokens[index + 1];
      const target =
        targetToken?.kind === "word" ? targetToken.word : undefined;
      redirects.push({ operator: token.value, fd: token.fd, target });
      index += target !== undefined ? 2 : 1;
      continue;
    }
    break;
  }
  return { redirects, nextIndex: index };
}

/**
 * Checks for a keyword that can come before a command. Ordinary launches take
 * `function` for a command, because their results must not change.
 */
export function isSkippedKeyword(
  options: Readonly<{ word: string; ctx: CommandContext }>,
): boolean {
  const { word, ctx } = options;
  return (
    _COMMAND_SKIP_KEYWORDS.has(word) ||
    (ctx.policy === "build" && word === "function")
  );
}

/**
 * Finds where the text after a keyword goes on. The build policy also skips the
 * name in `function NAME`, `coproc NAME {`, and `for NAME do`, which has no
 * separator before the `do`. Ordinary launches do not, because their results
 * must not change.
 */
export function findIndexAfterKeyword(
  options: Readonly<{
    tokens: readonly ShellToken[];
    index: number;
    ctx: CommandContext;
  }>,
): number {
  const { tokens, index, ctx } = options;
  if (ctx.policy !== "build") {
    return index + 1;
  }
  const [keyword, name, nextWord] = tokens
    .slice(index, index + 3)
    .map((token) => {
      return token.kind === "word" ? token.word.raw : undefined;
    });
  const isNamedCommand =
    keyword === "function" || (keyword === "coproc" && nextWord === "{");
  const isLoopWithoutList =
    (keyword === "for" || keyword === "select") && nextWord === "do";
  if (name === undefined || !(isNamedCommand || isLoopWithoutList)) {
    return index + 1;
  }
  return isNamedCommand ? index + 2 : index + 3;
}
