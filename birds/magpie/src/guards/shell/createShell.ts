import { isBashToolResult } from "@earendil-works/pi-coding-agent";
import type {
  ToolExecutionUpdateEvent,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import { z } from "zod";
import {
  analyzeBashResult,
  extractDetailsSpill,
  makeFailureFromCandidate,
} from "./bashAnalysisHelpers.ts";
import { isPlainRecord } from "./footerHelpers.ts";
import { retainSpill } from "./retainSpill/retainSpill.ts";
import type {
  FinishShellOptions,
  RetainedSpill,
  RetainSpillFunction,
  ShellFailure,
  ShellGuard,
} from "./shell.types.ts";
import {
  makeFinishOutcomeFromBashAnalysis,
  mergePendingCallState,
  type PendingCallSpill,
} from "./shellSpillHelpers.ts";

export { SPILL_LOSS_MESSAGE } from "./footerHelpers.ts";
export type {
  FinishShellOptions,
  RetainedSpill,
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
  const updatedState = mergePendingCallState({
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
  retainedSpill: RetainedSpill | undefined;
}> {
  const { finishOptions, pendingSpillsByCallId, retainSpillFunction } = options;
  if (!isBashToolResult(finishOptions.event)) {
    return { result: undefined, failure: undefined, retainedSpill: undefined };
  }
  const bashEvent = finishOptions.event;
  const pendingCall = pendingSpillsByCallId.get(bashEvent.toolCallId);
  pendingSpillsByCallId.delete(bashEvent.toolCallId);
  const analysis = analyzeBashResult(bashEvent);
  const outcome = await makeFinishOutcomeFromBashAnalysis({
    event: bashEvent,
    analysis,
    pendingCall,
    workspace: finishOptions.workspace,
    directory: finishOptions.directory,
    retainSpillFunction,
  });
  return {
    result: outcome.result,
    retainedSpill: outcome.retainedSpill,
    failure: makeFailureFromCandidate({
      candidate: analysis.failureCandidate,
      retainedPath: outcome.retainedSpill?.path,
    }),
  };
}

/** Stores or clears one call's retained spill metadata after finish. */
function _storeRetainedSpillForCall(
  options: Readonly<{
    retainedSpillsByCallId: Map<string, RetainedSpill>;
    event: FinishShellOptions["event"];
    retainedSpill: RetainedSpill | undefined;
  }>,
): void {
  if (!isBashToolResult(options.event)) {
    return;
  }
  if (options.retainedSpill !== undefined) {
    options.retainedSpillsByCallId.set(
      options.event.toolCallId,
      options.retainedSpill,
    );
  } else {
    options.retainedSpillsByCallId.delete(options.event.toolCallId);
  }
}

/** Removes and clones one call's retained spill metadata if present. */
function _takeRetainedSpillForCall(
  options: Readonly<{
    retainedSpillsByCallId: Map<string, RetainedSpill>;
    toolCallId: string;
  }>,
): RetainedSpill | undefined {
  const retained = options.retainedSpillsByCallId.get(options.toolCallId);
  if (retained === undefined) {
    return undefined;
  }
  options.retainedSpillsByCallId.delete(options.toolCallId);
  return {
    path: retained.path,
    identity: { dev: retained.identity.dev, ino: retained.identity.ino },
    byteLength: retained.byteLength,
    sha256: retained.sha256,
  };
}

/**
 * Creates a per-run shell guard tracking same-call bash spill updates,
 * retaining validated output spills into private run storage, and remembering
 * the last actual non-zero exit or timeout failure across later successes.
 *
 * Pass `{ trackRetainedSpills: true }` only when the caller consumes per-call
 * retained spill metadata via `takeRetainedSpill()` (such as `runChecks`).
 *
 * Called by `createRun` so `bindGuards` can retain spills and report failures.
 */
export function createShell(
  retainSpillFunction: RetainSpillFunction = retainSpill,
  options: Readonly<{ trackRetainedSpills?: boolean }> = {},
): ShellGuard {
  const pendingSpillsByCallId = new Map<string, PendingCallSpill>();
  const retainedSpillsByCallId = options.trackRetainedSpills
    ? new Map<string, RetainedSpill>()
    : undefined;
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
      if (retainedSpillsByCallId !== undefined) {
        _storeRetainedSpillForCall({
          retainedSpillsByCallId,
          event: finishOptions.event,
          retainedSpill: finalized.retainedSpill,
        });
      }
      if (finalized.failure !== undefined) {
        recordedFailure = finalized.failure;
      }
      return finalized.result;
    },
    takeRetainedSpill: (toolCallId: string): RetainedSpill | undefined => {
      return retainedSpillsByCallId === undefined
        ? undefined
        : _takeRetainedSpillForCall({ retainedSpillsByCallId, toolCallId });
    },
    lastFailure: (): ShellFailure | undefined => {
      return recordedFailure === undefined ? undefined : { ...recordedFailure };
    },
  };
}
