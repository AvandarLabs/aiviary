import { isSafePlanningRelativePath } from "../records/recordsPathHelpers.ts";
import {
  isPlainRecord,
  isWellFormedUtf16,
} from "../sharedHelpers/jsonObjectHelpers.ts";
import type {
  PendingReadCall,
  ReadTruncationDetails,
} from "./citations.types.ts";

const _ALLOWED_READ_ARG_KEYS = new Set(["path", "offset", "limit"]);
const _FIRST_LINE_EXCEEDS_PATTERN =
  /^\[Line ([1-9]\d*) is [^,\]]+, exceeds [^\]]+ limit\. Use bash: sed -n '([1-9]\d*)p' .+ \| head -c \d+\]$/;
const _TRUNCATED_FOOTER_PATTERN =
  /\n\n\[Showing lines ([1-9]\d*)-([1-9]\d*) of ([1-9]\d*)(?: \([^)\n]+ limit\))?\. Use offset=([1-9]\d*) to continue\.\]$/;
const _PAGING_FOOTER_PATTERN =
  /\n\n\[([1-9]\d*) more lines in file\. Use offset=([1-9]\d*) to continue\.\]$/;

type ExtractVisibleLinesOptions = {
  rawText: string;
  startLine: number;
  limit: number | undefined;
  truncation: ReadTruncationDetails;
  maxSingleReadLines: number;
};

type StripTruncationFooterOptions = {
  rawText: string;
  startLine: number;
  expectedLines: number | undefined;
  expectedContent: string | undefined;
};

/** Checks whether an optional read paging argument is a positive safe int. */
function _isOptionalPositiveInt(value: unknown): value is number | undefined {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 1)
  );
}

/** Strips at most one trailing `\r` from an `\n`-split text line. */
function _stripTrailingCarriageReturn(line: string): string {
  return line.endsWith("\r") ? line.slice(0, -1) : line;
}

/** Normalizes `\n`-split lines, optionally dropping one EOF empty element. */
export function normalizeLines(
  options: Readonly<{ rawText: string; dropTrailingEof: boolean }>,
): string[] {
  const split = options.rawText.split("\n");
  if (options.dropTrailingEof && options.rawText.endsWith("\n")) {
    split.pop();
  }
  return split.map(_stripTrailingCarriageReturn);
}

/** Parses and validates `tool_execution_start.args` for a stock `read` call. */
export function parsePendingReadCall(
  options: Readonly<{ toolCallId: string; args: unknown }>,
): PendingReadCall | undefined {
  if (!isPlainRecord(options.args)) {
    return undefined;
  }
  const hasUnsupportedKey = Object.keys(options.args).some((key) => {
    return !_ALLOWED_READ_ARG_KEYS.has(key);
  });
  if (hasUnsupportedKey) {
    return undefined;
  }
  const rawPath = options.args["path"];
  const rawOffset = options.args["offset"];
  const rawLimit = options.args["limit"];
  if (
    typeof rawPath !== "string" ||
    !isSafePlanningRelativePath(rawPath) ||
    !_isOptionalPositiveInt(rawOffset) ||
    !_isOptionalPositiveInt(rawLimit)
  ) {
    return undefined;
  }
  return {
    toolCallId: options.toolCallId,
    path: rawPath,
    startLine: rawOffset ?? 1,
    limit: rawLimit,
  };
}

/** Inspects `result.details` to reject images/redirects and read truncation. */
export function parseReadTruncationDetails(
  details: unknown,
): ReadTruncationDetails {
  if (details === undefined) {
    return { kind: "none" };
  }
  if (
    !isPlainRecord(details) ||
    details["readDirRedirect"] !== undefined ||
    details["imageUnsupportedByModel"] !== undefined
  ) {
    return { kind: "exclude" };
  }
  const truncation = details["truncation"];
  if (truncation === undefined) {
    return { kind: "none" };
  }
  if (
    !isPlainRecord(truncation) ||
    truncation["firstLineExceedsLimit"] === true
  ) {
    return { kind: "exclude" };
  }
  if (truncation["truncated"] !== true) {
    return truncation["truncated"] === false
      ? { kind: "none" }
      : { kind: "exclude" };
  }
  const outputLines = truncation["outputLines"];
  const content = truncation["content"];
  if (
    typeof outputLines !== "number" ||
    !Number.isSafeInteger(outputLines) ||
    outputLines <= 0 ||
    (content !== undefined && typeof content !== "string")
  ) {
    return { kind: "exclude" };
  }
  return { kind: "truncated", outputLines, content };
}

