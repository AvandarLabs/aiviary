import { escapeForDisplay } from "../safety/safetyConfirmHelpers.ts";
import {
  SPILL_LOSS_MESSAGE,
  matchFailedTerminalFooter,
  matchSavedTerminalFooter,
  parseTerminalStatus,
} from "../shell/footerHelpers.ts";
import { MAX_CHECK_TAIL_BYTES } from "./recordsHelpers/recordsHelpers.ts";

/** Bounded escaped UTF-8 output tail and whether clipping occurred. */
export type CheckTail = {
  tail: string;
  truncated: boolean;
};

/** Inputs for stripping, redacting, and clipping one check output preview. */
export type SanitizeCheckPreviewOptions = {
  rawText: string;
  stripExitCode?: number;
  stripThrownStatus?: boolean;
  stripFooterPaths?: readonly string[];
  stripLossFooter?: boolean;
  wasSilent: boolean;
  wasAlreadyTruncated: boolean;
  declaredCommands: readonly string[];
  spillPathsToRedact: readonly string[];
  spillDirectoriesToRedact?: readonly string[];
};

type TailAccumulator = {
  reversedUnits: string[];
  usedBytes: number;
  clipped: boolean;
};

type RedactPreviewOptions = {
  text: string;
  declaredCommands: readonly string[];
  spillPathsToRedact: readonly string[];
  spillDirectoriesToRedact: readonly string[];
};

const _MAX_TAIL_UTF16_UNITS = MAX_CHECK_TAIL_BYTES * 2 + 2;
const _FOOTER_START_MARKER = "\n\n[Showing ";
const _NO_EXIT_CODE_STATUS = "Command terminated without an exit code";
const _LOSS_FOOTER_ENDING = `. ${SPILL_LOSS_MESSAGE}]`;
const _SIZE_PATTERN = String.raw`(?:\d+B|\d+\.\dKB|\d+\.\dMB)`;
const _SHOWING_CLAUSE_PATTERN = new RegExp(
  `^(?:Showing last ${_SIZE_PATTERN} of line \\d+ \\(line is ${_SIZE_PATTERN}\\)|Showing lines \\d+-\\d+ of \\d+(?: \\(50\\.0KB limit\\))?)$`,
);
const _SPILL_FILENAME_FRAGMENT =
  "(?:pi-bash-[0-9a-f]{16}\\.log|bash-[0-9a-f]{16,64}\\.log)";
