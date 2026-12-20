import type { BirdModelReadiness } from "@avandar/aiviary-core";
import { z } from "zod";
import {
  hasRemoteIndicator,
  isTargetName,
  MAGPIE_MODEL,
  MAGPIE_PRESCRIBED_BUILD,
  normalizeDigest,
  selectTarget,
} from "../../model/prescription/prescription.ts";
import type { SelectedTarget } from "../../model/prescription/prescription.ts";

/** Epoch milliseconds for Go's exact zero-time indefinite lease sentinel. */
export const INDEFINITE_EXPIRES_AT_MS = Date.parse("0001-01-01T00:00:00Z");

const NUM_CTX_LINE_PATTERN = new RegExp(
  `^\\s*num_ctx\\s+${MAGPIE_MODEL.contextWindow}\\s*$`,
);
const NONZERO_ISO_FRACTION_PATTERN = /\.\d*[1-9]\d*(?:[Zz]|[+-])/;

const RECORD_SCHEMA = z.record(z.string(), z.unknown());
const POSITIVE_SAFE_INT_SCHEMA = z.int().positive();
const NONNEGATIVE_SAFE_INT_SCHEMA = z.int().nonnegative();
const ISO_OFFSET_DATETIME_SCHEMA = z.iso.datetime({ offset: true });
const MODELS_ENVELOPE_SCHEMA = z.looseObject({
  models: z.array(z.unknown()),
});
const TAG_SIZE_SCHEMA = z.looseObject({
  size: POSITIVE_SAFE_INT_SCHEMA,
});
const RESIDENT_TARGET_SCHEMA = z.looseObject({
  size: POSITIVE_SAFE_INT_SCHEMA,
  size_vram: NONNEGATIVE_SAFE_INT_SCHEMA,
  context_length: POSITIVE_SAFE_INT_SCHEMA,
  expires_at: ISO_OFFSET_DATETIME_SCHEMA,
  details: RECORD_SCHEMA.optional(),
});
const SHOW_DETAILS_SCHEMA = z.looseObject({
  family: z.literal(MAGPIE_PRESCRIBED_BUILD.architecture),
  quantization_level: z.literal(MAGPIE_PRESCRIBED_BUILD.quantizationLevel),
  runner: z.literal(MAGPIE_PRESCRIBED_BUILD.runner),
});
const SHOW_THINKING_SCHEMA = z.looseObject({
  default: z.literal(MAGPIE_MODEL.thinking),
});
const SHOW_PAYLOAD_SCHEMA = z.looseObject({
  model_info: RECORD_SCHEMA,
  details: SHOW_DETAILS_SCHEMA,
  capabilities: z.array(z.string()),
  thinking: SHOW_THINKING_SCHEMA,
  parameters: z.string(),
});
const ACQUIRE_PAYLOAD_SCHEMA = z.looseObject({
  model: z.string(),
  done: z.literal(true),
  done_reason: z.literal("load"),
});

/** Actionable Ollama failure compatible with `BirdModelReadiness`. */
export type OllamaFailure = Extract<BirdModelReadiness, { available: false }>;

/** Discriminated result of a validated Ollama observation or operation. */
export type OllamaResult<TValue> =
  | { ok: true; value: TValue }
  | { ok: false; failure: OllamaFailure; cause?: unknown };

/** Validated `GET /api/tags` observation for Magpie's prescribed model. */
export type InstalledObservation = {
  name: string;
  digest: string;
  installedBytes: number;
};

/** Validated `POST /api/show` configuration observation. */
export type ConfigurationObservation = {
  architecture: typeof MAGPIE_PRESCRIBED_BUILD.architecture;
  family: typeof MAGPIE_PRESCRIBED_BUILD.architecture;
  quantizationLevel: typeof MAGPIE_PRESCRIBED_BUILD.quantizationLevel;
  runner: typeof MAGPIE_PRESCRIBED_BUILD.runner;
  capabilities: string[];
  thinkingDefault: typeof MAGPIE_MODEL.thinking;
  configuredContextLength: typeof MAGPIE_MODEL.contextWindow;
};

/** Stable identity of a non-target resident model in `GET /api/ps`. */
export type ForeignResidentIdentity = {
  name: string;
  digest: string | undefined;
};

