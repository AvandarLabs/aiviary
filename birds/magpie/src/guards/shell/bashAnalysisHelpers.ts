import type {
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import {
  findLastTextBlock,
  isPlainRecord,
  makeLossDetailsFromDetails,
  makeLossStructuredContentFromContent,
  matchFailedTerminalFooter,
  matchSavedTerminalFooter,
  parseTerminalStatus,
  replaceContentTextAt,
  SPILL_LOSS_MESSAGE,
} from "./footerHelpers.ts";
import type { RetainedSpill, ShellFailure } from "./shell.types.ts";

/** Bash branch of pi's `ToolResultEvent` union. */
export type BashResultEvent = Extract<ToolResultEvent, { toolName: "bash" }>;

/** Unverified exit or timeout failure parsed from one bash result. */
export type FailureCandidate =
  | { kind: "exit"; exitCode: number }
  | { kind: "timeout"; timeoutSeconds: number; shellExitCode?: number };

/** Extracted spill keys from untrusted `details` metadata. */
export type ExtractedDetailsSpill = {
  hasPathKey: boolean;
  pathValue: string | undefined;
  hasInvalidPath: boolean;
  hasErrorKey: boolean;
  errorValue: string | undefined;
};

/** Parsed bash result status, failure candidate, and spill metadata. */
export type AnalyzedBashResult = {
  textBlock: { index: number; text: string } | undefined;
  body: string;
  trailingStatus: string;
  isThrownTimeoutOrAbort: boolean;
  failureCandidate: FailureCandidate | undefined;
  detailsSpill: ExtractedDetailsSpill;
  structuredSpillPath: string | undefined;
  hasStructuredSpillKey: boolean;
};

/** Options for constructing a modified bash tool result. */
export type BuildModifiedResultOptions = {
  event: BashResultEvent;
  content: BashResultEvent["content"];
  details: Record<string, unknown>;
  structuredContent: ToolResultEventResult["structuredContent"];
};

/** Options for rewriting a matched terminal footer inside bash content. */
export type RewriteFooterOptions = {
  event: BashResultEvent;
  analysis: AnalyzedBashResult;
  prefixBeforeMessage: string | undefined;
  footerMessage: string;
};

/** Internal outcome returned after handling one bash `tool_result`. */
export type ShellFinishOutcome = {
  result: ToolResultEventResult | undefined;
  retainedSpill: RetainedSpill | undefined;
};

type AnalyzeUnstructuredOptions = {
  textBlock: { index: number; text: string } | undefined;
  parsedStatus: ReturnType<typeof parseTerminalStatus>;
  detailsSpill: ExtractedDetailsSpill;
  structuredSpillPath: string | undefined;
  hasStructuredSpillKey: boolean;
};

/**
 * Builds a concrete `ShellFailure` from a candidate and optional path.
 *
 * Called by `createShell` after finishing a bash tool result.
 */
export function makeFailureFromCandidate(
  options: Readonly<{
    candidate: FailureCandidate | undefined;
    retainedPath: string | undefined;
  }>,
): ShellFailure | undefined {
  const { candidate, retainedPath } = options;
  if (candidate === undefined) {
    return undefined;
  }
  if (candidate.kind === "exit") {
    return retainedPath === undefined
      ? { kind: "exit", exitCode: candidate.exitCode }
      : {
          kind: "exit",
          exitCode: candidate.exitCode,
          outputPath: retainedPath,
        };
  }
  return {
    kind: "timeout",
    timeoutSeconds: candidate.timeoutSeconds,
    ...(candidate.shellExitCode !== undefined
      ? { shellExitCode: candidate.shellExitCode }
      : {}),
    ...(retainedPath !== undefined ? { outputPath: retainedPath } : {}),
  };
}

/**
 * Extracts spill metadata fields from an untrusted `details` object.
 *
 * Called by `createShell` and `analyzeBashResult`.
 */
export function extractDetailsSpill(details: unknown): ExtractedDetailsSpill {
  if (!isPlainRecord(details)) {
    return {
      hasPathKey: false,
      pathValue: undefined,
      hasInvalidPath: false,
      hasErrorKey: false,
      errorValue: undefined,
    };
  }
  const rawPath = details["fullOutputPath"];
  const rawError = details["fullOutputError"];
  const hasPathKey = rawPath !== undefined;
  const hasErrorKey = rawError !== undefined;
  const pathValue =
    typeof rawPath === "string" && rawPath.length > 0 ? rawPath : undefined;
  const errorValue = typeof rawError === "string" ? rawError : undefined;
  return {
    hasPathKey,
    pathValue,
    hasInvalidPath: hasPathKey && pathValue === undefined,
    hasErrorKey,
    errorValue,
  };
}

/** Extracts exit code and spill keys from `structuredContent` when present. */
function _extractStructuredSpill(structuredContent: unknown): {
  exitCode: number | undefined;
  spillPath: string | undefined;
  hasSpillKey: boolean;
} {
  if (!isPlainRecord(structuredContent)) {
    return { exitCode: undefined, spillPath: undefined, hasSpillKey: false };
  }
  const rawExitCode = structuredContent["exit_code"];
  const exitCode =
    typeof rawExitCode === "number" && Number.isSafeInteger(rawExitCode)
      ? rawExitCode
      : undefined;
  const rawPath = structuredContent["full_output_path"];
  const spillPath = typeof rawPath === "string" ? rawPath : undefined;
  const hasSpillKey =
    rawPath !== undefined ||
    structuredContent["full_output_error"] !== undefined;
  return { exitCode, spillPath, hasSpillKey };
}

/** Maps a parsed unstructured status line to a timeout or exit failure. */
function _buildUnstructuredFailureCandidate(
  parsedStatus: ReturnType<typeof parseTerminalStatus>,
): FailureCandidate | undefined {
  if (parsedStatus.kind === "timeout") {
    return {
      kind: "timeout",
      timeoutSeconds: parsedStatus.timeoutSeconds,
      ...(parsedStatus.shellExitCode !== undefined
        ? { shellExitCode: parsedStatus.shellExitCode }
        : {}),
    };
  }
  if (parsedStatus.kind === "exit" && parsedStatus.exitCode !== 0) {
    return { kind: "exit", exitCode: parsedStatus.exitCode };
  }
  return undefined;
}

/** Completes bash result analysis when `structuredContent` lacks exit_code. */
function _analyzeUnstructuredBashResult(
  options: Readonly<AnalyzeUnstructuredOptions>,
): AnalyzedBashResult {
  const { parsedStatus } = options;
  return {
    textBlock: options.textBlock,
    body: parsedStatus.body,
    trailingStatus: parsedStatus.trailingStatus,
    isThrownTimeoutOrAbort:
      parsedStatus.kind === "timeout" || parsedStatus.kind === "abort",
    failureCandidate: _buildUnstructuredFailureCandidate(parsedStatus),
    detailsSpill: options.detailsSpill,
    structuredSpillPath: options.structuredSpillPath,
    hasStructuredSpillKey: options.hasStructuredSpillKey,
  };
}

/**
 * Analyzes bash result status, failure kind, details, and structured spill.
 *
 * Called by `createShell` before deciding whether to retain or sanitize spills.
 */
export function analyzeBashResult(
  event: Readonly<BashResultEvent>,
): AnalyzedBashResult {
  const textBlock = findLastTextBlock(event.content);
  const rawText = textBlock?.text ?? "";
  const structuredSpill = _extractStructuredSpill(event.structuredContent);
  const parsedStatus = parseTerminalStatus({ rawText, isError: event.isError });
  const detailsSpill = extractDetailsSpill(event.details);
  if (structuredSpill.exitCode !== undefined) {
    const matchesExitStatus =
      parsedStatus.kind === "exit" &&
      parsedStatus.exitCode === structuredSpill.exitCode;
    return {
      textBlock,
      body: matchesExitStatus ? parsedStatus.body : rawText,
      trailingStatus: matchesExitStatus ? parsedStatus.trailingStatus : "",
      isThrownTimeoutOrAbort: false,
      failureCandidate:
        event.isError && structuredSpill.exitCode !== 0
          ? { kind: "exit", exitCode: structuredSpill.exitCode }
          : undefined,
      detailsSpill,
      structuredSpillPath: structuredSpill.spillPath,
      hasStructuredSpillKey: structuredSpill.hasSpillKey,
    };
  }
  return _analyzeUnstructuredBashResult({
    textBlock,
    parsedStatus,
    detailsSpill,
    structuredSpillPath: structuredSpill.spillPath,
    hasStructuredSpillKey: structuredSpill.hasSpillKey,
  });
}

/**
 * Builds a modified tool result preserving error, usage, and schema fields.
 *
 * Called by `createShell` and `makeSanitizedLossOutcome` when rewriting results.
 */
export function makeModifiedToolResult(
  options: Readonly<BuildModifiedResultOptions>,
): ToolResultEventResult {
  return {
    content: options.content,
    details: options.details,
    ...(options.structuredContent !== undefined
      ? { structuredContent: options.structuredContent }
      : {}),
    isError: options.event.isError,
    ...(options.event.usage !== undefined
      ? { usage: options.event.usage }
      : {}),
  };
}

/**
 * Rewrites the matched terminal footer in `content`, or keeps it unchanged.
 *
 * Called by `createShell` and `makeSanitizedLossOutcome`.
 */
export function rewriteFooterInContent(
  options: Readonly<RewriteFooterOptions>,
): BashResultEvent["content"] {
  if (
    options.analysis.textBlock === undefined ||
    options.prefixBeforeMessage === undefined
  ) {
    return options.event.content;
  }
  const updatedText = `${options.prefixBeforeMessage}${options.footerMessage}]${options.analysis.trailingStatus}`;
  return replaceContentTextAt({
    content: options.event.content,
    targetIndex: options.analysis.textBlock.index,
    updatedText,
  });
}

/**
 * Builds a sanitized loss result omitting invalid paths and raw errors.
 *
 * Called by `createShell` whenever spill retention fails or conflicts.
 */
export function makeSanitizedLossOutcome(
  options: Readonly<{
    event: BashResultEvent;
    analysis: AnalyzedBashResult;
    prefixBeforeMessage: string | undefined;
  }>,
): ShellFinishOutcome {
  const updatedContent = rewriteFooterInContent({
    event: options.event,
    analysis: options.analysis,
    prefixBeforeMessage: options.prefixBeforeMessage,
    footerMessage: SPILL_LOSS_MESSAGE,
  });
  return {
    retainedSpill: undefined,
    result: makeModifiedToolResult({
      event: options.event,
      content: updatedContent,
      details: makeLossDetailsFromDetails(options.event.details),
      structuredContent: makeLossStructuredContentFromContent(
        options.event.structuredContent,
      ),
    }),
  };
}

/**
 * Finds any terminal footer matching invalid or failed details metadata.
 *
 * Called by `createShell` to replace leaked temp paths or raw errors.
 */
export function findInvalidDetailsFooterPrefix(
  analysis: Readonly<AnalyzedBashResult>,
): string | undefined {
  const { detailsSpill, structuredSpillPath, body } = analysis;
  if (detailsSpill.errorValue !== undefined) {
    return matchFailedTerminalFooter({
      body,
      expectedError: detailsSpill.errorValue,
    })?.prefixBeforeMessage;
  }
  const detailsPrefix =
    detailsSpill.pathValue !== undefined
      ? matchSavedTerminalFooter({
          body,
          expectedPath: detailsSpill.pathValue,
        })?.prefixBeforeMessage
      : undefined;
  return (
    detailsPrefix ??
    (structuredSpillPath !== undefined
      ? matchSavedTerminalFooter({
          body,
          expectedPath: structuredSpillPath,
        })?.prefixBeforeMessage
      : undefined)
  );
}
