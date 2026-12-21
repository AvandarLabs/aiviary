import type {
  ToolExecutionUpdateEvent,
  ToolResultEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import {
  buildLossDetails,
  buildLossStructuredContent,
  buildRetainedDetails,
  buildRetainedStructuredContent,
  findLastTextBlock,
  isPlainRecord,
  matchFailedTerminalFooter,
  matchSavedTerminalFooter,
  parseTerminalStatus,
  replaceContentTextAt,
  SPILL_LOSS_MESSAGE,
} from "./footerHelpers.ts";
import type {
  BuildTimeoutOptions,
  CreateShellOptions,
  FinishShellOptions,
  RetainSpillOptions,
  ShellFailure,
  ShellGuard,
} from "./shell.types.ts";
import { retainSpill } from "./spill.ts";

export { SPILL_LOSS_MESSAGE } from "./footerHelpers.ts";
export type {
  BuildTimeoutOptions,
  CreateShellOptions,
  FinishShellOptions,
  ShellFailure,
  ShellGuard,
} from "./shell.types.ts";

/** Default bash execution timeout in seconds when the caller omits one. */
export const DEFAULT_SHELL_TIMEOUT_SECONDS = 120;

/** Maximum bash execution timeout in seconds allowed for a single command. */
export const MAX_SHELL_TIMEOUT_SECONDS = 600;

const _BUILD_TIMEOUT_OPTIONS_SCHEMA = z.object({
  requested: z.number().finite().positive().optional(),
  remainingMs: z.number().finite().positive(),
});

const _UPDATE_EVENT_SCHEMA = z.looseObject({
  toolName: z.string(),
  toolCallId: z.string().min(1),
  partialResult: z.unknown(),
});

type BashResultEvent = Extract<ToolResultEvent, { toolName: "bash" }>;

type PendingCallSpill =
  | { status: "saved"; fullOutputPath: string }
  | { status: "failed" }
  | { status: "conflicted" };

type FailureCandidate =
  | { kind: "exit"; exitCode: number }
  | { kind: "timeout"; timeoutSeconds: number; shellExitCode?: number };

type ExtractedDetailsSpill = {
  hasPathKey: boolean;
  pathValue: string | undefined;
  hasInvalidPath: boolean;
  hasErrorKey: boolean;
  errorValue: string | undefined;
};

type ExtractedStructuredSpill = {
  exitCode: number | undefined;
  spillPath: string | undefined;
  hasSpillKey: boolean;
};

type AnalyzeUnstructuredOptions = {
  textBlock: { index: number; text: string } | undefined;
  parsedStatus: ReturnType<typeof parseTerminalStatus>;
  detailsSpill: ExtractedDetailsSpill;
  structuredSpillPath: string | undefined;
  hasStructuredSpillKey: boolean;
};

type AnalyzedBashResult = {
  textBlock: { index: number; text: string } | undefined;
  body: string;
  trailingStatus: string;
  isThrownTimeoutOrAbort: boolean;
  failureCandidate: FailureCandidate | undefined;
  detailsSpill: ExtractedDetailsSpill;
  structuredSpillPath: string | undefined;
  hasStructuredSpillKey: boolean;
};

type BuildModifiedResultOptions = {
  event: Readonly<BashResultEvent>;
  content: BashResultEvent["content"];
  details: Record<string, unknown>;
  structuredContent: ToolResultEventResult["structuredContent"];
};

type RewriteFooterOptions = {
  event: Readonly<BashResultEvent>;
  analysis: Readonly<AnalyzedBashResult>;
  prefixBeforeMessage: string | undefined;
  footerMessage: string;
};

type ResolveOutcomeOptions = {
  event: Readonly<BashResultEvent>;
  analysis: Readonly<AnalyzedBashResult>;
  pendingCall: PendingCallSpill | undefined;
  workspace: FinishShellOptions["workspace"];
  directory: string;
  retainSpillFunction: (
    options: Readonly<RetainSpillOptions>,
  ) => Promise<string>;
};

type ShellFinishOutcome = {
  result: ToolResultEventResult | undefined;
  retainedPath: string | undefined;
};

/**
 * Computes the effective bash timeout in seconds bounded by the default (120),
 * hard cap (600), and remaining wall time, or returns `undefined` when inputs
 * are invalid or wall time is exhausted.
 */
export function buildTimeout(
  options: Readonly<BuildTimeoutOptions>,
): number | undefined {
  const parsedOptions = _BUILD_TIMEOUT_OPTIONS_SCHEMA.safeParse(options);
  if (!parsedOptions.success) {
    return undefined;
  }
  const requestedSeconds =
    parsedOptions.data.requested ?? DEFAULT_SHELL_TIMEOUT_SECONDS;
  const remainingSeconds = parsedOptions.data.remainingMs / 1_000;
  const effectiveSeconds = Math.min(
    requestedSeconds,
    MAX_SHELL_TIMEOUT_SECONDS,
    remainingSeconds,
  );
  if (!Number.isFinite(effectiveSeconds) || effectiveSeconds <= 0) {
    return undefined;
  }
  return effectiveSeconds;
}

/** Clones a `ShellFailure` so callers cannot mutate internal guard state. */
function _cloneShellFailure(
  failure: Readonly<ShellFailure> | undefined,
): ShellFailure | undefined {
  if (failure === undefined) {
    return undefined;
  }
  return { ...failure };
}

/** Builds a concrete `ShellFailure` from a candidate and optional path. */
function _buildFailureRecord(
  candidate: Readonly<FailureCandidate> | undefined,
  retainedPath: string | undefined,
): ShellFailure | undefined {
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

/** Extracts spill metadata fields from an untrusted `details` object. */
function _extractDetailsSpill(details: unknown): ExtractedDetailsSpill {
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
function _extractStructuredSpill(
  structuredContent: unknown,
): ExtractedStructuredSpill {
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

/** Analyzes bash result status, failure kind, details, and structured spill. */
function _analyzeBashResult(
  event: Readonly<BashResultEvent>,
): AnalyzedBashResult {
  const textBlock = findLastTextBlock(event.content);
  const rawText = textBlock?.text ?? "";
  const structuredSpill = _extractStructuredSpill(event.structuredContent);
  const parsedStatus = parseTerminalStatus(rawText, event.isError);
  const detailsSpill = _extractDetailsSpill(event.details);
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

/** Builds a modified tool result preserving error, usage, and schema. */
function _buildModifiedToolResult(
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

/** Rewrites the matched terminal footer in `content`, or keeps it unchanged. */
function _rewriteFooterInContent(
  options: Readonly<RewriteFooterOptions>,
): BashResultEvent["content"] {
  if (
    options.analysis.textBlock === undefined ||
    options.prefixBeforeMessage === undefined
  ) {
    return options.event.content;
  }
  const updatedText = `${options.prefixBeforeMessage}${options.footerMessage}]${options.analysis.trailingStatus}`;
  return replaceContentTextAt(
    options.event.content,
    options.analysis.textBlock.index,
    updatedText,
  );
}

/** Builds a sanitized loss result omitting invalid paths and raw errors. */
function _buildSanitizedLossOutcome(
  options: Readonly<{
    event: Readonly<BashResultEvent>;
    analysis: Readonly<AnalyzedBashResult>;
    prefixBeforeMessage: string | undefined;
  }>,
): ShellFinishOutcome {
  const updatedContent = _rewriteFooterInContent({
    event: options.event,
    analysis: options.analysis,
    prefixBeforeMessage: options.prefixBeforeMessage,
    footerMessage: SPILL_LOSS_MESSAGE,
  });
  return {
    retainedPath: undefined,
    result: _buildModifiedToolResult({
      event: options.event,
      content: updatedContent,
      details: buildLossDetails(options.event.details),
      structuredContent: buildLossStructuredContent(
        options.event.structuredContent,
      ),
    }),
  };
}

/** Finds any terminal footer matching invalid or failed details metadata. */
function _findInvalidDetailsFooterPrefix(
  analysis: Readonly<AnalyzedBashResult>,
): string | undefined {
  const { detailsSpill, structuredSpillPath, body } = analysis;
  if (detailsSpill.errorValue !== undefined) {
    return matchFailedTerminalFooter(body, detailsSpill.errorValue)
      ?.prefixBeforeMessage;
  }
  if (detailsSpill.pathValue !== undefined) {
    const matchedDetails = matchSavedTerminalFooter(
      body,
      detailsSpill.pathValue,
    );
    if (matchedDetails !== undefined) {
      return matchedDetails.prefixBeforeMessage;
    }
  }
  if (structuredSpillPath !== undefined) {
    return matchSavedTerminalFooter(body, structuredSpillPath)
      ?.prefixBeforeMessage;
  }
  return undefined;
}

/** Retains a validated `details.fullOutputPath` and updates all references. */
async function _retainDetailsSpill(
  options: Readonly<ResolveOutcomeOptions>,
  sourcePath: string,
): Promise<ShellFinishOutcome> {
  const { event, analysis } = options;
  const matchedSaved = matchSavedTerminalFooter(analysis.body, sourcePath);
  try {
    const retainedPath = await options.retainSpillFunction({
      source: sourcePath,
      workspace: options.workspace,
      directory: options.directory,
    });
    return {
      retainedPath,
      result: _buildModifiedToolResult({
        event,
        content: _rewriteFooterInContent({
          event,
          analysis,
          prefixBeforeMessage: matchedSaved?.prefixBeforeMessage,
          footerMessage: `Full output: ${retainedPath}`,
        }),
        details: buildRetainedDetails(event.details, retainedPath),
        structuredContent: buildRetainedStructuredContent(
          event.structuredContent,
          sourcePath,
          retainedPath,
        ),
      }),
    };
  } catch {
    return _buildSanitizedLossOutcome({
      event,
      analysis,
      prefixBeforeMessage: matchedSaved?.prefixBeforeMessage,
    });
  }
}

/** Handles normal or nonzero bash results carrying `details` spill metadata. */
async function _resolveDetailsSpillOutcome(
  options: Readonly<ResolveOutcomeOptions>,
): Promise<ShellFinishOutcome> {
  const { event, analysis } = options;
  const { detailsSpill, structuredSpillPath } = analysis;
  const hasStructuredConflict =
    structuredSpillPath !== undefined &&
    structuredSpillPath !== detailsSpill.pathValue;
  if (
    detailsSpill.hasErrorKey ||
    detailsSpill.hasInvalidPath ||
    detailsSpill.pathValue === undefined ||
    hasStructuredConflict
  ) {
    return _buildSanitizedLossOutcome({
      event,
      analysis,
      prefixBeforeMessage: _findInvalidDetailsFooterPrefix(analysis),
    });
  }
  return _retainDetailsSpill(options, detailsSpill.pathValue);
}

/** Retains a same-call spill matched on a thrown timeout or abort footer. */
async function _retainThrownSavedSpill(
  options: Readonly<ResolveOutcomeOptions>,
  sourcePath: string,
  prefixBeforeMessage: string,
): Promise<ShellFinishOutcome> {
  const { event, analysis } = options;
  try {
    const retainedPath = await options.retainSpillFunction({
      source: sourcePath,
      workspace: options.workspace,
      directory: options.directory,
    });
    return {
      retainedPath,
      result: _buildModifiedToolResult({
        event,
        content: _rewriteFooterInContent({
          event,
          analysis,
          prefixBeforeMessage,
          footerMessage: `Full output: ${retainedPath}`,
        }),
        details: buildRetainedDetails(event.details, retainedPath),
        structuredContent: event.structuredContent,
      }),
    };
  } catch {
    return _buildSanitizedLossOutcome({
      event,
      analysis,
      prefixBeforeMessage,
    });
  }
}

/** Handles thrown timeout/abort results using verified same-call metadata. */
async function _resolveThrownSpillOutcome(
  options: Readonly<ResolveOutcomeOptions>,
): Promise<ShellFinishOutcome> {
  const { event, analysis, pendingCall } = options;
  if (pendingCall === undefined || pendingCall.status === "conflicted") {
    return { result: undefined, retainedPath: undefined };
  }
  if (pendingCall.status === "saved") {
    const matchedSaved = matchSavedTerminalFooter(
      analysis.body,
      pendingCall.fullOutputPath,
    );
    if (matchedSaved !== undefined) {
      return _retainThrownSavedSpill(
        options,
        pendingCall.fullOutputPath,
        matchedSaved.prefixBeforeMessage,
      );
    }
  }
  const matchedFailed = matchFailedTerminalFooter(analysis.body);
  if (matchedFailed === undefined) {
    return { result: undefined, retainedPath: undefined };
  }
  return _buildSanitizedLossOutcome({
    event,
    analysis,
    prefixBeforeMessage: matchedFailed.prefixBeforeMessage,
  });
}

/** Routes one bash `tool_result` through validated spill retention rules. */
async function _resolveBashFinishOutcome(
  options: Readonly<ResolveOutcomeOptions>,
): Promise<ShellFinishOutcome> {
  const { analysis, event } = options;
  if (analysis.detailsSpill.hasPathKey || analysis.detailsSpill.hasErrorKey) {
    return _resolveDetailsSpillOutcome(options);
  }
  if (analysis.isThrownTimeoutOrAbort) {
    return _resolveThrownSpillOutcome(options);
  }
  if (analysis.hasStructuredSpillKey) {
    return {
      retainedPath: undefined,
      result: _buildModifiedToolResult({
        event,
        content: event.content,
        details: buildLossDetails(event.details),
        structuredContent: buildLossStructuredContent(event.structuredContent),
      }),
    };
  }
  return { result: undefined, retainedPath: undefined };
}

/** Merges one extracted bash update into per-call pending spill state. */
function _mergePendingCallState(
  previousSpill: PendingCallSpill | undefined,
  detailsSpill: Readonly<ExtractedDetailsSpill>,
): PendingCallSpill | undefined {
  if (detailsSpill.hasErrorKey || detailsSpill.hasInvalidPath) {
    return { status: "failed" };
  }
  if (detailsSpill.pathValue === undefined) {
    return previousSpill;
  }
  if (
    previousSpill?.status === "failed" ||
    previousSpill?.status === "conflicted"
  ) {
    return previousSpill;
  }
  if (
    previousSpill?.status === "saved" &&
    previousSpill.fullOutputPath !== detailsSpill.pathValue
  ) {
    return { status: "conflicted" };
  }
  return { status: "saved", fullOutputPath: detailsSpill.pathValue };
}

/** Updates per-call pending spill metadata from a bash execution update. */
function _recordPendingUpdate(
  pendingSpillsByCallId: Map<string, PendingCallSpill>,
  event: Readonly<ToolExecutionUpdateEvent>,
): void {
  const parsedEvent = _UPDATE_EVENT_SCHEMA.safeParse(event);
  if (
    !parsedEvent.success ||
    parsedEvent.data.toolName !== "bash" ||
    !isPlainRecord(parsedEvent.data.partialResult)
  ) {
    return;
  }
  const detailsSpill = _extractDetailsSpill(
    parsedEvent.data.partialResult["details"],
  );
  const callId = parsedEvent.data.toolCallId;
  const updatedState = _mergePendingCallState(
    pendingSpillsByCallId.get(callId),
    detailsSpill,
  );
  if (updatedState !== undefined) {
    pendingSpillsByCallId.set(callId, updatedState);
  }
}

/** Finalizes one bash `tool_result` and computes any updated failure state. */
async function _finalizeBashResult(
  options: Readonly<{
    finishOptions: Readonly<FinishShellOptions>;
    pendingSpillsByCallId: Map<string, PendingCallSpill>;
    retainSpillFunction: (
      retainOptions: Readonly<RetainSpillOptions>,
    ) => Promise<string>;
  }>,
): Promise<{
  result: ToolResultEventResult | undefined;
  failure: ShellFailure | undefined;
}> {
  const { finishOptions, pendingSpillsByCallId, retainSpillFunction } = options;
  if (finishOptions.event.toolName !== "bash") {
    return { result: undefined, failure: undefined };
  }
  const bashEvent = finishOptions.event as Readonly<BashResultEvent>;
  const pendingCall = pendingSpillsByCallId.get(bashEvent.toolCallId);
  pendingSpillsByCallId.delete(bashEvent.toolCallId);
  const analysis = _analyzeBashResult(bashEvent);
  const outcome = await _resolveBashFinishOutcome({
    event: bashEvent,
    analysis,
    pendingCall,
    workspace: finishOptions.workspace,
    directory: finishOptions.directory,
    retainSpillFunction,
  });
  return {
    result: outcome.result,
    failure: _buildFailureRecord(
      analysis.failureCandidate,
      outcome.retainedPath,
    ),
  };
}

/**
 * Creates a per-run shell guard tracking same-call bash spill updates,
 * retaining validated output spills into private run storage, and remembering
 * the last actual non-zero exit or timeout failure across later successes.
 */
export function createShell(
  options: Readonly<CreateShellOptions> = {},
): ShellGuard {
  const retainSpillFunction = options.retainSpill ?? retainSpill;
  const pendingSpillsByCallId = new Map<string, PendingCallSpill>();
  let recordedFailure: ShellFailure | undefined;

  return {
    update: (event: Readonly<ToolExecutionUpdateEvent>): void => {
      _recordPendingUpdate(pendingSpillsByCallId, event);
    },
    finish: async (
      finishOptions: Readonly<FinishShellOptions>,
    ): Promise<ToolResultEventResult | undefined> => {
      const finalized = await _finalizeBashResult({
        finishOptions,
        pendingSpillsByCallId,
        retainSpillFunction,
      });
      if (finalized.failure !== undefined) {
        recordedFailure = finalized.failure;
      }
      return finalized.result;
    },
    lastFailure: (): ShellFailure | undefined => {
      return _cloneShellFailure(recordedFailure);
    },
  };
}
