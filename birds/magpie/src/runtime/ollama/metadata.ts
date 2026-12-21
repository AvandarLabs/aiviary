import { z } from "zod";
import { hasRemoteIndicator } from "../../model/prescription/prescription.ts";
import { decodeConfigurationPayload } from "./decodeConfigurationPayload.ts";
import { decodeResidentsPayload } from "./decodeResidentsPayload.ts";
import {
  buildMetadataFailure,
  buildMissingTagFailure,
  INDEFINITE_EXPIRES_AT_MS,
  isIndefiniteLeaseTimestamp,
  parseEnvelopeRecord,
  parseIsoTimestampMs,
  POSITIVE_SAFE_INT_SCHEMA,
  RECORD_SCHEMA,
  selectModelsEnvelope,
  validateOptionalIdentity,
  validateReportedRunner,
} from "./metadataValidationHelpers.ts";
import type {
  AcquireObservation,
  ConfigurationObservation,
  ForeignResidentIdentity,
  InstalledObservation,
  OllamaFailure,
  OllamaFailureResult,
  OllamaResult,
  ResidentsObservation,
  ResidentTargetObservation,
} from "./ollamaMetadata.types.ts";

export {
  decodeConfigurationPayload,
  decodeResidentsPayload,
  INDEFINITE_EXPIRES_AT_MS,
  isIndefiniteLeaseTimestamp,
};

export type {
  AcquireObservation,
  ConfigurationObservation,
  ForeignResidentIdentity,
  InstalledObservation,
  OllamaFailure,
  OllamaResult,
  ResidentsObservation,
  ResidentTargetObservation,
};

const TAG_SIZE_SCHEMA = z.looseObject({
  size: POSITIVE_SAFE_INT_SCHEMA,
});
const ACQUIRE_PAYLOAD_SCHEMA = z.looseObject({
  model: z.string(),
  done: z.literal(true),
  done_reason: z.literal("load"),
});

/** Rejects generated text, thinking, or tool calls on a preload response. */
function _validateNoGeneratedContent(
  options: Readonly<{
    record: Readonly<Record<string, unknown>>;
    operation: string;
  }>,
): OllamaFailureResult | undefined {
  const { record, operation } = options;
  const rawResponse = record["response"];
  if (rawResponse !== undefined && rawResponse !== "") {
    return buildMetadataFailure({
      operation,
      field: "response",
      detail: "preload response must not include generated text.",
    });
  }
  const rawThinking = record["thinking"];
  if (rawThinking !== undefined && rawThinking !== "") {
    return buildMetadataFailure({
      operation,
      field: "thinking",
      detail: "preload response must not include reasoning output.",
    });
  }
  const hasInvalidToolCalls = ["tool_calls", "toolCalls"].some((key) => {
    const value = record[key];
    return value !== undefined && (!Array.isArray(value) || value.length > 0);
  });
  if (hasInvalidToolCalls) {
    return buildMetadataFailure({
      operation,
      field: "tool_calls",
      detail: "preload response must not include tool calls.",
    });
  }
  if (record["message"] !== undefined || record["choices"] !== undefined) {
    return buildMetadataFailure({
      operation,
      field: "message",
      detail: "preload response must not include chat completion content.",
    });
  }
  return undefined;
}

/** Rejects nonzero token counts or invalid `created_at` on a load response. */
function _validateLoadCountersAndTimestamp(
  options: Readonly<{
    record: Readonly<Record<string, unknown>>;
    operation: string;
  }>,
): OllamaFailureResult | undefined {
  const { record, operation } = options;
  const rawEvalCount = record["eval_count"];
  if (rawEvalCount !== undefined && rawEvalCount !== 0) {
    return buildMetadataFailure({
      operation,
      field: "eval_count",
      detail: "preload response must not evaluate generated tokens.",
    });
  }
  const rawPromptEvalCount = record["prompt_eval_count"];
  if (rawPromptEvalCount !== undefined && rawPromptEvalCount !== 0) {
    return buildMetadataFailure({
      operation,
      field: "prompt_eval_count",
      detail: "preload response must not evaluate prompt tokens.",
    });
  }
  const rawCreatedAt = record["created_at"];
  if (
    rawCreatedAt !== undefined &&
    (typeof rawCreatedAt !== "string" ||
      parseIsoTimestampMs(rawCreatedAt) === undefined)
  ) {
    return buildMetadataFailure({
      operation,
      field: "created_at",
      detail: "expected an ISO-8601 timestamp with timezone offset.",
    });
  }
  return undefined;
}

/** Validates identity, runner, and absence of generated output on acquire. */
function _validateAcquireDetails(
  options: Readonly<{
    record: Readonly<Record<string, unknown>>;
    model: string;
  }>,
): OllamaResult<AcquireObservation> {
  const operation = "POST /api/generate";
  const identityError = validateOptionalIdentity({
    record: options.record,
    operation,
  });
  if (identityError !== undefined) {
    return identityError;
  }
  const runnerResult = validateReportedRunner({
    record: options.record,
    operation,
  });
  if (!runnerResult.ok) {
    return runnerResult;
  }
  const contentError =
    _validateNoGeneratedContent({ record: options.record, operation }) ??
    _validateLoadCountersAndTimestamp({ record: options.record, operation });
  if (contentError !== undefined) {
    return contentError;
  }
  return {
    ok: true,
    value: { model: options.model, done: true, doneReason: "load" },
  };
}

/** Validates a `GET /api/tags` payload and extracts installed model bytes. */
export function decodeInstalledPayload(
  payload: unknown,
): OllamaResult<InstalledObservation> {
  const operation = "GET /api/tags";
  const selected = selectModelsEnvelope({ payload, operation });
  if (!selected.ok) {
    return selected;
  }
  if (selected.value.status === "absent") {
    return buildMissingTagFailure();
  }
  const parsedSize = TAG_SIZE_SCHEMA.safeParse(selected.value.target.row);
  if (!parsedSize.success) {
    return buildMetadataFailure({
      operation,
      field: "size",
      detail: "expected positive safe integer installed bytes.",
      cause: parsedSize.error,
    });
  }
  const rawDetails = parsedSize.data["details"];
  if (rawDetails !== undefined) {
    const parsedDetails = RECORD_SCHEMA.safeParse(rawDetails);
    if (!parsedDetails.success) {
      return buildMetadataFailure({
        operation,
        field: "details",
        detail: "expected an object.",
        cause: parsedDetails.error,
      });
    }
  }
  return {
    ok: true,
    value: {
      name: selected.value.target.name,
      digest: selected.value.target.digest,
      installedBytes: parsedSize.data.size,
    },
  };
}

/** Validates a `POST /api/generate` preload/renewal completion payload. */
export function decodeAcquirePayload(
  payload: unknown,
): OllamaResult<AcquireObservation> {
  const operation = "POST /api/generate";
  const envelope = parseEnvelopeRecord({ payload, operation });
  if (!envelope.ok) {
    return envelope;
  }
  if (hasRemoteIndicator(envelope.value)) {
    return buildMetadataFailure({
      operation,
      field: "remote",
      detail: "preload response must not expose remote indicators.",
    });
  }
  const parsed = ACQUIRE_PAYLOAD_SCHEMA.safeParse(envelope.value);
  if (!parsed.success) {
    return buildMetadataFailure({
      operation,
      field: "generate completion",
      detail:
        'expected completed load semantics (`done: true`, `done_reason: "load"`).',
      cause: parsed.error,
    });
  }
  return _validateAcquireDetails({
    record: envelope.value,
    model: parsed.data.model,
  });
}