/** Extracts text from `result.content`, rejecting images or non-text blocks. */
export function extractStrictTextResult(
  options: Readonly<{ content: unknown; maxSingleReadBytes: number }>,
): string | undefined {
  if (!Array.isArray(options.content) || options.content.length === 0) {
    return undefined;
  }
  const texts: string[] = [];
  const allText = options.content.every((block) => {
    if (
      !isPlainRecord(block) ||
      block["type"] !== "text" ||
      typeof block["text"] !== "string"
    ) {
      return false;
    }
    texts.push(block["text"]);
    return true;
  });
  if (!allText) {
    return undefined;
  }
  const joined = texts.join("");
  if (
    !isWellFormedUtf16(joined) ||
    Buffer.byteLength(joined, "utf8") > options.maxSingleReadBytes
  ) {
    return undefined;
  }
  return joined;
}

/** Strips a stock `[Showing lines ...]` truncation footer when valid. */
function _stripTruncationFooter(
  options: Readonly<StripTruncationFooterOptions>,
): string[] | undefined {
  const match = _TRUNCATED_FOOTER_PATTERN.exec(options.rawText);
  if (match === null) {
    return undefined;
  }
  const footerStart = Number(match[1]);
  const footerEnd = Number(match[2]);
  const footerTotal = Number(match[3]);
  const footerNext = Number(match[4]);
  const footerLineCount = footerEnd - footerStart + 1;
  if (
    footerStart !== options.startLine ||
    footerEnd < footerStart ||
    footerNext !== footerEnd + 1 ||
    footerEnd >= footerTotal ||
    (options.expectedLines !== undefined &&
      footerLineCount !== options.expectedLines)
  ) {
    return undefined;
  }
  const body = options.rawText.slice(0, match.index);
  if (
    options.expectedContent !== undefined &&
    body !== options.expectedContent
  ) {
    return undefined;
  }
  const lines = normalizeLines({ rawText: body, dropTrailingEof: false });
  return lines.length === footerLineCount ? lines : undefined;
}

/** Strips a user-limited `[N more lines in file...]` footer when valid. */
function _stripPagingFooter(
  options: Readonly<{ rawText: string; startLine: number; limit: number }>,
): string[] | undefined {
  const match = _PAGING_FOOTER_PATTERN.exec(options.rawText);
  if (match === null) {
    return undefined;
  }
  const footerNext = Number(match[2]);
  if (footerNext !== options.startLine + options.limit) {
    return undefined;
  }
  const body = options.rawText.slice(0, match.index);
  const lines = normalizeLines({ rawText: body, dropTrailingEof: false });
  return lines.length === options.limit ? lines : undefined;
}

/** Extracts visible lines when `details.truncation` was not truncated. */
function _extractUntruncatedVisibleLines(
  options: Readonly<{
    rawText: string;
    startLine: number;
    limit: number | undefined;
  }>,
): string[] | undefined {
  const { rawText, startLine, limit } = options;
  const firstExceeds = _FIRST_LINE_EXCEEDS_PATTERN.exec(rawText);
  if (
    firstExceeds !== null &&
    firstExceeds[1] === firstExceeds[2] &&
    Number(firstExceeds[1]) === startLine
  ) {
    return undefined;
  }
  const stripped =
    _stripTruncationFooter({
      rawText,
      startLine,
      expectedLines: undefined,
      expectedContent: undefined,
    }) ??
    (limit !== undefined
      ? _stripPagingFooter({ rawText, startLine, limit })
      : undefined);
  if (stripped !== undefined) {
    return stripped;
  }
  return rawText === ""
    ? undefined
    : normalizeLines({ rawText, dropTrailingEof: true });
}

/** Extracts exact visible file lines, excluding notices and paging footers. */
export function extractVisibleLines(
  options: Readonly<ExtractVisibleLinesOptions>,
): string[] | undefined {
  const { rawText, startLine, limit, truncation, maxSingleReadLines } = options;
  if (truncation.kind === "exclude") {
    return undefined;
  }
  const lines =
    truncation.kind === "truncated"
      ? _stripTruncationFooter({
          rawText,
          startLine,
          expectedLines: truncation.outputLines,
          expectedContent: truncation.content,
        })
      : _extractUntruncatedVisibleLines({ rawText, startLine, limit });
  if (
    lines === undefined ||
    lines.length === 0 ||
    lines.length > maxSingleReadLines ||
    (limit !== undefined && lines.length > limit) ||
    !Number.isSafeInteger(startLine + lines.length - 1)
  ) {
    return undefined;
  }
  return lines;
}