/** Validated resident target row from `GET /api/ps`. */
export type ResidentTargetObservation = {
  name: string;
  digest: string;
  size: number;
  sizeVram: number;
  contextLength: number;
  expiresAtMs: number;
  isIndefiniteLease: boolean;
  runner?: string;
};

/** Validated `GET /api/ps` observation. */
export type ResidentsObservation = {
  target: ResidentTargetObservation | undefined;
  foreignCount: number;
  foreignIdentities: ForeignResidentIdentity[];
};

/** Validated `POST /api/generate` completed load observation. */
export type AcquireObservation = {
  model: string;
  done: true;
  doneReason: "load";
};

type OllamaFailureResult = {
  ok: false;
  failure: OllamaFailure;
  cause?: unknown;
};

type MetadataFailureOptions = {
  operation: string;
  field: string;
  detail: string;
  cause?: unknown;
};

type ModelListSelection =
  | { status: "matched"; target: SelectedTarget<unknown>; others: unknown[] }
  | { status: "absent"; others: unknown[] };

/** Builds a metadata/schema failure without echoing arbitrary server text. */
function _buildMetadataFailure(
  options: Readonly<MetadataFailureOptions>,
): OllamaFailureResult {
  const failure = {
    available: false as const,
    message: `Ollama returned invalid ${options.field} from ${options.operation} at ${MAGPIE_MODEL.origin}: ${options.detail}`,
    fix: `Check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, then retry Magpie.`,
  };
  return options.cause === undefined
    ? { ok: false, failure }
    : { ok: false, failure, cause: options.cause };
}

/** Builds a digest mismatch failure naming safe observed and expected hex. */
function _buildDigestMismatchFailure(
  options: Readonly<{
    operation: string;
    observedDigest: string;
  }>,
): OllamaFailureResult {
  return {
    ok: false,
    failure: {
      available: false,
      message: `Ollama ${options.operation} at ${MAGPIE_MODEL.origin} reported digest ${options.observedDigest} for ${MAGPIE_MODEL.id}, expected ${MAGPIE_MODEL.digest}.`,
      fix: `Check \`ollama --version\` and \`ollama show ${MAGPIE_MODEL.id}\`, rebuild ${MAGPIE_MODEL.id} from the approved local base if needed, then retry Magpie.`,
    },
  };
}

/** Builds the actionable missing-tag failure with Modelfile instructions. */
function _buildMissingTagFailure(): OllamaFailureResult {
  return {
    ok: false,
    failure: {
      available: false,
      message: `Ollama at ${MAGPIE_MODEL.origin} does not have ${MAGPIE_MODEL.id} installed.`,
      fix: `Create a Modelfile from the approved local base with separate lines \`FROM inkling-2-mini\` and \`PARAMETER num_ctx ${MAGPIE_MODEL.contextWindow}\`, run \`ollama create ${MAGPIE_MODEL.id} -f Modelfile\`, verify digest ${MAGPIE_MODEL.digest}, and retry Magpie.`,
    },
  };
}

/** Compares two strings by deterministic UTF-16 code-unit order. */
function _compareStrings(
  options: Readonly<{ left: string; right: string }>,
): number {
  if (options.left < options.right) {
    return -1;
  }
  if (options.left > options.right) {
    return 1;
  }
  return 0;
}

/** Validates the top-level JSON record and rejects HTTP 200 error envelopes. */
function _parseEnvelopeRecord(
  options: Readonly<{
    payload: unknown;
    operation: string;
  }>,
): OllamaResult<Record<string, unknown>> {
  const parsed = RECORD_SCHEMA.safeParse(options.payload);
  if (!parsed.success) {
    return _buildMetadataFailure({
      operation: options.operation,
      field: "body",
      detail: "expected a JSON object.",
      cause: parsed.error,
    });
  }
  if (parsed.data["error"] !== undefined) {
    return _buildMetadataFailure({
      operation: options.operation,
      field: "error",
      detail: "server reported an error payload.",
      cause: parsed.data["error"],
    });
  }
  return { ok: true, value: parsed.data };
}

/** Parses a Zod-validated ISO-8601 timestamp into finite epoch milliseconds. */
function _parseValidatedTimestampMs(timestamp: string): number | undefined {
  const timestampMs = Date.parse(timestamp);
  return Number.isFinite(timestampMs) && Number.isSafeInteger(timestampMs)
    ? timestampMs
    : undefined;
}

