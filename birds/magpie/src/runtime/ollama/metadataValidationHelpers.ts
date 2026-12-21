import { z } from "zod";
import {
  isTargetName,
  MAGPIE_MODEL,
  MAGPIE_PRESCRIBED_BUILD,
  normalizeDigest,
  selectTarget,
} from "../../model/prescription/prescription.ts";
import type {
  ForeignResidentIdentity,
  MetadataFailureOptions,
  ModelListSelection,
  OllamaFailureResult,
  OllamaResult,
} from "./ollamaMetadata.types.ts";

/** Epoch milliseconds for Go's exact zero-time indefinite lease sentinel. */
export const INDEFINITE_EXPIRES_AT_MS = Date.parse("0001-01-01T00:00:00Z");

const NONZERO_ISO_FRACTION_PATTERN = /\.\d*[1-9]\d*(?:[Zz]|[+-])/;

/** Shared Zod schema validating a plain string-keyed JSON record. */
export const RECORD_SCHEMA = z.record(z.string(), z.unknown());

/** Shared Zod schema validating a positive safe integer. */
export const POSITIVE_SAFE_INT_SCHEMA = z.int().positive();

/** Shared Zod schema validating a non-negative safe integer. */
export const NONNEGATIVE_SAFE_INT_SCHEMA = z.int().nonnegative();

/** Shared Zod schema validating timezone-qualified ISO-8601 timestamps. */
export const ISO_OFFSET_DATETIME_SCHEMA = z.iso.datetime({ offset: true });

const MODELS_ENVELOPE_SCHEMA = z.looseObject({
  models: z.array(z.unknown()),
});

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
    return buildMetadataFailure({
      operation: options.operation,
      field: options.field,
      detail: `expected ${MAGPIE_MODEL.id}.`,
    });
  }
  return undefined;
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

/** Builds a metadata/schema failure without echoing arbitrary server text. */
export function buildMetadataFailure(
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
export function buildDigestMismatchFailure(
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
export function buildMissingTagFailure(): OllamaFailureResult {
  return {
    ok: false,
    failure: {
      available: false,
      message: `Ollama at ${MAGPIE_MODEL.origin} does not have ${MAGPIE_MODEL.id} installed.`,
      fix: `Create a Modelfile from the approved local base with separate lines \`FROM inkling-2-mini\` and \`PARAMETER num_ctx ${MAGPIE_MODEL.contextWindow}\`, run \`ollama create ${MAGPIE_MODEL.id} -f Modelfile\`, verify digest ${MAGPIE_MODEL.digest}, and retry Magpie.`,
    },
  };
}

/** Validates the top-level JSON record and rejects HTTP 200 error envelopes. */
export function parseEnvelopeRecord(
  options: Readonly<{
    payload: unknown;
    operation: string;
  }>,
): OllamaResult<Record<string, unknown>> {
  const parsed = RECORD_SCHEMA.safeParse(options.payload);
  if (!parsed.success) {
    return buildMetadataFailure({
      operation: options.operation,
      field: "body",
      detail: "expected a JSON object.",
      cause: parsed.error,
    });
  }
  if (parsed.data["error"] !== undefined) {
    return buildMetadataFailure({
      operation: options.operation,
      field: "error",
      detail: "server reported an error payload.",
      cause: parsed.data["error"],
    });
  }
  return { ok: true, value: parsed.data };
}

/** Parses a Zod-validated ISO-8601 timestamp into finite epoch milliseconds. */
export function parseValidatedTimestampMs(
  timestamp: string,
): number | undefined {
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
  if (parseValidatedTimestampMs(rawTimestamp) !== INDEFINITE_EXPIRES_AT_MS) {
    return false;
  }
  return !NONZERO_ISO_FRACTION_PATTERN.test(rawTimestamp);
}

/** Parses an ISO-8601 timestamp with timezone offset to finite epoch ms. */
export function parseIsoTimestampMs(rawTimestamp: string): number | undefined {
  if (!ISO_OFFSET_DATETIME_SCHEMA.safeParse(rawTimestamp).success) {
    return undefined;
  }
  return parseValidatedTimestampMs(rawTimestamp);
}

/** Validates optional identity fields (`name`, `model`, `digest`). */
export function validateOptionalIdentity(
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
    return buildMetadataFailure({
      operation,
      field: "digest",
      detail: "expected a 64-hex SHA-256 digest.",
    });
  }
  return normalized === MAGPIE_MODEL.digest
    ? undefined
    : buildDigestMismatchFailure({ operation, observedDigest: normalized });
}

/** Validates any reported top-level or `details.runner` field against MLX. */
export function validateReportedRunner(
  options: Readonly<{
    record: Readonly<Record<string, unknown>>;
    operation: string;
  }>,
): OllamaResult<string | undefined> {
  const { record, operation } = options;
  const topRunner = record["runner"];
  if (topRunner !== undefined && topRunner !== MAGPIE_PRESCRIBED_BUILD.runner) {
    return buildMetadataFailure({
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
    return buildMetadataFailure({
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
    return buildMetadataFailure({
      operation,
      field: "details.runner",
      detail: `expected ${MAGPIE_PRESCRIBED_BUILD.runner}.`,
    });
  }
  return { ok: true, value: detailsRunner ?? topRunner };
}

/** Returns a deterministically sorted list of foreign resident identities. */
export function sortForeignIdentities(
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
export function selectModelsEnvelope(
  options: Readonly<{
    payload: unknown;
    operation: string;
  }>,
): OllamaResult<ModelListSelection> {
  const { payload, operation } = options;
  const envelope = parseEnvelopeRecord({ payload, operation });
  if (!envelope.ok) {
    return envelope;
  }
  const parsedEnvelope = MODELS_ENVELOPE_SCHEMA.safeParse(envelope.value);
  if (!parsedEnvelope.success) {
    return buildMetadataFailure({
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
    return buildDigestMismatchFailure({
      operation,
      observedDigest: selected.observedDigest,
    });
  }
  return buildMetadataFailure({
    operation,
    field: "models",
    detail: selected.reason,
  });
}
