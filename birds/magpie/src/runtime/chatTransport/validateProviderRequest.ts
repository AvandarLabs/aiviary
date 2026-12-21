import { z } from "zod";
import { MAGPIE_MODEL } from "../../model/prescription/prescription.ts";
import { CHAT_COMPLETIONS_URL } from "./chatTransport.constants.ts";
import type {
  CapturedAdmissionHeader,
  PayloadValidationResult,
  RequestSnapshot,
  TransportState,
  ValidateAdmissionOptions,
  ValidatedProviderRequest,
} from "./chatTransportInternal.types.ts";
import {
  abortForCanceledPreparedRun,
  checkActiveOrBlocked,
  latchAndBlock,
} from "./chatTransportResponseHelpers.ts";
import {
  describeUrlViolation,
  evaluateModelLock,
} from "./chatTransportUrlHelpers.ts";
import { readAdmissionBody } from "./readAdmissionBody.ts";

const CHAT_PAYLOAD_SCHEMA = z.looseObject({
  model: z.string(),
  messages: z.array(z.unknown()),
  tools: z.array(z.unknown()).optional(),
  stream: z.boolean().nullable().optional(),
});

/** Decodes an `ArrayBuffer` or typed view as strict UTF-8 or `undefined`. */
function _decodeUtf8Bytes(
  bytes: ArrayBuffer | ArrayBufferView,
): string | undefined {
  try {
    const view = ArrayBuffer.isView(bytes)
      ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      : new Uint8Array(bytes);
    return new TextDecoder("utf-8", { fatal: true }).decode(view);
  } catch {
    return undefined;
  }
}

/** Validates serialized chat JSON, fixed model ID, and `stream` mode. */
function _parseChatPayload(bodyText: string): PayloadValidationResult {
  let raw: unknown;
  try {
    raw = JSON.parse(bodyText);
  } catch {
    return {
      ok: false,
      code: "chat-invalid-payload",
      message: `Magpie blocked a malformed JSON payload on ${CHAT_COMPLETIONS_URL}.`,
    };
  }
  const parsed = CHAT_PAYLOAD_SCHEMA.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: "chat-invalid-payload",
      message: `Magpie blocked an invalid chat request payload on ${CHAT_COMPLETIONS_URL}.`,
    };
  }
  if (parsed.data.model !== MAGPIE_MODEL.id) {
    return {
      ok: false,
      code: "chat-model-drift",
      message: `Magpie blocked a provider chat request targeting a model other than ${MAGPIE_MODEL.id}.`,
    };
  }
  return {
    ok: true,
    payload: {
      messages: parsed.data.messages,
      tools: parsed.data.tools,
      isStreamed: parsed.data.stream === true,
    },
  };
}

/** Validates URL, model lock, and HTTP POST contract before reading body. */
function _assertRequestHeaderContract(
  options: Readonly<ValidateAdmissionOptions>,
): Response | undefined {
  const { admission } = options;
  const urlViolation = describeUrlViolation({
    rawUrl: admission.url,
    parsedUrl: admission.parsedUrl,
  });
  if (urlViolation !== undefined) {
    return latchAndBlock({
      state: options.state,
      code: "chat-endpoint-drift",
      message: urlViolation,
      fix: `Ensure Magpie targets ${CHAT_COMPLETIONS_URL} directly, then relaunch Magpie.`,
    });
  }
  const modelCheck =
    options.precheckedModel ??
    evaluateModelLock(options.state.options.checkModel);
  if (!modelCheck.ok) {
    return latchAndBlock({
      state: options.state,
      code: "chat-model-lock-drift",
      message: `Magpie blocked provider chat send because the locked model ${MAGPIE_MODEL.provider}/${MAGPIE_MODEL.id} drifted.`,
      fix: "Check `ollama ps`, verify local model settings, then relaunch Magpie.",
    });
  }
  if (admission.method !== "POST") {
    return latchAndBlock({
      state: options.state,
      code: "chat-invalid-method",
      message: `Magpie blocked non-POST method ${admission.method} on ${CHAT_COMPLETIONS_URL}.`,
      fix: "Relaunch Magpie without modifying provider transport settings.",
    });
  }
  return undefined;
}

/** Builds a validated immutable `RequestSnapshot` from admission fields. */
function _buildRequestSnapshot(
  options: Readonly<{
    admission: Readonly<CapturedAdmissionHeader>;
    bodyBytes: Uint8Array;
    isStreamed: boolean;
  }>,
): RequestSnapshot {
  return {
    url: options.admission.url,
    method: options.admission.method,
    headers: options.admission.headers,
    correlationToken: options.admission.correlationToken,
    bodyBytes: options.bodyBytes,
    isStreamed: options.isStreamed,
    requestOptions: options.admission.requestOptions,
    callerSignal: options.admission.callerSignal,
  };
}

/** Decodes and validates serialized chat JSON bytes from admission. */
function _decodeAndParseAdmissionBody(
  options: Readonly<{
    state: Readonly<TransportState>;
    admission: Readonly<CapturedAdmissionHeader>;
    bodyBytes: Uint8Array | undefined;
  }>,
): ValidatedProviderRequest {
  const { state, admission, bodyBytes } = options;
  const bodyText =
    bodyBytes === undefined ? undefined : _decodeUtf8Bytes(bodyBytes);
  if (bodyBytes === undefined || bodyText === undefined) {
    return {
      ok: false,
      response: latchAndBlock({
        state,
        code: "chat-invalid-payload",
        message: `Magpie blocked a provider chat request with a missing or unsupported body on ${CHAT_COMPLETIONS_URL}.`,
        fix: "Relaunch Magpie and retry with a valid chat request.",
      }),
    };
  }
  const parsed = _parseChatPayload(bodyText);
  if (!parsed.ok) {
    return {
      ok: false,
      response: latchAndBlock({
        state,
        code: parsed.code,
        message: parsed.message,
        fix: `Verify Magpie targets ${MAGPIE_MODEL.id} at ${CHAT_COMPLETIONS_URL}, then relaunch Magpie.`,
      }),
    };
  }
  return {
    ok: true,
    payload: parsed.payload,
    snapshot: _buildRequestSnapshot({
      admission,
      bodyBytes,
      isStreamed: parsed.payload.isStreamed,
    }),
  };
}

/** Materializes body bytes, observes cancellation, and validates JSON. */
async function _materializeAndValidateSnapshot(
  options: Readonly<ValidateAdmissionOptions>,
): Promise<ValidatedProviderRequest> {
  const { state, admission, preparedRunSignal } = options;
  const acquired = await readAdmissionBody({
    state,
    admission,
    preparedRunSignal,
  });
  if (acquired.kind === "blocked") {
    return { ok: false, response: acquired.response };
  }
  const blocked = checkActiveOrBlocked({
    state,
    callerSignal: admission.callerSignal,
  });
  if (blocked !== undefined) {
    return { ok: false, response: blocked };
  }
  if (preparedRunSignal?.aborted) {
    return {
      ok: false,
      response: abortForCanceledPreparedRun({
        callerSignal: admission.callerSignal,
        preparedRunSignal,
      }),
    };
  }
  return _decodeAndParseAdmissionBody({
    state,
    admission,
    bodyBytes: acquired.bytes,
  });
}

/** Validates admission header and captures the private request snapshot. */
export async function validateProviderRequest(
  options: Readonly<ValidateAdmissionOptions>,
): Promise<ValidatedProviderRequest> {
  const headerBlock = _assertRequestHeaderContract(options);
  if (headerBlock !== undefined) {
    return { ok: false, response: headerBlock };
  }
  return await _materializeAndValidateSnapshot(options);
}