/**
 * Returns true when `rawTimestamp` is a valid timezone-qualified RFC3339Nano
 * representation of Go's exact zero instant (`0001-01-01T00:00:00Z`) without
 * non-zero sub-millisecond fractional digits.
 */
export function isIndefiniteLeaseTimestamp(rawTimestamp: string): boolean {
  if (!ISO_OFFSET_DATETIME_SCHEMA.safeParse(rawTimestamp).success) {
    return false;
  }
  if (_parseValidatedTimestampMs(rawTimestamp) !== INDEFINITE_EXPIRES_AT_MS) {
    return false;
  }
  return !NONZERO_ISO_FRACTION_PATTERN.test(rawTimestamp);
}

/** Parses an ISO-8601 timestamp with timezone offset to finite epoch ms. */
function _parseIsoTimestampMs(rawTimestamp: string): number | undefined {
  if (!ISO_OFFSET_DATETIME_SCHEMA.safeParse(rawTimestamp).success) {
    return undefined;
  }
  return _parseValidatedTimestampMs(rawTimestamp);
}

/** Validates an optional string target-name field (`name` or `model`). */
function _validateOptionalTargetField(
  options: Readonly<{
    record: Readonly<Record<string, unknown>>;
    field: "name" | "model";
    operation: string;
  }>,
): OllamaFailureResult | undefined {
  const rawValue = options.record[options.field];
  if (
    rawValue !== undefined &&
    (typeof rawValue !== "string" || !isTargetName(rawValue))
  ) {
    return _buildMetadataFailure({
      operation: options.operation,
      field: options.field,
      detail: `expected ${MAGPIE_MODEL.id}.`,
    });
  }
  return undefined;
}

/** Validates optional identity fields (`name`, `model`, `digest`). */
function _validateOptionalIdentity(
  options: Readonly<{
    record: Readonly<Record<string, unknown>>;
    operation: string;
  }>,
): OllamaFailureResult | undefined {
  const { record, operation } = options;
  const fieldError =
    _validateOptionalTargetField({ record, field: "name", operation }) ??
    _validateOptionalTargetField({ record, field: "model", operation });
  if (fieldError !== undefined) {
    return fieldError;
  }
  const rawDigest = record["digest"];
  if (rawDigest === undefined) {
    return undefined;
  }
  const normalized =
    typeof rawDigest === "string" ? normalizeDigest(rawDigest) : undefined;
  if (normalized === undefined) {
    return _buildMetadataFailure({
      operation,
      field: "digest",
      detail: "expected a 64-hex SHA-256 digest.",
    });
  }
  return normalized === MAGPIE_MODEL.digest
    ? undefined
    : _buildDigestMismatchFailure({ operation, observedDigest: normalized });
}

/** Validates any reported top-level or `details.runner` field against MLX. */
function _validateReportedRunner(
  options: Readonly<{
    record: Readonly<Record<string, unknown>>;
    operation: string;
  }>,
): OllamaResult<string | undefined> {
  const { record, operation } = options;
  const topRunner = record["runner"];
  if (topRunner !== undefined && topRunner !== MAGPIE_PRESCRIBED_BUILD.runner) {
    return _buildMetadataFailure({
      operation,
      field: "runner",
      detail: `expected ${MAGPIE_PRESCRIBED_BUILD.runner}.`,
    });
  }
  const rawDetails = record["details"];
  if (rawDetails === undefined) {
    return { ok: true, value: topRunner };
  }
  const parsedDetails = RECORD_SCHEMA.safeParse(rawDetails);
  if (!parsedDetails.success) {
    return _buildMetadataFailure({
      operation,
      field: "details",
      detail: "expected an object.",
      cause: parsedDetails.error,
    });
  }
  const detailsRunner = parsedDetails.data["runner"];
  if (
    detailsRunner !== undefined &&
    detailsRunner !== MAGPIE_PRESCRIBED_BUILD.runner
  ) {
    return _buildMetadataFailure({
      operation,
      field: "details.runner",
      detail: `expected ${MAGPIE_PRESCRIBED_BUILD.runner}.`,
    });
  }
  return { ok: true, value: detailsRunner ?? topRunner };
}

