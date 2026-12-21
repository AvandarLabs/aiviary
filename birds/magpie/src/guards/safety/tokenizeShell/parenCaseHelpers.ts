import type { ShellWord } from "../safety.types.ts";
import type { PendingHeredoc } from "./tokenizeShell.types.ts";

const _PAREN_CMD_PREFIX_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "!",
  "time",
  "coproc",
  "{",
  "}",
]);

/** State frame tracking a `case ... in ... esac` construct inside `$(...)`. */
export type ParenCaseFrame = {
  kind: "case";
  phase: "word" | "in" | "pattern" | "body";
  hasLeadingParen: boolean;
  hasPatternToken: boolean;
  patternParenDepth: number;
};

/** Stack frame active while scanning balanced `$(...)` tokens. */
export type ParenScanFrame = { kind: "paren" } | ParenCaseFrame;

/** Mutable cursor state carried across `scanParenSubstitution` steps. */
export type ParenScanState = {
  frames: ParenScanFrame[];
  atCommandPos: boolean;
  expectRedirectTarget: boolean;
  pendingHeredocs: PendingHeredoc[];
  expectHeredocDelim: { stripTabs: boolean } | undefined;
};

/** Applies one operator inside a `case` pattern list during `$(...)` scan. */
export function stepParenCasePatternOp(
  options: Readonly<{
    operator: string;
    frame: ParenCaseFrame;
    state: ParenScanState;
  }>,
): boolean {
  const { operator, frame, state } = options;
  if (operator === "(") {
    if (!frame.hasPatternToken && !frame.hasLeadingParen) {
      frame.hasLeadingParen = true;
    } else {
      frame.patternParenDepth += 1;
    }
    return true;
  }
  if (operator === ")") {
    if (frame.patternParenDepth > 0) {
      frame.patternParenDepth -= 1;
    } else {
      frame.phase = "body";
      state.atCommandPos = true;
    }
    return true;
  }
  if (operator === "|" || operator === "\n") {
    if (operator === "|") {
      frame.hasPatternToken = true;
    }
    return true;
  }
  if (operator === ";;" || operator === ";&" || operator === ";;&") {
    frame.hasLeadingParen = false;
    frame.hasPatternToken = false;
    frame.patternParenDepth = 0;
    return true;
  }
  return false;
}

/** Applies one word inside a `case` header or pattern inside `$(...)`. */
export function stepParenCaseWord(
  options: Readonly<{
    word: ShellWord;
    frame: ParenCaseFrame;
    state: ParenScanState;
  }>,
): boolean {
  const { word, frame, state } = options;
  if (frame.phase === "word") {
    frame.phase = "in";
    return true;
  }
  if (frame.phase === "in") {
    if (!word.hasQuote && word.value === "in") {
      frame.phase = "pattern";
      return true;
    }
    return false;
  }
  if (
    !word.hasQuote &&
    word.value === "esac" &&
    !frame.hasLeadingParen &&
    !frame.hasPatternToken
  ) {
    state.frames.pop();
    state.atCommandPos = false;
    return true;
  }
  frame.hasPatternToken = true;
  return true;
}

/** Updates `case`/`esac` and command-position state for a normal word. */
export function applyParenCommandWord(
  options: Readonly<{
    word: ShellWord;
    top: ParenScanFrame | undefined;
    state: ParenScanState;
  }>,
): void {
  const { word, top, state } = options;
  if (!state.atCommandPos || word.hasQuote) {
    state.atCommandPos = false;
    return;
  }
  if (word.value === "case") {
    state.frames.push({
      kind: "case",
      phase: "word",
      hasLeadingParen: false,
      hasPatternToken: false,
      patternParenDepth: 0,
    });
    state.atCommandPos = false;
    return;
  }
  if (word.value === "esac") {
    if (top?.kind === "case") {
      state.frames.pop();
    }
    state.atCommandPos = false;
    return;
  }
  state.atCommandPos = _PAREN_CMD_PREFIX_KEYWORDS.has(word.value);
}
