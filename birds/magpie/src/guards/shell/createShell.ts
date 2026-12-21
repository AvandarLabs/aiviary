import { isBashToolResult } from "@earendil-works/pi-coding-agent";
import type {
  ToolExecutionUpdateEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import {
  analyzeBashResult,
  extractDetailsSpill,
  findInvalidDetailsFooterPrefix,
  makeFailureFromCandidate,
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
  isPlainRecord,
  makeLossDetailsFromDetails,
  makeLossStructuredContentFromContent,
  makeRetainedDetailsFromDetails,
  makeRetainedStructuredContentFromContent,
  matchFailedTerminalFooter,
  matchSavedTerminalFooter,
} from "./footerHelpers.ts";
import { retainSpill } from "./retainSpill/retainSpill.ts";
import type {
  FinishShellOptions,
  RetainSpillFunction,
  ShellFailure,
  ShellGuard,
} from "./shell.types.ts";

export { SPILL_LOSS_MESSAGE } from "./footerHelpers.ts";
export type {
  FinishShellOptions,
  RetainSpillFunction,
  ShellFailure,
  ShellGuard,
  TimeoutBudgetOptions,
} from "./shell.types.ts";

const _UPDATE_EVENT_SCHEMA = z.looseObject({
  toolName: z.string(),
  toolCallId: z.string().min(1),
  partialResult: z.unknown(),
});

type PendingCallSpill =
  | { status: "saved"; fullOutputPath: string }
  | { status: "failed" }
  | { status: "conflicted" };

type OutcomeBuildOptions = {
  event: BashResultEvent;
  analysis: AnalyzedBashResult;
  pendingCall: PendingCallSpill | undefined;
  workspace: FinishShellOptions["workspace"];
  directory: string;
  retainSpillFunction: RetainSpillFunction;
};

/** Retains a validated `details.fullOutputPath` and updates all references. */
async function _retainDetailsSpill(
  options: Readonly<{
    outcomeOptions: OutcomeBuildOptions;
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
    const retainedPath = await outcomeOptions.retainSpillFunction({
      source: sourcePath,
      workspace: outcomeOptions.workspace,
      directory: outcomeOptions.directory,
    });
    return {
      retainedPath,
      result: makeModifiedToolResult({
        event,
        content: rewriteFooterInContent({
          event,
          analysis,
          prefixBeforeMessage: matchedSaved?.prefixBeforeMessage,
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

/** Handles normal or nonzero bash results carrying `details` spill metadata. */
async function _buildDetailsSpillOutcome(
  options: Readonly<OutcomeBuildOptions>,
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
    outcomeOptions: OutcomeBuildOptions;
    sourcePath: string;
    prefixBeforeMessage: string;
  }>,
): Promise<ShellFinishOutcome> {
  const { outcomeOptions, sourcePath, prefixBeforeMessage } = options;
  const { event, analysis } = outcomeOptions;
  try {
    const retainedPath = await outcomeOptions.retainSpillFunction({
      source: sourcePath,
      workspace: outcomeOptions.workspace,
      directory: outcomeOptions.directory,
    });
    return {
      retainedPath,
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

/** Handles thrown timeout/abort results using verified same-call metadata. */
async function _buildThrownSpillOutcome(
  options: Readonly<OutcomeBuildOptions>,
): Promise<ShellFinishOutcome> {
  const { event, analysis, pendingCall } = options;
  if (pendingCall === undefined || pendingCall.status === "conflicted") {
    return { result: undefined, retainedPath: undefined };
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
    ? { result: undefined, retainedPath: undefined }
    : makeSanitizedLossOutcome({
        event,
        analysis,
        prefixBeforeMessage: matchedFailed.prefixBeforeMessage,
      });
}

/** Routes one bash `tool_result` through validated spill retention rules. */
async function _buildBashFinishOutcome(
  options: Readonly<OutcomeBuildOptions>,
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
      retainedPath: undefined,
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
  return { result: undefined, retainedPath: undefined };
}

/** Merges one extracted bash update into per-call pending spill state. */
function _mergePendingCallState(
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

/** Updates per-call pending spill metadata from a bash execution update. */
function _recordPendingUpdate(
  options: Readonly<{
    pendingSpillsByCallId: Map<string, PendingCallSpill>;
    event: ToolExecutionUpdateEvent;
  }>,
): void {
  const parsedEvent = _UPDATE_EVENT_SCHEMA.safeParse(options.event);
  if (
    !parsedEvent.success ||
    parsedEvent.data.toolName !== "bash" ||
    !isPlainRecord(parsedEvent.data.partialResult)
  ) {
    return;
  }
  const detailsSpill = extractDetailsSpill(
    parsedEvent.data.partialResult["details"],
  );
  const callId = parsedEvent.data.toolCallId;
  const updatedState = _mergePendingCallState({
    previousSpill: options.pendingSpillsByCallId.get(callId),
    detailsSpill,
  });
  if (updatedState !== undefined) {
    options.pendingSpillsByCallId.set(callId, updatedState);
  }
}

/** Finalizes one bash `tool_result` and computes any updated failure state. */
async function _finalizeBashResult(
  options: Readonly<{
    finishOptions: FinishShellOptions;
    pendingSpillsByCallId: Map<string, PendingCallSpill>;
    retainSpillFunction: RetainSpillFunction;
  }>,
): Promise<{
  result: ToolResultEventResult | undefined;
  failure: ShellFailure | undefined;
}> {
  const { finishOptions, pendingSpillsByCallId, retainSpillFunction } = options;
  if (!isBashToolResult(finishOptions.event)) {
    return { result: undefined, failure: undefined };
  }
  const bashEvent = finishOptions.event;
  const pendingCall = pendingSpillsByCallId.get(bashEvent.toolCallId);
  pendingSpillsByCallId.delete(bashEvent.toolCallId);
  const analysis = analyzeBashResult(bashEvent);
  const outcome = await _buildBashFinishOutcome({
    event: bashEvent,
    analysis,
    pendingCall,
    workspace: finishOptions.workspace,
    directory: finishOptions.directory,
    retainSpillFunction,
  });
  return {
    result: outcome.result,
    failure: makeFailureFromCandidate({
      candidate: analysis.failureCandidate,
      retainedPath: outcome.retainedPath,
    }),
  };
}

/**
 * Creates a per-run shell guard tracking same-call bash spill updates,
 * retaining validated output spills into private run storage, and remembering
 * the last actual non-zero exit or timeout failure across later successes.
 *
 * Called by `createRun` so `bindGuards` can retain spills and report failures.
 */
export function createShell(
  retainSpillFunction: RetainSpillFunction = retainSpill,
): ShellGuard {
  const pendingSpillsByCallId = new Map<string, PendingCallSpill>();
  let recordedFailure: ShellFailure | undefined;

  return {
    update: (event: Readonly<ToolExecutionUpdateEvent>): void => {
      _recordPendingUpdate({ pendingSpillsByCallId, event });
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
      return recordedFailure === undefined ? undefined : { ...recordedFailure };
    },
  };
}
