import { createHash } from "node:crypto";
import { z } from "zod";
import { isPlaceholderCommand } from "./placeholderHelpers.ts";

/** Maximum number of checks permitted in one `--magpie-checks` declaration. */
export const MAX_DECLARED_CHECKS = 8;

/**
 * Maximum number of checks in one evidence ledger.
 *
 * Higher than `MAX_DECLARED_CHECKS`, because a build step that fixes a finding
 * also runs the finding's command and those of earlier fixes.
 */
export const MAX_LEDGER_CHECKS = 16;

/** Maximum length in characters for one declared check identifier. */
export const MAX_CHECK_ID_LENGTH = 48;

/** Maximum size in UTF-8 bytes for one declared check command. */
export const MAX_CHECK_COMMAND_BYTES = 2_048;

/** Safe example flag shown when `--magpie-checks` input is rejected. */
export const MAGPIE_CHECKS_FIX_EXAMPLE =
  '--magpie-checks=\'[{"id":"unit","command":"pnpm test"}]\'';

const _MAX_RAW_DECLARATION_BYTES = 262_144;
const _CHECK_ID_PATTERN = /^[A-Za-z0-9_-]{1,48}$/;

const _DECLARATION_LIST_SCHEMA = z
  .array(
    z.strictObject({
      id: z.string(),
      command: z.string(),
    }),
  )
  .min(1);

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
function _createInvalidSelection(
  options: Readonly<{ reason: string; maxChecks?: number }>,
): Selection {
  const { reason, maxChecks = MAX_DECLARED_CHECKS } = options;
  return Object.freeze({
    kind: "invalid" as const,
    reason,
    fix: `Pass a JSON array of 1 to ${maxChecks} checks, for example: ${MAGPIE_CHECKS_FIX_EXAMPLE}`,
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
  if (isPlaceholderCommand(entry.command)) {
    return "Check command must perform real verification, not a placeholder.";
  }
  return undefined;
}

/** Validates uniqueness and per-entry constraints across the whole list. */
function _validateParsedList(entries: readonly Check[]): string | undefined {
  const seenIds = new Set<string>();
  const seenCommands = new Set<string>();
  return entries.reduce<string | undefined>((firstError, entry) => {
    if (firstError !== undefined) {
      return firstError;
    }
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
    return undefined;
  }, undefined);
}

/**
 * Computes the canonical SHA-256 declaration digest over ordered
 * `[id, command]` pairs encoded as UTF-8 JSON.
 *
 * Used by `parseChecks` and evidence ledger validation.
 */
export function makeDeclarationDigestFromChecks(
  checks: readonly Check[],
): string {
  const orderedPairs = checks.map((check) => {
    return [check.id, check.command] as const;
  });
  return createHash("sha256")
    .update(JSON.stringify(orderedPairs), "utf8")
    .digest("hex");
}

/** Parses raw JSON without throwing into a discriminated result. */
function _tryParseJson(
  raw: string,
): { ok: true; value: unknown } | { ok: false } {
  try {
    const value: unknown = JSON.parse(raw);
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

/**
 * Validates a list of 1 to `maxChecks` checks into an immutable `Selection`.
 *
 * `parseChecks` uses it for the caller's declaration, and evidence ledgers use
 * it with their own higher limit.
 */
export function createSelectionFromChecks(
  options: Readonly<{ checks: unknown; maxChecks?: number }>,
): Selection {
  const { checks, maxChecks = MAX_DECLARED_CHECKS } = options;
  const zodResult = _DECLARATION_LIST_SCHEMA.max(maxChecks).safeParse(checks);
  if (!zodResult.success) {
    return _createInvalidSelection({
      reason: `Declared checks must be a JSON array of 1 to ${maxChecks} {id, command} objects.`,
      maxChecks,
    });
  }
  const validationError = _validateParsedList(zodResult.data);
  if (validationError !== undefined) {
    return _createInvalidSelection({ reason: validationError, maxChecks });
  }
  const frozenChecks = Object.freeze(
    zodResult.data.map((entry) => {
      return Object.freeze({ id: entry.id, command: entry.command });
    }),
  );
  return Object.freeze({
    kind: "declared" as const,
    checks: frozenChecks,
    declarationDigest: makeDeclarationDigestFromChecks(frozenChecks),
  });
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
    return _createInvalidSelection({
      reason: "Declared checks must be a bounded UTF-8 JSON array string.",
    });
  }
  const parsedJson = _tryParseJson(raw);
  if (!parsedJson.ok) {
    return _createInvalidSelection({
      reason: "Declared checks must be valid JSON.",
    });
  }
  return createSelectionFromChecks({ checks: parsedJson.value });
}