/** Checks that `parameters` has exactly one valid `num_ctx 131072` line. */
function _hasExactNumCtxParameter(parameters: string): boolean {
  const numCtxLines = parameters.split(/\r?\n/).filter((line) => {
    const firstToken = line.trim().split(/\s+/)[0];
    return firstToken?.toLowerCase() === "num_ctx";
  });
  if (numCtxLines.length !== 1) {
    return false;
  }
  const onlyLine = numCtxLines[0];
  return onlyLine !== undefined && NUM_CTX_LINE_PATTERN.test(onlyLine);
}

/** Extracts a stable `(name, digest)` identity from a validated foreign row. */
function _extractForeignIdentity(row: unknown): ForeignResidentIdentity {
  const record = RECORD_SCHEMA.parse(row);
  const name = typeof record["name"] === "string" ? record["name"] : "";
  const rawDigest = record["digest"];
  const digest =
    typeof rawDigest === "string" ? normalizeDigest(rawDigest) : undefined;
  return { name, digest };
}

/** Returns a deterministically sorted list of foreign resident identities. */
function _sortForeignIdentities(
  rows: readonly unknown[],
): ForeignResidentIdentity[] {
  return rows.map(_extractForeignIdentity).sort((left, right) => {
    const nameOrder = _compareStrings({ left: left.name, right: right.name });
    if (nameOrder !== 0) {
      return nameOrder;
    }
    return _compareStrings({
      left: left.digest ?? "",
      right: right.digest ?? "",
    });
  });
}

