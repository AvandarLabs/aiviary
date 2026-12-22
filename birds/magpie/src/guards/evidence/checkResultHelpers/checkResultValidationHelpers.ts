import type { BashToolDetails } from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import {
  extractDetailsSpill,
  type BashResultEvent,
  type ExtractedDetailsSpill,
} from "../../shell/bashAnalysisHelpers.ts";
import {
  isPlainRecord,
  matchFailedTerminalFooter,
  parseTerminalStatus,
} from "../../shell/footerHelpers.ts";
import type { CheckFailureKind } from "../recordsHelpers/recordsHelpers.ts";
import {
  createCallUpdateTracker,
  hasDetailsTruncationFlag,
  type CallUpdateState,
  type CallUpdateTracker,
} from "./callUpdateHelpers.ts";

export {
  createCallUpdateTracker,
  type CallUpdateState,
  type CallUpdateTracker,
};

const _NO_EXIT_CODE_STATUS = "Command terminated without an exit code";

const _TEXT_CONTENT_SCHEMA = z.looseObject({
  type: z.literal("text"),
  text: z.string(),
});

const _IMAGE_CONTENT_SCHEMA = z.looseObject({
  type: z.literal("image"),
  data: z.string(),
  mimeType: z.string(),
});

const _CONTENT_BLOCK_SCHEMA: z.ZodType<BashResultEvent["content"][number]> =
  z.union([_TEXT_CONTENT_SCHEMA, _IMAGE_CONTENT_SCHEMA]);

/** Validated status and metadata extracted from a resolved bash result. */
export type ValidatedResolvedBash = {
  exitCode: number;
  isError: boolean;
  wasSilent: boolean;
  isSpillRequired: boolean;
  detailsSpillPath: string | undefined;
  sourceSpillPaths: string[];
  bashEvent: BashResultEvent;
};

/** Classified thrown execution failure produced by pi's bash tool. */
export type ClassifiedThrownError = {
  failureKind: CheckFailureKind;
  reason: string;
  rawMessage: string;
  hasParsedBody: boolean;
  hasFailedFooter: boolean;
};

/** Inputs for validating one resolved `createBashTool.execute` result. */
export type ValidateResolvedBashOptions = {
  rawResult: unknown;
  toolCallId: string;
  command: string;
  updateState: Readonly<CallUpdateState>;
};

type ParsedStructuredExit = {
  exitCode: number;
  output: string | undefined;
  truncated: boolean;
  spillPath: string | undefined;
  hasSpillKey: boolean;
};

type ValidatedBashEnvelope = {
  content: BashResultEvent["content"];
  rawDetails: Record<string, unknown> | undefined;
  structuredContent: BashResultEvent["structuredContent"];
  isError: boolean;
  structured: ParsedStructuredExit;
};

/** Validates structuredContent exit_code and optional metadata fields. */
function _parseStructuredExitMetadata(
  structuredContent: unknown,
): ParsedStructuredExit | undefined {
  if (!isPlainRecord(structuredContent)) {
    return undefined;
  }
  const exitCode = structuredContent["exit_code"];
  if (
    typeof exitCode !== "number" ||
    !Number.isSafeInteger(exitCode) ||
    exitCode < 0 ||
    Object.is(exitCode, -0)
  ) {
    return undefined;
  }
  const rawOutput = structuredContent["output"];
  if (rawOutput !== undefined && typeof rawOutput !== "string") {
    return undefined;
  }
  const rawTruncated = structuredContent["truncated"];
  if (rawTruncated !== undefined && typeof rawTruncated !== "boolean") {
    return undefined;
  }
  const rawPath = structuredContent["full_output_path"];
  const rawError = structuredContent["full_output_error"];
  return {
    exitCode,
    output: rawOutput,
    truncated: rawTruncated === true,
    spillPath:
      typeof rawPath === "string" && rawPath.length > 0 ? rawPath : undefined,
    hasSpillKey: rawPath !== undefined || rawError !== undefined,
  };
}

/** Computes whether any spill or truncation metadata requires retention. */
function _isSpillRequiredForResult(
  options: Readonly<{
    rawDetails: unknown;
    detailsSpill: ExtractedDetailsSpill;
    structured: ParsedStructuredExit;
    updateState: Readonly<CallUpdateState>;
  }>,
): boolean {
  const { rawDetails, detailsSpill, structured, updateState } = options;
  return (
    hasDetailsTruncationFlag(rawDetails) ||
    detailsSpill.hasPathKey ||
    detailsSpill.hasErrorKey ||
    structured.truncated ||
    structured.hasSpillKey ||
    updateState.sawTruncation ||
    updateState.sawSpill ||
    updateState.sawSpillError ||
    updateState.sawConflict
  );
}

/** Projects validated details keys onto a `BashToolDetails` object. */
function _toBashToolDetails(
  options: Readonly<{
    rawDetails: Record<string, unknown> | undefined;
    detailsSpill: ExtractedDetailsSpill;
  }>,
): BashToolDetails | undefined {
  const { rawDetails, detailsSpill } = options;
  if (rawDetails === undefined) {
    return undefined;
  }
  const details: BashToolDetails = {
    ...(detailsSpill.pathValue !== undefined
      ? { fullOutputPath: detailsSpill.pathValue }
      : {}),
    ...(detailsSpill.errorValue !== undefined
      ? { fullOutputError: detailsSpill.errorValue }
      : detailsSpill.hasInvalidPath || detailsSpill.hasErrorKey
        ? { fullOutputError: "Invalid bash spill details metadata." }
        : {}),
  };
  return details;
}

