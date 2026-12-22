import {
  findInvalidDetailsFooterPrefix,
  makeModifiedToolResult,
  makeSanitizedLossOutcome,
  rewriteFooterInContent,
} from "./bashAnalysisHelpers.ts";
import type {
  AnalyzedBashResult,
  BashResultEvent,
  ExtractedDetailsSpill,
  ShellFinishOutcome,
} from "./bashAnalysisHelpers.ts";
import {
  makeLossDetailsFromDetails,
  makeLossStructuredContentFromContent,
  makeRetainedDetailsFromDetails,
  makeRetainedStructuredContentFromContent,
  matchFailedTerminalFooter,
  matchSavedTerminalFooter,
} from "./footerHelpers.ts";
import type { FinishShellOptions, RetainSpillFunction } from "./shell.types.ts";

/** Per-call pending spill metadata accumulated from streaming updates. */
export type PendingCallSpill =
  | { status: "saved"; fullOutputPath: string }
  | { status: "failed" }
  | { status: "conflicted" };

/** Inputs required to build one bash finish spill retention outcome. */
export type ShellOutcomeBuildOptions = {
  event: BashResultEvent;
  analysis: AnalyzedBashResult;
  pendingCall: PendingCallSpill | undefined;
  workspace: FinishShellOptions["workspace"];
  directory: string;
  retainSpillFunction: RetainSpillFunction;
};

/** Builds a modified tool result after retaining a details spill file. */
function _buildRetainedDetailsResult(
  options: Readonly<{
    event: BashResultEvent;
    analysis: AnalyzedBashResult;
    prefixBeforeMessage: string | undefined;
    sourcePath: string;
    retainedPath: string;
  }>,
): ShellFinishOutcome["result"] {
  const { event, analysis, prefixBeforeMessage, sourcePath, retainedPath } =
    options;
  return makeModifiedToolResult({
    event,
    content: rewriteFooterInContent({
      event,
      analysis,
      prefixBeforeMessage,
      footerMessage: `Full output: ${retainedPath}`,
    }),
    details: makeRetainedDetailsFromDetails({
      details: event.details,
      retainedPath,
    }),
    structuredContent: makeRetainedStructuredContentFromContent({
      structuredContent: event.structuredContent,
      expectedPath: sourcePath,
      retainedPath,
    }),
  });
}

/** Retains a validated `details.fullOutputPath` and updates all references. */
async function _retainDetailsSpill(
  options: Readonly<{
    outcomeOptions: ShellOutcomeBuildOptions;
    sourcePath: string;
  }>,
): Promise<ShellFinishOutcome> {
  const { outcomeOptions, sourcePath } = options;
  const { event, analysis } = outcomeOptions;
  const matchedSaved = matchSavedTerminalFooter({
    body: analysis.body,
    expectedPath: sourcePath,
  });
  try {
    const retainedSpill = await outcomeOptions.retainSpillFunction({
      source: sourcePath,
      workspace: outcomeOptions.workspace,
      directory: outcomeOptions.directory,
    });
    return {
      retainedSpill,
      result: _buildRetainedDetailsResult({
        event,
        analysis,
        prefixBeforeMessage: matchedSaved?.prefixBeforeMessage,
        sourcePath,
        retainedPath: retainedSpill.path,
      }),
    };
  } catch {
    return makeSanitizedLossOutcome({
      event,
      analysis,
      prefixBeforeMessage: matchedSaved?.prefixBeforeMessage,
    });
  }
}

/** Processes normal or nonzero bash results carrying `details` spill keys. */
async function _buildDetailsSpillOutcome(
  options: Readonly<ShellOutcomeBuildOptions>,
): Promise<ShellFinishOutcome> {
  const { event, analysis } = options;
  const { detailsSpill, structuredSpillPath } = analysis;
  const hasStructuredConflict =
    analysis.hasStructuredSpillKey &&
    structuredSpillPath !== detailsSpill.pathValue;
  if (
    detailsSpill.hasErrorKey ||
    detailsSpill.hasInvalidPath ||
    detailsSpill.pathValue === undefined ||
    hasStructuredConflict
  ) {
    return makeSanitizedLossOutcome({
      event,
      analysis,
      prefixBeforeMessage: findInvalidDetailsFooterPrefix(analysis),
    });
  }
  return _retainDetailsSpill({
    outcomeOptions: options,
    sourcePath: detailsSpill.pathValue,
  });
}

