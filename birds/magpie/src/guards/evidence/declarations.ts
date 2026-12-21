import { createHash } from "node:crypto";
import { z } from "zod";
import type { ShellWord } from "../safety/safety.types.ts";
import { tokenizeShell } from "../safety/tokenizeShell/tokenizeShell.ts";
import type { ShellToken } from "../safety/tokenizeShell/tokenizeShell.types.ts";

/** Maximum number of checks permitted in one `--magpie-checks` declaration. */
export const MAX_DECLARED_CHECKS = 8;

/** Maximum length in characters for one declared check identifier. */
export const MAX_CHECK_ID_LENGTH = 48;

/** Maximum size in UTF-8 bytes for one declared check command. */
export const MAX_CHECK_COMMAND_BYTES = 2_048;

/** Safe example flag shown when `--magpie-checks` input is rejected. */
export const MAGPIE_CHECKS_FIX_EXAMPLE =
  '--magpie-checks=\'[{"id":"unit","command":"pnpm test"}]\'';

const _MAX_RAW_DECLARATION_BYTES = 262_144;
const _CHECK_ID_PATTERN = /^[A-Za-z0-9_-]{1,48}$/;
const _ZERO_EXIT_PATTERN = /^[+-]?0+$/;
const _FALLBACK_PLACEHOLDER_PATTERN =
  /^(?:(?::|true|echo|printf)(?:\s|$)|exit(?:\s+[+-]?0+)?$)/;

const _REDIRECT_OPERATORS = new Set([
  ">",
  ">>",
  ">|",
  ">&",
  "&>",
  "&>>",
  "<",
  "<&",
  "<>",
  "<<<",
  "<<",
  "<<-",
]);

const _ALWAYS_PLACEHOLDER_COMMANDS = new Set([
  ":",
  "true",
  "/bin/true",
  "/usr/bin/true",
  "echo",
  "/bin/echo",
  "/usr/bin/echo",
  "printf",
  "/bin/printf",
  "/usr/bin/printf",
]);

const _DECLARATION_LIST_SCHEMA = z
  .array(
    z.strictObject({
      id: z.string(),
      command: z.string(),
    }),
  )
  .min(1)
  .max(MAX_DECLARED_CHECKS);

/** One caller-declared verification check with exact ID and command bytes. */
export type Check = Readonly<{
  id: string;
  command: string;
}>;

/** Validated outcome of parsing the caller's `--magpie-checks` selection. */
export type Selection =
  | Readonly<{ kind: "omitted" }>
  | Readonly<{ kind: "invalid"; reason: string; fix: string }>
  | Readonly<{
      kind: "declared";
      checks: readonly Check[];
      declarationDigest: string;
    }>;

/** Builds a frozen invalid selection without echoing untrusted raw input. */
function _createInvalidSelection(reason: string): Selection {
  return Object.freeze({
    kind: "invalid" as const,
    reason,
    fix: `Pass a JSON array of 1 to 8 checks, for example: ${MAGPIE_CHECKS_FIX_EXAMPLE}`,
  });
}

/** Returns `true` when `text` contains no unpaired UTF-16 surrogates. */
function _isWellFormedUtf16(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const nextUnit = text.charCodeAt(index + 1);
      if (nextUnit >= 0xdc00 && nextUnit <= 0xdfff) {
        index += 1;
        continue;
      }
      return false;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** Checks whether `text` contains any C0/C1 control or Unicode line sep. */
function _hasControlOrLineSeparator(text: string): boolean {
  return [...text].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return (
      code < 0x20 ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    );
  });
}

/** Removes trailing semicolon operators from a tokenized shell sequence. */
function _stripTrailingSemicolons(tokens: readonly ShellToken[]): ShellToken[] {
  let end = tokens.length;
  while (end > 0) {
    const token = tokens[end - 1];
    if (token?.kind === "operator" && token.value === ";") {
      end -= 1;
    } else {
      break;
    }
  }
  return tokens.slice(0, end);
}

/** Checks whether `tokens` is wrapped in one outer balanced `(...)` group. */
function _isOuterParenGroup(tokens: readonly ShellToken[]): boolean {
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  if (
    tokens.length < 2 ||
    first?.kind !== "operator" ||
    first.value !== "(" ||
    last?.kind !== "operator" ||
    last.value !== ")"
  ) {
    return false;
  }
  let depth = 0;
  return tokens.every((token, index) => {
    if (token.kind === "operator" && token.value === "(") {
      depth += 1;
    } else if (token.kind === "operator" && token.value === ")") {
      depth -= 1;
    }
    return index === tokens.length - 1 ? depth === 0 : depth > 0;
  });
}