/** Projects validated structured exit metadata onto a JSON-safe record. */
function _toStructuredJsonValue(
  structured: Readonly<ParsedStructuredExit>,
): BashResultEvent["structuredContent"] {
  return {
    exit_code: structured.exitCode,
    ...(structured.output !== undefined ? { output: structured.output } : {}),
    truncated: structured.truncated,
    ...(structured.spillPath !== undefined
      ? { full_output_path: structured.spillPath }
      : {}),
    ...(structured.hasSpillKey && structured.spillPath === undefined
      ? { full_output_error: "Invalid structured spill metadata." }
      : {}),
  };
}

/** Parses array content blocks into validated `BashResultEvent` content. */
function _parseContentBlocks(
  rawContent: unknown,
): BashResultEvent["content"] | undefined {
  const result = z.array(_CONTENT_BLOCK_SCHEMA).safeParse(rawContent);
  return result.success ? result.data : undefined;
}

/** Collects unique non-empty spill paths from update, details, and struct. */
function _collectSourceSpillPaths(
  options: Readonly<{
    updateState: Readonly<CallUpdateState>;
    detailsPath: string | undefined;
    structuredPath: string | undefined;
  }>,
): string[] {
  return [
    ...options.updateState.observedSpillPaths,
    ...(options.detailsPath !== undefined ? [options.detailsPath] : []),
    ...(options.structuredPath !== undefined ? [options.structuredPath] : []),
  ];
}

/** Validates envelope fields (`content`, `details`, `isError`, `exit_code`). */
function _parseValidatedBashEnvelope(
  rawResult: unknown,
): ValidatedBashEnvelope | undefined {
  if (!isPlainRecord(rawResult)) {
    return undefined;
  }
  const content = _parseContentBlocks(rawResult["content"]);
  if (content === undefined) {
    return undefined;
  }
  const rawDetails = rawResult["details"];
  const rawIsError = rawResult["isError"];
  if (
    (rawDetails !== undefined && !isPlainRecord(rawDetails)) ||
    (rawIsError !== undefined && typeof rawIsError !== "boolean")
  ) {
    return undefined;
  }
  const structured = _parseStructuredExitMetadata(
    rawResult["structuredContent"],
  );
  if (
    structured === undefined ||
    (structured.exitCode === 0 && rawIsError === true) ||
    (structured.exitCode > 0 && rawIsError !== true)
  ) {
    return undefined;
  }
  return {
    content,
    rawDetails,
    structuredContent: _toStructuredJsonValue(structured),
    isError: rawIsError === true,
    structured,
  };
}

/**
 * Validates resolved `createBashTool.execute` output strictly against
 * `structuredContent.exit_code` and `isError` consistency.
 *
 * Returns `undefined` when metadata is missing, malformed, or contradictory.
 */
export function validateResolvedBashResult(
  options: Readonly<ValidateResolvedBashOptions>,
): ValidatedResolvedBash | undefined {
  const envelope = _parseValidatedBashEnvelope(options.rawResult);
  if (envelope === undefined) {
    return undefined;
  }
  const { content, rawDetails, structuredContent, isError, structured } =
    envelope;
  const detailsSpill = extractDetailsSpill(rawDetails);
  const bashEvent: BashResultEvent = {
    type: "tool_result",
    toolName: "bash",
    toolCallId: options.toolCallId,
    input: { command: options.command },
    content,
    details: _toBashToolDetails({ rawDetails, detailsSpill }),
    structuredContent,
    isError,
  };
  return {
    exitCode: structured.exitCode,
    isError,
    wasSilent: structured.output === "",
    isSpillRequired: _isSpillRequiredForResult({
      rawDetails,
      detailsSpill,
      structured,
      updateState: options.updateState,
    }),
    detailsSpillPath: detailsSpill.pathValue,
    sourceSpillPaths: _collectSourceSpillPaths({
      updateState: options.updateState,
      detailsPath: detailsSpill.pathValue,
      structuredPath: structured.spillPath,
    }),
    bashEvent,
  };
}

/** Classifies a thrown error that did not match timeout or abort status. */
function _classifyOtherThrownError(rawMessage: string): ClassifiedThrownError {
  const hasNoExitCode =
    rawMessage === _NO_EXIT_CODE_STATUS ||
    rawMessage.endsWith(`\n\n${_NO_EXIT_CODE_STATUS}`);
  if (hasNoExitCode) {
    return {
      failureKind: "invalid-status",
      reason: "Check terminated without an exit code.",
      rawMessage,
      hasParsedBody: true,
      hasFailedFooter: false,
    };
  }
  return {
    failureKind: "execution-error",
    reason: "Check execution failed unexpectedly.",
    rawMessage,
    hasParsedBody: false,
    hasFailedFooter: false,
  };
}

/**
 * Classifies a thrown `createBashTool.execute` error using the shell terminal
 * status helper and signal state. Never turns an exception into a pass.
 */
export function classifyThrownBashError(
  options: Readonly<{ error: unknown; isSignalAborted: boolean }>,
): ClassifiedThrownError {
  const rawMessage =
    options.error instanceof Error ? options.error.message : "";
  const parsed = parseTerminalStatus({ rawText: rawMessage, isError: true });
  if (parsed.kind === "timeout") {
    return {
      failureKind: "timeout",
      reason: `Check timed out after ${parsed.timeoutSeconds}s.`,
      rawMessage,
      hasParsedBody: true,
      hasFailedFooter:
        matchFailedTerminalFooter({ body: parsed.body }) !== undefined,
    };
  }
  if (parsed.kind === "abort" || options.isSignalAborted) {
    return {
      failureKind: "aborted",
      reason: "Check execution was aborted.",
      rawMessage,
      hasParsedBody: parsed.kind === "abort",
      hasFailedFooter:
        parsed.kind === "abort" &&
        matchFailedTerminalFooter({ body: parsed.body }) !== undefined,
    };
  }
  return _classifyOtherThrownError(rawMessage);
}
