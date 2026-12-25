import { isAbsolute } from "node:path";
import { z } from "zod";
import type { StopReason } from "../../guards/bindGuards/bindGuards.types.ts";
import { SHA256_HEX_SCHEMA } from "../../planning/store/storeSchemaHelpers.ts";
import { RECORD_ID_PATTERN } from "../../privateRecords/privateRecords.constants.ts";
import { STEP_OUTCOME_SCHEMA } from "../records/deliverySchemas.ts";
import { BUILD_NONCE_PATTERN } from "./buildChildArgvHelpers.ts";
import type { BuildStatus } from "./buildChild.types.ts";

/** Dedicated RPC `ctx.ui.setStatus` key emitted by a build child. */
export const MAGPIE_BUILD_STATUS_KEY = "magpie-build" as const;

/** Command that runs a build step's checks without a model request. */
export const MAGPIE_BUILD_MEASURE_COMMAND = "magpie-build-measure" as const;

const _MAX_REASON_CHARACTERS = 1_024;

const _GUARD_STOP_SCHEMA = z.enum([
  "wall-time",
  "turn-limit",
  "unchanged-turns",
  "tool-repetition",
  "assistant-repetition",
] as const satisfies readonly StopReason[]);

const _SHARED_FIELDS = {
  buildId: z.string().regex(RECORD_ID_PATTERN),
  nonce: z.string().regex(BUILD_NONCE_PATTERN),
  cwd: z.string().refine((value) => {
    return !value.includes("\0") && isAbsolute(value);
  }),
};

const _BUILD_STATUS_SCHEMA: z.ZodType<BuildStatus> = z.discriminatedUnion(
  "phase",
  [
    z.strictObject({ phase: z.literal("ready"), ..._SHARED_FIELDS }),
    z.strictObject({
      phase: z.literal("snapshot"),
      ..._SHARED_FIELDS,
      stepNumber: z.int().positive(),
      guardRunId: z.string().regex(RECORD_ID_PATTERN),
    }),
    z.strictObject({
      phase: z.literal("settled"),
      ..._SHARED_FIELDS,
      stepNumber: z.int().positive(),
      outcome: STEP_OUTCOME_SCHEMA,
      guardStop: _GUARD_STOP_SCHEMA.optional(),
      guardRunId: z.string().regex(RECORD_ID_PATTERN).optional(),
      ledgerSha256: SHA256_HEX_SCHEMA.optional(),
      reason: z.string().min(1).max(_MAX_REASON_CHARACTERS).optional(),
    }),
  ],
);

/** Validates and serializes one `magpie-build` status to JSON. */
export function formatBuildStatusText(status: Readonly<BuildStatus>): string {
  return JSON.stringify(_BUILD_STATUS_SCHEMA.parse(status));
}

/** Parses one `magpie-build` status, or returns `undefined` if it is invalid. */
export function parseBuildStatusText(
  rawText: unknown,
): BuildStatus | undefined {
  if (typeof rawText !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    const result = _BUILD_STATUS_SCHEMA.safeParse(parsed);
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
