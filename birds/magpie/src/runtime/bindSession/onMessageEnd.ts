import type {
  ExtensionContext,
  MessageEndEvent,
  MessageEndEventResult,
} from "@earendil-works/pi-coding-agent";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import { isLockedModel } from "../../model/restoreMagpieModel/restoreMagpieModel.ts";
import type { InputIntegrityResult } from "../inputIntegrity/inputIntegrity.ts";
import type { SessionFailure } from "../session/session.ts";
import { BLOCKED_ASSISTANT_ERROR_MESSAGE } from "./bindSession.constants.ts";
import type {
  AssistantRoleMessage,
  BoundRuntime,
  BuildIntegrityFailureOptions,
  FailedIntegrityVerdict,
  FinalizeAssistantOutcomeOptions,
} from "./bindSession.types.ts";
import {
  abortContextSafely,
  clearPreparedTurnState,
  isActiveRunAborted,
  readRunSignal,
} from "./bindSessionContextHelpers.ts";
import {
  completeSessionVerification,
  hasPrescribedIdentity,
  hasValidAssistantResponseModel,
  latchModelLockFailure,
  latchWireModelMismatch,
} from "./modelLockHelpers.ts";
import { setCurrentContext } from "./sessionManagerGateHelpers.ts";

/** Formats known input integrity counts without echoing untrusted text. */
function _formatIntegrityMetrics(
  options: Readonly<BuildIntegrityFailureOptions>,
): string {
  const { verdict, activeWindow } = options;
  const entries: Array<readonly [string, number | undefined]> = [
    ["estimate", verdict.estimate],
    ["raw", verdict.raw],
    ["reconstructed", verdict.reported],
    ["active window", activeWindow],
    ["shortfall", verdict.shortfall],
    ["threshold", verdict.threshold],
  ];
  return entries
    .filter((entry): entry is readonly [string, number] => {
      return entry[1] !== undefined;
    })
    .map(([label, value]) => {
      return `${label}=${value}`;
    })
    .join(", ");
}

/** Builds a sanitized runtime failure for an unverified or suspect reply. */
function _buildIntegrityFailure(
  options: Readonly<BuildIntegrityFailureOptions>,
): SessionFailure {
  const { verdict } = options;
  const metrics = _formatIntegrityMetrics(options);
  const metricSuffix = metrics === "" ? "" : ` (${metrics})`;
  const code =
    verdict.kind === "possible input truncation"
      ? "possible-input-truncation"
      : "input-unverified";
  return {
    available: false,
    code,
    message: `Magpie blocked an unreliable response (${verdict.kind})${metricSuffix}: ${verdict.reason} Any already streamed text is unreliable.`,
    fix: `Check local Ollama usage reporting and active context with \`ollama ps\` and \`ollama show ${MAGPIE_MODEL.id}\`, discard any streamed output, and relaunch Magpie with a shorter fresh session.`,
  };
}

/** Finishes per-request accounting, failing closed on unexpected throws. */
function _finishTurnAccounting(
  options: Readonly<{
    runtime: Readonly<BoundRuntime>;
    message: Readonly<AssistantRoleMessage>;
  }>,
): InputIntegrityResult {
  try {
    return options.runtime.accounting.finish(options.message.usage);
  } catch {
    options.runtime.accounting.clear();
    return {
      kind: "input unverified",
      estimate: undefined,
      raw: undefined,
      reported: undefined,
      shortfall: undefined,
      threshold: undefined,
      reason: "Unable to read provider usage counts from assistant message.",
    };
  }
}

/** Builds the empty same-role error replacement for a blocked response. */
function _buildBlockedMessageReplacement(
  message: Readonly<AssistantRoleMessage>,
): MessageEndEventResult {
  return {
    message: {
      ...message,
      role: "assistant",
      content: [],
      stopReason: "error",
      errorMessage: BLOCKED_ASSISTANT_ERROR_MESSAGE,
    },
  };
}

