import { z } from "zod";
import {
  buildMetadataFailure,
  ISO_OFFSET_DATETIME_SCHEMA,
  isIndefiniteLeaseTimestamp,
  NONNEGATIVE_SAFE_INT_SCHEMA,
  parseValidatedTimestampMs,
  POSITIVE_SAFE_INT_SCHEMA,
  RECORD_SCHEMA,
  selectModelsEnvelope,
  sortForeignIdentities,
  validateReportedRunner,
} from "./metadataValidationHelpers.ts";
import type {
  OllamaResult,
  ResidentsObservation,
  ResidentTargetObservation,
} from "./ollamaMetadata.types.ts";

const RESIDENT_TARGET_SCHEMA = z.looseObject({
  size: POSITIVE_SAFE_INT_SCHEMA,
  size_vram: NONNEGATIVE_SAFE_INT_SCHEMA,
  context_length: POSITIVE_SAFE_INT_SCHEMA,
  expires_at: ISO_OFFSET_DATETIME_SCHEMA,
  details: RECORD_SCHEMA.optional(),
});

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
  return {
    name: options.name,
    digest: options.digest,
    size: options.row.size,
    sizeVram,
    contextLength: options.row.context_length,
    expiresAtMs: options.expiresAtMs,
    isIndefiniteLease: options.isIndefiniteLease,
    ...(options.runner !== undefined ? { runner: options.runner } : {}),
  };
}

/** Decodes a single matched target resident row from `GET /api/ps`. */
function _decodeResidentTarget(
  options: Readonly<{ name: string; digest: string; row: unknown }>,
): OllamaResult<ResidentTargetObservation> {
  const operation = "GET /api/ps";
  const parsedRow = RESIDENT_TARGET_SCHEMA.safeParse(options.row);
  if (!parsedRow.success) {
    return buildMetadataFailure({
      operation,
      field: "resident target",
      detail:
        "expected positive safe integer size/context_length, non-negative size_vram, and timezone-qualified expires_at.",
      cause: parsedRow.error,
    });
  }
  const runnerResult = validateReportedRunner({
    record: parsedRow.data,
    operation,
  });
  if (!runnerResult.ok) {
    return runnerResult;
  }
  const expiresAtMs = parseValidatedTimestampMs(parsedRow.data.expires_at);
  if (expiresAtMs === undefined) {
    return buildMetadataFailure({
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
  const selected = selectModelsEnvelope({ payload, operation: "GET /api/ps" });
  if (!selected.ok) {
    return selected;
  }
  const foreignIdentities = sortForeignIdentities(selected.value.others);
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