/** Checks whether `tokens` is wrapped in one outer balanced `{ ... }` group. */
function _isOuterBraceGroup(tokens: readonly ShellToken[]): boolean {
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  if (
    tokens.length < 2 ||
    first?.kind !== "word" ||
    first.word.hasQuote ||
    first.word.value !== "{" ||
    last?.kind !== "word" ||
    last.word.hasQuote ||
    last.word.value !== "}"
  ) {
    return false;
  }
  let depth = 0;
  return tokens.every((token, index) => {
    if (token.kind === "word" && !token.word.hasQuote) {
      if (token.word.value === "{") {
        depth += 1;
      } else if (token.word.value === "}") {
        depth -= 1;
      }
    }
    return index === tokens.length - 1 ? depth === 0 : depth > 0;
  });
}

/** Recursively unwraps outer `( ... )`, `{ ... }`, and trailing `;`. */
function _unwrapSimpleGrouping(tokens: readonly ShellToken[]): ShellToken[] {
  const trimmed = _stripTrailingSemicolons(tokens);
  if (_isOuterParenGroup(trimmed) || _isOuterBraceGroup(trimmed)) {
    return _unwrapSimpleGrouping(trimmed.slice(1, -1));
  }
  return trimmed;
}

/** Extracts words for a single simple command, or `undefined` if compound. */
function _extractStandaloneWords(
  tokens: readonly ShellToken[],
): ShellWord[] | undefined {
  const words: ShellWord[] = [];
  let skipRedirectTarget = false;
  for (const token of tokens) {
    if (token.kind === "operator") {
      if (!_REDIRECT_OPERATORS.has(token.value)) {
        return undefined;
      }
      skipRedirectTarget = true;
      continue;
    }
    if (skipRedirectTarget) {
      skipRedirectTarget = false;
      continue;
    }
    words.push(token.word);
  }
  return words;
}

/** Splits all leading `NAME=VALUE` assignments from remaining command words. */
function _splitLeadingAssignments(words: readonly ShellWord[]): {
  assignments: ShellWord[];
  commandWords: ShellWord[];
} {
  let index = 0;
  while (index < words.length && words[index]?.isAssignment === true) {
    index += 1;
  }
  return {
    assignments: words.slice(0, index),
    commandWords: words.slice(index),
  };
}

/** Strips bare `command` and `builtin` wrappers from a command word vector. */
function _stripBareCommandWrappers(words: readonly ShellWord[]): ShellWord[] {
  let index = 0;
  while (index < words.length) {
    const word = words[index];
    if (
      word !== undefined &&
      !word.hasExpansion &&
      (word.value === "command" || word.value === "builtin")
    ) {
      const nextWord = words[index + 1];
      if (nextWord?.value === "--") {
        index += 2;
        continue;
      }
      if (nextWord !== undefined && !nextWord.value.startsWith("-")) {
        index += 1;
        continue;
      }
    }
    break;
  }
  return words.slice(index);
}

/** Checks whether an `exit` invocation is a zero-exit placeholder. */
function _isZeroExitPlaceholder(commandWords: readonly ShellWord[]): boolean {
  const exitArgs =
    commandWords[1]?.value === "--"
      ? commandWords.slice(2)
      : commandWords.slice(1);
  if (exitArgs.length === 0) {
    return true;
  }
  const exitArg = exitArgs[0];
  return (
    exitArgs.length === 1 &&
    exitArg !== undefined &&
    !exitArg.hasExpansion &&
    _ZERO_EXIT_PATTERN.test(exitArg.value)
  );
}

/** Tests whether a single-line command is an obvious no-op placeholder. */
function _isPlaceholderCommand(command: string): boolean {
  const trimmed = command.trim();
  const tokenized = tokenizeShell(trimmed);
  if (!tokenized.ok) {
    return (
      !trimmed.includes("&&") &&
      !trimmed.includes("||") &&
      !trimmed.includes("|") &&
      !trimmed.includes(";") &&
      _FALLBACK_PLACEHOLDER_PATTERN.test(trimmed)
    );
  }
  const unwrapped = _unwrapSimpleGrouping(tokenized.tokens);
  if (unwrapped.length === 0) {
    return true;
  }
  const standaloneWords = _extractStandaloneWords(unwrapped);
  if (standaloneWords === undefined) {
    return false;
  }
  const { assignments, commandWords } =
    _splitLeadingAssignments(standaloneWords);
  if (commandWords.length === 0) {
    return !assignments.some((word) => {
      return word.hasExpansion || word.embeddedCommands.length > 0;
    });
  }
  const unwrappedCommand = _stripBareCommandWrappers(commandWords);
  const firstWord = unwrappedCommand[0];
  if (firstWord === undefined) {
    return true;
  }
  if (firstWord.hasExpansion) {
    return false;
  }
  if (_ALWAYS_PLACEHOLDER_COMMANDS.has(firstWord.value)) {
    return true;
  }
  return firstWord.value === "exit" && _isZeroExitPlaceholder(unwrappedCommand);
}