/** Retains a same-call spill matched on a thrown timeout or abort footer. */
async function _retainThrownSavedSpill(
  options: Readonly<{
    outcomeOptions: ShellOutcomeBuildOptions;
    sourcePath: string;
    prefixBeforeMessage: string;
  }>,
): Promise<ShellFinishOutcome> {
  const { outcomeOptions, sourcePath, prefixBeforeMessage } = options;
  const { event, analysis } = outcomeOptions;
  try {
    const retainedSpill = await outcomeOptions.retainSpillFunction({
      source: sourcePath,
      workspace: outcomeOptions.workspace,
      directory: outcomeOptions.directory,
    });
    const retainedPath = retainedSpill.path;
    return {
      retainedSpill,
      result: makeModifiedToolResult({
        event,
        content: rewriteFooterInContent({
          event,
          analysis,
          prefixBeforeMessage,
          footerMessage: `Full output: ${retainedPath}`,
        }),
        details: makeRetainedDetailsFromDetails({
          details: event.details,
          retainedPath,
        }),
        structuredContent: event.structuredContent,
      }),
    };
  } catch {
    return makeSanitizedLossOutcome({
      event,
      analysis,
      prefixBeforeMessage,
    });
  }
}

/** Evaluates thrown timeout/abort results using verified same-call metadata. */
async function _buildThrownSpillOutcome(
  options: Readonly<ShellOutcomeBuildOptions>,
): Promise<ShellFinishOutcome> {
  const { event, analysis, pendingCall } = options;
  if (pendingCall === undefined || pendingCall.status === "conflicted") {
    return { result: undefined, retainedSpill: undefined };
  }
  if (pendingCall.status === "saved") {
    const matchedSaved = matchSavedTerminalFooter({
      body: analysis.body,
      expectedPath: pendingCall.fullOutputPath,
    });
    if (matchedSaved !== undefined) {
      return _retainThrownSavedSpill({
        outcomeOptions: options,
        sourcePath: pendingCall.fullOutputPath,
        prefixBeforeMessage: matchedSaved.prefixBeforeMessage,
      });
    }
  }
  const matchedFailed = matchFailedTerminalFooter({ body: analysis.body });
  return matchedFailed === undefined
    ? { result: undefined, retainedSpill: undefined }
    : makeSanitizedLossOutcome({
        event,
        analysis,
        prefixBeforeMessage: matchedFailed.prefixBeforeMessage,
      });
}

/**
 * Routes one bash `tool_result` through validated spill retention rules.
 *
 * Called by `createShell` when finalizing a bash tool execution.
 */
export async function makeFinishOutcomeFromBashAnalysis(
  options: Readonly<ShellOutcomeBuildOptions>,
): Promise<ShellFinishOutcome> {
  const { analysis, event } = options;
  if (analysis.detailsSpill.hasPathKey || analysis.detailsSpill.hasErrorKey) {
    return _buildDetailsSpillOutcome(options);
  }
  if (analysis.isThrownTimeoutOrAbort) {
    return _buildThrownSpillOutcome(options);
  }
  if (analysis.hasStructuredSpillKey) {
    return {
      retainedSpill: undefined,
      result: makeModifiedToolResult({
        event,
        content: event.content,
        details: makeLossDetailsFromDetails(event.details),
        structuredContent: makeLossStructuredContentFromContent(
          event.structuredContent,
        ),
      }),
    };
  }
  return { result: undefined, retainedSpill: undefined };
}

/**
 * Merges one extracted bash update into per-call pending spill state.
 *
 * Called by `createShell` on each `tool_execution_update` for a bash call.
 */
export function mergePendingCallState(
  options: Readonly<{
    previousSpill: PendingCallSpill | undefined;
    detailsSpill: ExtractedDetailsSpill;
  }>,
): PendingCallSpill | undefined {
  const { previousSpill, detailsSpill } = options;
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