/** Builds an empty same-role aborted replacement for run cancellation. */
function _buildAbortedMessageReplacement(
  message: Readonly<AssistantRoleMessage>,
): MessageEndEventResult {
  return {
    message: {
      ...message,
      role: "assistant",
      content: [],
      stopReason: "aborted",
      errorMessage: "Request was aborted",
    },
  };
}

/** Releases the exact turn reservation on run abort without latching. */
function _abortUnverifiedAssistantTurn(
  options: Readonly<{
    runtime: BoundRuntime;
    message: Readonly<AssistantRoleMessage>;
  }>,
): MessageEndEventResult {
  options.runtime.lastOrdinaryOutcome = "aborted";
  options.runtime.hasTerminalLengthStop = false;
  options.runtime.session.cancelAttempt();
  return _buildAbortedMessageReplacement(options.message);
}

/** Evaluates `complete()` verification outcome and final lock state. */
function _finalizeVerifiedAssistantOutcome(
  options: Readonly<FinalizeAssistantOutcomeOptions>,
): MessageEndEventResult | undefined {
  const { runtime, message, ctx, completion, runSignal } = options;
  if (
    completion.kind === "aborted-by-run" ||
    (runSignal?.aborted === true &&
      runtime.session.isCurrent() &&
      runtime.session.getFailure() === undefined)
  ) {
    return _abortUnverifiedAssistantTurn({ runtime, message });
  }
  const isAccepted =
    completion.kind === "outcome" &&
    completion.outcome.ok &&
    runtime.session.isCurrent() &&
    runtime.session.getFailure() === undefined;
  if (!isAccepted) {
    if (runtime.session.isCurrent()) {
      abortContextSafely(ctx);
    }
    return _buildBlockedMessageReplacement(message);
  }
  if (!isLockedModel(ctx.model)) {
    latchModelLockFailure({ runtime, ctx, code: "model-lock-drift" });
    return _buildBlockedMessageReplacement(message);
  }
  runtime.lastOrdinaryOutcome = undefined;
  runtime.hasTerminalLengthStop = message.stopReason === "length";
  return undefined;
}

/** Builds an input-unverified failure when no physical primary confirmed. */
function _buildUnconfirmedPrimaryVerdict(
  verdict: Readonly<InputIntegrityResult>,
): FailedIntegrityVerdict {
  return {
    kind: "input unverified",
    estimate: verdict.estimate,
    raw: verdict.raw,
    reported: verdict.reported,
    shortfall: undefined,
    threshold: undefined,
    reason:
      "No correlated physical primary provider response was confirmed for this turn.",
  };
}

/** Reconciles primary correlation and accounting before post-chat proof. */
function _reconcileAssistantIntegrity(
  options: Readonly<{
    runtime: BoundRuntime;
    message: Readonly<AssistantRoleMessage>;
    ctx: ExtensionContext;
  }>,
):
  | { ok: true; reported: number }
  | { ok: false; result: MessageEndEventResult } {
  const { runtime, message, ctx } = options;
  const activeWindow = runtime.session.getSnapshot().resident?.contextLength;
  const verdict = _finishTurnAccounting({ runtime, message });
  if (!runtime.correlator.hasConfirmedPrimaryResponse()) {
    runtime.session.fail(
      _buildIntegrityFailure({
        verdict: _buildUnconfirmedPrimaryVerdict(verdict),
        activeWindow,
      }),
    );
    abortContextSafely(ctx);
    return { ok: false, result: _buildBlockedMessageReplacement(message) };
  }
  if (verdict.kind !== "verified") {
    runtime.session.fail(_buildIntegrityFailure({ verdict, activeWindow }));
    abortContextSafely(ctx);
    return { ok: false, result: _buildBlockedMessageReplacement(message) };
  }
  return { ok: true, reported: verdict.reported };
}