/** Validates one check entry and returns an error reason if invalid. */
function _validateOneCheck(entry: Readonly<Check>): string | undefined {
  if (!_isWellFormedUtf16(entry.id) || !_CHECK_ID_PATTERN.test(entry.id)) {
    return "Check ID must match ^[A-Za-z0-9_-]{1,48}$.";
  }
  if (!_isWellFormedUtf16(entry.command) || entry.command.trim() === "") {
    return "Check command must be a non-blank well-formed Unicode string.";
  }
  if (_hasControlOrLineSeparator(entry.command)) {
    return "Check command must be a single line without control characters.";
  }
  if (Buffer.byteLength(entry.command, "utf8") > MAX_CHECK_COMMAND_BYTES) {
    return "Check command exceeds the 2,048 UTF-8 byte limit.";
  }
  if (_isPlaceholderCommand(entry.command)) {
    return "Check command must perform real verification, not a placeholder.";
  }
  return undefined;
}

/** Validates uniqueness and per-entry constraints across the whole list. */
function _validateParsedList(entries: readonly Check[]): string | undefined {
  const seenIds = new Set<string>();
  const seenCommands = new Set<string>();
  for (const entry of entries) {
    const entryError = _validateOneCheck(entry);
    if (entryError !== undefined) {
      return entryError;
    }
    if (seenIds.has(entry.id)) {
      return "Check IDs must be distinct.";
    }
    if (seenCommands.has(entry.command)) {
      return "Check commands must be distinct.";
    }
    seenIds.add(entry.id);
    seenCommands.add(entry.command);
  }
  return undefined;
}

/**
 * Computes the canonical SHA-256 declaration digest over ordered
 * `[id, command]` pairs encoded as UTF-8 JSON.
 *
 * Used by `parseChecks` and evidence ledger validation.
 */
export function buildDeclarationDigest(checks: readonly Check[]): string {
  const orderedPairs = checks.map((check) => {
    return [check.id, check.command] as const;
  });
  return createHash("sha256")
    .update(JSON.stringify(orderedPairs), "utf8")
    .digest("hex");
}

/**
 * Parses and validates the caller's `--magpie-checks` flag value into an
 * immutable `Selection`.
 *
 * Only `undefined` yields `{ kind: "omitted" }`. Any other invalid, empty,
 * malformed, duplicate, oversized, control-bearing, or placeholder input
 * rejects the entire declaration with a safe fix example.
 */
export function parseChecks(raw: unknown): Selection {
  if (raw === undefined) {
    return Object.freeze({ kind: "omitted" as const });
  }
  if (
    typeof raw !== "string" ||
    raw.length > _MAX_RAW_DECLARATION_BYTES ||
    Buffer.byteLength(raw, "utf8") > _MAX_RAW_DECLARATION_BYTES ||
    !_isWellFormedUtf16(raw)
  ) {
    return _createInvalidSelection(
      "Declared checks must be a bounded UTF-8 JSON array string.",
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch {
    return _createInvalidSelection("Declared checks must be valid JSON.");
  }
  const zodResult = _DECLARATION_LIST_SCHEMA.safeParse(parsedJson);
  if (!zodResult.success) {
    return _createInvalidSelection(
      "Declared checks must be a JSON array of 1 to 8 {id, command} objects.",
    );
  }
  const validationError = _validateParsedList(zodResult.data);
  if (validationError !== undefined) {
    return _createInvalidSelection(validationError);
  }
  const frozenChecks = Object.freeze(
    zodResult.data.map((entry) => {
      return Object.freeze({ id: entry.id, command: entry.command });
    }),
  );
  return Object.freeze({
    kind: "declared" as const,
    checks: frozenChecks,
    declarationDigest: buildDeclarationDigest(frozenChecks),
  });
}
