import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import { captureAdmissionHeader } from "./captureAdmissionHeader.ts";
import type { AttemptCorrelationResult } from "./chatTransport.types.ts";
import type {
  ExecuteCorrelatedOptions,
  ExecutePrimaryAttemptOptions,
  FetchInput,
  ParsedChatPayload,
  RequestSnapshot,
  TransportState,
  ValidateAndExecuteOptions,
} from "./chatTransportInternal.types.ts";
import {
  abortForCanceledPreparedRun,
  checkActiveOrBlocked,
  latchAndBlock,
  readPreparedRunSignal,
} from "./chatTransportResponseHelpers.ts";
import {
  classifyProviderRequest,
  extractCallerSignal,
  extractRawUrl,
  tryParseUrl,
} from "./chatTransportUrlHelpers.ts";
import { executeProviderAttempt } from "./executeProviderAttempt.ts";
import { hashChatPayload } from "./hashChatPayload.ts";
import { validateProviderRequest } from "./validateProviderRequest.ts";

/** Classifies a physical provider fetch as primary, auxiliary, or ambiguous. */
function _correlatePhysicalAttempt(
  options: Readonly<{
    state: Readonly<TransportState>;
    snapshot: Readonly<RequestSnapshot>;
    payload: Readonly<ParsedChatPayload>;
  }>,
): AttemptCorrelationResult {
  const { state, snapshot, payload } = options;
  if (state.options.correlateAttempt !== undefined) {
    return state.options.correlateAttempt({
      correlationToken: snapshot.correlationToken,
      payloadHash: hashChatPayload(payload),
    });
  }
  if (!state.options.session.getSnapshot().isGenerating) {
    return { kind: "auxiliary" };
  }
  return {
    kind: "primary",
    shouldRecomputeEstimate: true,
    onAttemptSettled: () => {},
  };
}

/** Aligns hook estimate from the physical payload for normal turns. */
function _prepareAccounting(
  options: Readonly<{
    state: Readonly<TransportState>;
    payload: Readonly<ParsedChatPayload>;
    shouldRecomputeEstimate: boolean;
  }>,
): void {
  if (!options.shouldRecomputeEstimate) {
    return;
  }
  options.state.options.accounting.begin({
    messages: options.payload.messages,
    tools: options.payload.tools,
  });
}

/** Runs a correlated primary turn while settling its slot on exit. */
async function _executePrimaryAttempt(
  options: Readonly<ExecutePrimaryAttemptOptions>,
): Promise<Response> {
  const { state, snapshot, payload, correlation, preparedRunSignal } = options;
  let succeeded2xx = false;
  try {
    if (preparedRunSignal?.aborted) {
      return abortForCanceledPreparedRun({
        callerSignal: snapshot.callerSignal,
        preparedRunSignal,
      });
    }
    _prepareAccounting({
      state,
      payload,
      shouldRecomputeEstimate: correlation.shouldRecomputeEstimate,
    });
    const response = await executeProviderAttempt({
      state,
      snapshot,
      isNormalTurn: true,
      preparedRunSignal,
    });
    succeeded2xx = response.ok;
    return response;
  } finally {
    correlation.onAttemptSettled(succeeded2xx);
  }
}

/** Executes an admitted physical attempt using its correlation result. */
async function _executeCorrelatedAttempt(
  options: Readonly<ExecuteCorrelatedOptions>,
): Promise<Response> {
  const { state, snapshot, payload, correlation, preparedRunSignal } = options;
  if (correlation.kind === "reject-ambiguous") {
    if (preparedRunSignal?.aborted) {
      return abortForCanceledPreparedRun({
        callerSignal: snapshot.callerSignal,
        preparedRunSignal,
      });
    }
    return latchAndBlock({
      state,
      code: "chat-correlation-ambiguous",
      message: correlation.message,
      fix: `Check local Ollama status with \`ollama ps\` and \`ollama show ${MAGPIE_MODEL.id}\`, discard any streamed output, and relaunch Magpie.`,
    });
  }
  if (correlation.kind === "auxiliary") {
    return executeProviderAttempt({
      state,
      snapshot,
      isNormalTurn: false,
      preparedRunSignal: undefined,
    });
  }
  return _executePrimaryAttempt({
    state,
    snapshot,
    payload,
    correlation,
    preparedRunSignal,
  });
}

/** Validates snapshot, rechecks active/abort gates, then correlates send. */
async function _validateAndExecuteProviderRequest(
  options: Readonly<ValidateAndExecuteOptions>,
): Promise<Response> {
  const { state, admission, precheckedModel, preparedRunSignal } = options;
  const validated = await validateProviderRequest({
    state,
    admission,
    precheckedModel,
    preparedRunSignal,
  });
  if (!validated.ok) {
    return validated.response;
  }
  const postValidationBlock = checkActiveOrBlocked({
    state,
    callerSignal: admission.callerSignal,
  });
  if (postValidationBlock !== undefined) {
    return postValidationBlock;
  }
  const activeRunSignal =
    preparedRunSignal ??
    readPreparedRunSignal({
      state,
      correlationToken: admission.correlationToken,
    });
  if (activeRunSignal?.aborted) {
    return abortForCanceledPreparedRun({
      callerSignal: admission.callerSignal,
      preparedRunSignal: activeRunSignal,
    });
  }
  const { snapshot, payload } = validated;
  return _executeCorrelatedAttempt({
    state,
    snapshot,
    payload,
    correlation: _correlatePhysicalAttempt({ state, snapshot, payload }),
    preparedRunSignal: activeRunSignal,
  });
}

/** Routes one intercepted `globalThis.fetch` call through Magpie guards. */
export async function onGuardedFetch(
  options: Readonly<{
    state: TransportState;
    input: FetchInput;
    init: RequestInit | undefined;
  }>,
): Promise<Response> {
  const { state, input, init } = options;
  const rawUrl = extractRawUrl(input);
  const parsedUrl = tryParseUrl(rawUrl);
  const classified = classifyProviderRequest({ state, rawUrl, parsedUrl });
  if (!classified.isProvider) {
    return state.baseFetch(input, init);
  }
  const callerSignal = extractCallerSignal({ input, init });
  const initialBlock = checkActiveOrBlocked({ state, callerSignal });
  if (initialBlock !== undefined) {
    return initialBlock;
  }
  const admission = captureAdmissionHeader({
    input,
    init,
    rawUrl,
    parsedUrl,
    callerSignal,
  });
  const preparedRunSignal = readPreparedRunSignal({
    state,
    correlationToken: admission.correlationToken,
  });
  if (preparedRunSignal?.aborted) {
    return abortForCanceledPreparedRun({ callerSignal, preparedRunSignal });
  }
  return _validateAndExecuteProviderRequest({
    state,
    admission,
    precheckedModel: classified.modelCheck,
    preparedRunSignal,
  });
}