/** Reconciles accounting, verifies residency, and accepts or blocks reply. */
async function _verifyAndCompleteAssistantMessage(
  options: Readonly<{
    runtime: BoundRuntime;
    message: Readonly<AssistantRoleMessage>;
    ctx: ExtensionContext;
  }>,
): Promise<MessageEndEventResult | undefined> {
  const { runtime, message, ctx } = options;
  if (!isLockedModel(ctx.model) || !hasPrescribedIdentity(message)) {
    latchModelLockFailure({ runtime, ctx, code: "model-lock-drift" });
    return _buildBlockedMessageReplacement(message);
  }
  if (!hasValidAssistantResponseModel(message)) {
    latchWireModelMismatch({ runtime, ctx });
    return _buildBlockedMessageReplacement(message);
  }
  if (
    isActiveRunAborted({ runtime, ctx }) &&
    runtime.session.isCurrent() &&
    runtime.session.getFailure() === undefined
  ) {
    return _abortUnverifiedAssistantTurn({ runtime, message });
  }
  const integrity = _reconcileAssistantIntegrity({ runtime, message, ctx });
  if (!integrity.ok) {
    return integrity.result;
  }
  const runSignal = readRunSignal(ctx) ?? runtime.activeRunSignal;
  const completion = await completeSessionVerification({
    runtime,
    verifiedInput: integrity.reported,
    runSignal,
  });
  return _finalizeVerifiedAssistantOutcome({
    runtime,
    message,
    ctx,
    completion,
    runSignal,
  });
}

/** Verifies or cancels a completed assistant turn before tools run. */
async function _onAssistantMessageEnd(
  options: Readonly<{
    runtime: BoundRuntime;
    message: Readonly<AssistantRoleMessage>;
    ctx: ExtensionContext;
  }>,
): Promise<MessageEndEventResult | undefined> {
  const { runtime, message, ctx } = options;
  if (!runtime.session.isCurrent()) {
    return _buildBlockedMessageReplacement(message);
  }
  if (runtime.session.getFailure() !== undefined) {
    abortContextSafely(ctx);
    return _buildBlockedMessageReplacement(message);
  }
  if (message.stopReason === "error") {
    if (isActiveRunAborted({ runtime, ctx })) {
      return _abortUnverifiedAssistantTurn({ runtime, message });
    }
    runtime.lastOrdinaryOutcome = "transport-error";
    runtime.hasTerminalLengthStop = false;
    runtime.session.cancelAttempt();
    return undefined;
  }
  if (message.stopReason === "aborted") {
    runtime.lastOrdinaryOutcome = "aborted";
    runtime.hasTerminalLengthStop = false;
    runtime.session.cancelAttempt();
    return undefined;
  }
  return await _verifyAndCompleteAssistantMessage({ runtime, message, ctx });
}

/** Latches an unexpected `message_end` error when this session is current. */
function _latchMessageEndError(
  options: Readonly<{
    runtime: BoundRuntime;
    ctx: ExtensionContext;
    error: unknown;
  }>,
): void {
  const { runtime, ctx, error } = options;
  if (!runtime.session.isCurrent()) {
    return;
  }
  runtime.session.fail({
    available: false,
    code: "message-end-verification-error",
    message: `Magpie blocked an unreliable response after an unexpected verification error for ${MAGPIE_MODEL.id}. Any already streamed text is unreliable.`,
    fix: `Check local Ollama status with \`ollama ps\` and \`ollama show ${MAGPIE_MODEL.id}\`, discard any streamed output, and relaunch Magpie.`,
    cause: error,
  });
  abortContextSafely(ctx);
}

/** Runs post-chat checks for assistant messages and clears counts on exit. */
export async function onMessageEnd(
  options: Readonly<{
    runtime: BoundRuntime;
    event: MessageEndEvent;
    ctx: ExtensionContext;
  }>,
): Promise<MessageEndEventResult | undefined> {
  const { runtime, event, ctx } = options;
  if (event.message.role !== "assistant") {
    return undefined;
  }
  if (runtime.session.isCurrent()) {
    setCurrentContext({ runtime, ctx });
  }
  try {
    return await _onAssistantMessageEnd({
      runtime,
      message: event.message,
      ctx,
    });
  } catch (error: unknown) {
    _latchMessageEndError({ runtime, ctx, error });
    return _buildBlockedMessageReplacement(event.message);
  } finally {
    clearPreparedTurnState(runtime);
    runtime.accounting.clear();
  }
}