const _SPILL_PATH_PATTERN =
  /(?:\/[^\s\]"'`<>|;]+)?(?:\/pi-bash-[0-9a-f]{16}\.log|\/spills\/bash-[0-9a-f]{16,64}\.log|\bspills\/bash-[0-9a-f]{16,64}\.log)/g;

/** Escapes a literal text for use in a regular expression. */
export function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Escapes one Unicode code point or unpaired UTF-16 surrogate safely. */
function _escapeCodePointUnit(character: string): string {
  const codePoint = character.codePointAt(0) ?? 0;
  if (character.length === 1 && codePoint >= 0xd800 && codePoint <= 0xdfff) {
    return `\\u${codePoint.toString(16).padStart(4, "0")}`;
  }
  return escapeForDisplay(character);
}

/** Slices a bounded trailing suffix without bisecting a surrogate pair. */
function _sliceBoundedTrailingSuffix(text: string): {
  suffix: string;
  droppedPrefix: boolean;
} {
  if (text.length <= _MAX_TAIL_UTF16_UNITS) {
    return { suffix: text, droppedPrefix: false };
  }
  const rawStart = text.length - _MAX_TAIL_UTF16_UNITS;
  const startUnit = text.charCodeAt(rawStart);
  const priorUnit = text.charCodeAt(rawStart - 1);
  const isTrailingSurrogate =
    startUnit >= 0xdc00 &&
    startUnit <= 0xdfff &&
    priorUnit >= 0xd800 &&
    priorUnit <= 0xdbff;
  const startIndex = isTrailingSurrogate ? rawStart + 1 : rawStart;
  return { suffix: text.slice(startIndex), droppedPrefix: true };
}

/** Strips a verified pi terminal status suffix from `rawText`. */
function _stripGeneratedStatus(
  options: Readonly<{
    rawText: string;
    stripExitCode: number | undefined;
    stripThrownStatus: boolean;
  }>,
): string {
  const { rawText, stripExitCode, stripThrownStatus } = options;
  if (stripExitCode !== undefined && stripExitCode > 0) {
    const parsed = parseTerminalStatus({ rawText, isError: true });
    return parsed.kind === "exit" && parsed.exitCode === stripExitCode
      ? parsed.body
      : rawText;
  }
  if (!stripThrownStatus) {
    return rawText;
  }
  const parsed = parseTerminalStatus({ rawText, isError: true });
  if (parsed.kind === "timeout" || parsed.kind === "abort") {
    return parsed.body;
  }
  if (rawText === _NO_EXIT_CODE_STATUS) {
    return "";
  }
  const suffix = `\n\n${_NO_EXIT_CODE_STATUS}`;
  return rawText.endsWith(suffix)
    ? rawText.slice(0, rawText.length - suffix.length)
    : rawText;
}

/** Finds the start index of a `[Showing ...]` loss footer at end of `body`. */
function _findLossFooterStart(body: string): number | undefined {
  if (!body.endsWith(_LOSS_FOOTER_ENDING)) {
    return undefined;
  }
  const beforeEnding = body.slice(0, body.length - _LOSS_FOOTER_ENDING.length);
  const footerStart = beforeEnding.lastIndexOf(_FOOTER_START_MARKER);
  if (footerStart === -1) {
    return undefined;
  }
  const showingClause = beforeEnding.slice(footerStart + 3);
  return _SHOWING_CLAUSE_PATTERN.test(showingClause) ? footerStart : undefined;
}

/** Strips a verified pi spill footer from the end of `body`. */
function _stripGeneratedSpillFooter(
  options: Readonly<{
    body: string;
    stripFooterPaths: readonly string[];
    stripLossFooter: boolean;
  }>,
): string {
  const { body, stripFooterPaths, stripLossFooter } = options;
  const matchedSaved = stripFooterPaths
    .map((expectedPath) => {
      return matchSavedTerminalFooter({ body, expectedPath });
    })
    .find((matched) => {
      return matched !== undefined;
    });
  if (matchedSaved !== undefined) {
    const startIndex =
      matchedSaved.prefixBeforeMessage.lastIndexOf(_FOOTER_START_MARKER);
    return startIndex === -1 ? body : body.slice(0, startIndex);
  }
  if (!stripLossFooter) {
    return body;
  }
  const lossStart = _findLossFooterStart(body);
  if (lossStart !== undefined) {
    return body.slice(0, lossStart);
  }
  const failedFooter = matchFailedTerminalFooter({ body });
  if (failedFooter === undefined) {
    return body;
  }
  const failedStart =
    failedFooter.prefixBeforeMessage.lastIndexOf(_FOOTER_START_MARKER);
  return failedStart === -1 ? body : body.slice(0, failedStart);
}

/** Collects macOS `/private` aliases alongside exact spill paths. */
function _expandPathAliases(rawPath: string): string[] {
  if (rawPath.length === 0) {
    return [];
  }
  const alias = rawPath.startsWith("/private/")
    ? rawPath.slice("/private".length)
    : rawPath.startsWith("/var/") || rawPath.startsWith("/tmp/")
      ? `/private${rawPath}`
      : undefined;
  return [rawPath, alias].filter((entry): entry is string => {
    return entry !== undefined;
  });
}

/** Redacts spill files rooted under known directories, including spaces. */
function _redactDirectorySpillFiles(
  options: Readonly<{ text: string; directories: readonly string[] }>,
): string {
  const variants = Array.from(
    new Set(
      options.directories.flatMap((directory) => {
        return _expandPathAliases(directory);
      }),
    ),
  ).sort((left, right) => {
    return right.length - left.length;
  });
  return variants.reduce((currentText, directory) => {
    const pattern = new RegExp(
      `${escapeRegExpLiteral(directory)}/${_SPILL_FILENAME_FRAGMENT}`,
      "g",
    );
    return currentText.replace(pattern, "[redacted]");
  }, options.text);
}

/** Redacts declared commands and spill paths from `text` before clipping. */
function _redactDeclarationsAndSpillPaths(
  options: Readonly<RedactPreviewOptions>,
): string {
  const literalTargets = new Set<string>();
  options.declaredCommands.forEach((command) => {
    if (command.length > 0) {
      literalTargets.add(command);
    }
    const trimmed = command.trim();
    if (trimmed.length > 0) {
      literalTargets.add(trimmed);
    }
  });
  options.spillPathsToRedact.forEach((spillPath) => {
    _expandPathAliases(spillPath).forEach((variant) => {
      literalTargets.add(variant);
    });
  });
  const sortedTargets = Array.from(literalTargets).sort((left, right) => {
    return right.length - left.length;
  });
  const afterLiterals = sortedTargets.reduce((currentText, literal) => {
    return currentText.replaceAll(literal, "[redacted]");
  }, options.text);
  const afterDirectories = _redactDirectorySpillFiles({
    text: afterLiterals,
    directories: options.spillDirectoriesToRedact,
  });
  return afterDirectories.replace(_SPILL_PATH_PATTERN, "[redacted]");
}

/**
 * Escapes `text` per code point with `escapeForDisplay` (escaping unpaired
 * surrogates too) and retains complete escaped units from the tail within
 * 4,096 UTF-8 bytes without splitting escapes or multibyte characters.
 *
 * Called by `sanitizeCheckPreview` and `runChecks` when persisting output.
 */
export function makeCheckTailFromText(text: string): CheckTail {
  if (text.length === 0) {
    return { tail: "", truncated: false };
  }
  const { suffix, droppedPrefix } = _sliceBoundedTrailingSuffix(text);
  const codePoints = Array.from(suffix);
  const accumulated = codePoints.reduceRight<TailAccumulator>(
    (state, character) => {
      if (state.clipped) {
        return state;
      }
      const escapedUnit = _escapeCodePointUnit(character);
      const unitBytes = Buffer.byteLength(escapedUnit, "utf8");
      if (state.usedBytes + unitBytes > MAX_CHECK_TAIL_BYTES) {
        return { ...state, clipped: true };
      }
      state.reversedUnits.push(escapedUnit);
      state.usedBytes += unitBytes;
      return state;
    },
    { reversedUnits: [], usedBytes: 0, clipped: false },
  );
  return {
    tail: accumulated.reversedUnits.reverse().join(""),
    truncated: droppedPrefix || accumulated.clipped,
  };
}

/**
 * Strips generated pi status and spill footers, normalizes silence, redacts
 * raw declared commands and spill paths before clipping, and bounds escaped
 * output to 4,096 UTF-8 bytes.
 *
 * Called by `runChecks` before recording check results in `ledger.jsonl`.
 */
export function sanitizeCheckPreview(
  options: Readonly<SanitizeCheckPreviewOptions>,
): CheckTail {
  const withoutStatus = _stripGeneratedStatus({
    rawText: options.rawText,
    stripExitCode: options.stripExitCode,
    stripThrownStatus: options.stripThrownStatus === true,
  });
  const withoutFooter = _stripGeneratedSpillFooter({
    body: withoutStatus,
    stripFooterPaths: options.stripFooterPaths ?? [],
    stripLossFooter: options.stripLossFooter === true,
  });
  const normalized =
    options.wasSilent &&
    (withoutFooter === "(no output)" || withoutFooter === "")
      ? ""
      : withoutFooter;
  const redacted = _redactDeclarationsAndSpillPaths({
    text: normalized,
    declaredCommands: options.declaredCommands,
    spillPathsToRedact: options.spillPathsToRedact,
    spillDirectoriesToRedact: options.spillDirectoriesToRedact ?? [],
  });
  const bounded = makeCheckTailFromText(redacted);
  return {
    tail: bounded.tail,
    truncated: options.wasAlreadyTruncated || bounded.truncated,
  };
}