/** Validates a `{ models: [...] }` envelope and selects the target row. */
function _selectModelsEnvelope(
  options: Readonly<{
    payload: unknown;
    operation: string;
  }>,
): OllamaResult<ModelListSelection> {
  const { payload, operation } = options;
  const envelope = _parseEnvelopeRecord({ payload, operation });
  if (!envelope.ok) {
    return envelope;
  }
  const parsedEnvelope = MODELS_ENVELOPE_SCHEMA.safeParse(envelope.value);
  if (!parsedEnvelope.success) {
    return _buildMetadataFailure({
      operation,
      field: "models",
      detail: "expected a models array.",
      cause: parsedEnvelope.error,
    });
  }
  const selected = selectTarget(parsedEnvelope.data.models);
  if (selected.status !== "malformed") {
    return { ok: true, value: selected };
  }
  if (
    selected.code === "digest-mismatch" &&
    selected.observedDigest !== undefined
  ) {
    return _buildDigestMismatchFailure({
      operation,
      observedDigest: selected.observedDigest,
    });
  }
  return _buildMetadataFailure({
    operation,
    field: "models",
    detail: selected.reason,
  });
}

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
    return _buildMetadataFailure({
      operation,
      field: "response",
      detail: "preload response must not include generated text.",
    });
  }
  const rawThinking = record["thinking"];
  if (rawThinking !== undefined && rawThinking !== "") {
    return _buildMetadataFailure({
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
    return _buildMetadataFailure({
      operation,
      field: "tool_calls",
      detail: "preload response must not include tool calls.",
    });
  }
  if (record["message"] !== undefined || record["choices"] !== undefined) {
    return _buildMetadataFailure({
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
    return _buildMetadataFailure({
      operation,
      field: "eval_count",
      detail: "preload response must not evaluate generated tokens.",
    });
  }
  const rawPromptEvalCount = record["prompt_eval_count"];
  if (rawPromptEvalCount !== undefined && rawPromptEvalCount !== 0) {
    return _buildMetadataFailure({
      operation,
      field: "prompt_eval_count",
      detail: "preload response must not evaluate prompt tokens.",
    });
  }
  const rawCreatedAt = record["created_at"];
  if (
    rawCreatedAt !== undefined &&
    (typeof rawCreatedAt !== "string" ||
      _parseIsoTimestampMs(rawCreatedAt) === undefined)
  ) {
    return _buildMetadataFailure({
      operation,
      field: "created_at",
      detail: "expected an ISO-8601 timestamp with timezone offset.",
    });
  }
  return undefined;
}

/** Validates a `GET /api/tags` payload and extracts installed model bytes. */
export function decodeInstalledPayload(
  payload: unknown,
): OllamaResult<InstalledObservation> {
  const operation = "GET /api/tags";
  const selected = _selectModelsEnvelope({ payload, operation });
  if (!selected.ok) {
    return selected;
  }
  if (selected.value.status === "absent") {
    return _buildMissingTagFailure();
  }
  const parsedSize = TAG_SIZE_SCHEMA.safeParse(selected.value.target.row);
  if (!parsedSize.success) {
    return _buildMetadataFailure({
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
      return _buildMetadataFailure({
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

/** Validates `model_info` fields inside a `POST /api/show` payload. */
function _validateShowModelInfo(
  modelInfo: Readonly<Record<string, unknown>>,
): OllamaFailureResult | undefined {
  const operation = "POST /api/show";
  if (
    modelInfo["general.architecture"] !== MAGPIE_PRESCRIBED_BUILD.architecture
  ) {
    return _buildMetadataFailure({
      operation,
      field: 'model_info["general.architecture"]',
      detail: `expected ${MAGPIE_PRESCRIBED_BUILD.architecture}.`,
    });
  }
  const ceiling = modelInfo["inkling2_loop.context_length"];
  if (
    ceiling !== undefined &&
    !POSITIVE_SAFE_INT_SCHEMA.safeParse(ceiling).success
  ) {
    return _buildMetadataFailure({
      operation,
      field: 'model_info["inkling2_loop.context_length"]',
      detail: "expected a positive safe integer.",
    });
  }
  return undefined;
}

/** Validates capabilities, architecture, and `num_ctx` on show metadata. */
function _validateShowSemantics(
  parsedData: Readonly<z.infer<typeof SHOW_PAYLOAD_SCHEMA>>,
): OllamaResult<ConfigurationObservation> {
  const operation = "POST /api/show";
  const modelInfoError = _validateShowModelInfo(parsedData.model_info);
  if (modelInfoError !== undefined) {
    return modelInfoError;
  }
  const hasCapabilities = MAGPIE_PRESCRIBED_BUILD.requiredCapabilities.every(
    (capability) => {
      return parsedData.capabilities.includes(capability);
    },
  );
  if (!hasCapabilities) {
    return _buildMetadataFailure({
      operation,
      field: "capabilities",
      detail: "expected completion, tools, and thinking capabilities.",
    });
  }
  if (!_hasExactNumCtxParameter(parsedData.parameters)) {
    return _buildMetadataFailure({
      operation,
      field: "parameters",
      detail: `expected a single \`num_ctx ${MAGPIE_MODEL.contextWindow}\` directive.`,
    });
  }
  return {
    ok: true,
    value: {
      architecture: MAGPIE_PRESCRIBED_BUILD.architecture,
      family: parsedData.details.family,
      quantizationLevel: parsedData.details.quantization_level,
      runner: parsedData.details.runner,
      capabilities: [...parsedData.capabilities],
      thinkingDefault: parsedData.thinking.default,
      configuredContextLength: MAGPIE_MODEL.contextWindow,
    },
  };
}

/** Validates a `POST /api/show` payload against Magpie's prescribed build. */
export function decodeConfigurationPayload(
  payload: unknown,
): OllamaResult<ConfigurationObservation> {
  const operation = "POST /api/show";
  const envelope = _parseEnvelopeRecord({ payload, operation });
  if (!envelope.ok) {
    return envelope;
  }
  if (hasRemoteIndicator(envelope.value)) {
    return _buildMetadataFailure({
      operation,
      field: "remote",
      detail: "prescribed model must not expose remote indicators.",
    });
  }
  const identityError = _validateOptionalIdentity({
    record: envelope.value,
    operation,
  });
  if (identityError !== undefined) {
    return identityError;
  }
  const runnerResult = _validateReportedRunner({
    record: envelope.value,
    operation,
  });
  if (!runnerResult.ok) {
    return runnerResult;
  }
  const parsed = SHOW_PAYLOAD_SCHEMA.safeParse(envelope.value);
  if (!parsed.success) {
    return _buildMetadataFailure({
      operation,
      field: "show metadata",
      detail:
        "missing or incompatible details, capabilities, thinking, or parameters.",
      cause: parsed.error,
    });
  }
  return _validateShowSemantics(parsed.data);
}

type CreateResidentTargetOptions = {
  name: string;
  digest: string;
  row: Readonly<z.infer<typeof RESIDENT_TARGET_SCHEMA>>;
  expiresAtMs: number;
  isIndefiniteLease: boolean;
  runner: string | undefined;
};

/** Builds a `ResidentTargetObservation` from parsed resident target fields. */
function _createResidentTarget(
  options: Readonly<CreateResidentTargetOptions>,
): ResidentTargetObservation {
  const sizeVram = options.row.size_vram === 0 ? 0 : options.row.size_vram;
  const target: ResidentTargetObservation = {
    name: options.name,
    digest: options.digest,
    size: options.row.size,
    sizeVram,
    contextLength: options.row.context_length,
    expiresAtMs: options.expiresAtMs,
    isIndefiniteLease: options.isIndefiniteLease,
  };
  if (options.runner !== undefined) {
    target.runner = options.runner;
  }
  return target;
}

/** Decodes a single matched target resident row from `GET /api/ps`. */
function _decodeResidentTarget(
  options: Readonly<{ name: string; digest: string; row: unknown }>,
): OllamaResult<ResidentTargetObservation> {
  const operation = "GET /api/ps";
  const parsedRow = RESIDENT_TARGET_SCHEMA.safeParse(options.row);
  if (!parsedRow.success) {
    return _buildMetadataFailure({
      operation,
      field: "resident target",
      detail:
        "expected positive safe integer size/context_length, non-negative size_vram, and timezone-qualified expires_at.",
      cause: parsedRow.error,
    });
  }
  const runnerResult = _validateReportedRunner({
    record: parsedRow.data,
    operation,
  });
  if (!runnerResult.ok) {
    return runnerResult;
  }
  const expiresAtMs = _parseValidatedTimestampMs(parsedRow.data.expires_at);
  if (expiresAtMs === undefined) {
    return _buildMetadataFailure({
      operation,
      field: "expires_at",
      detail: "expected a finite timezone-qualified ISO-8601 timestamp.",
    });
  }
  return {
    ok: true,
    value: _createResidentTarget({
      name: options.name,
      digest: options.digest,
      row: parsedRow.data,
      expiresAtMs,
      isIndefiniteLease: isIndefiniteLeaseTimestamp(parsedRow.data.expires_at),
      runner: runnerResult.value,
    }),
  };
}

/** Validates `GET /api/ps` without performing lease-time comparisons. */
export function decodeResidentsPayload(
  payload: unknown,
): OllamaResult<ResidentsObservation> {
  const selected = _selectModelsEnvelope({ payload, operation: "GET /api/ps" });
  if (!selected.ok) {
    return selected;
  }
  const foreignIdentities = _sortForeignIdentities(selected.value.others);
  if (selected.value.status === "absent") {
    return {
      ok: true,
      value: {
        target: undefined,
        foreignCount: foreignIdentities.length,
        foreignIdentities,
      },
    };
  }
  const targetResult = _decodeResidentTarget(selected.value.target);
  if (!targetResult.ok) {
    return targetResult;
  }
  return {
    ok: true,
    value: {
      target: targetResult.value,
      foreignCount: foreignIdentities.length,
      foreignIdentities,
    },
  };
}

/** Validates identity, runner, and absence of generated output on acquire. */
function _validateAcquireDetails(
  options: Readonly<{
    record: Readonly<Record<string, unknown>>;
    model: string;
  }>,
): OllamaResult<AcquireObservation> {
  const operation = "POST /api/generate";
  const identityError = _validateOptionalIdentity({
    record: options.record,
    operation,
  });
  if (identityError !== undefined) {
    return identityError;
  }
  const runnerResult = _validateReportedRunner({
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

/** Validates a `POST /api/generate` preload/renewal completion payload. */
export function decodeAcquirePayload(
  payload: unknown,
): OllamaResult<AcquireObservation> {
  const operation = "POST /api/generate";
  const envelope = _parseEnvelopeRecord({ payload, operation });
  if (!envelope.ok) {
    return envelope;
  }
  if (hasRemoteIndicator(envelope.value)) {
    return _buildMetadataFailure({
      operation,
      field: "remote",
      detail: "preload response must not expose remote indicators.",
    });
  }
  const parsed = ACQUIRE_PAYLOAD_SCHEMA.safeParse(envelope.value);
  if (!parsed.success) {
    return _buildMetadataFailure({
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
