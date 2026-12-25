import { z } from "zod";
import { formatZodIssue } from "../../planning/records/formatZodIssue.ts";
import { parseStrictJsonObject } from "../../planning/sharedHelpers/jsonObjectHelpers.ts";
import type { FindingRecord } from "../records/delivery.types.ts";
import {
  FINDING_RECORD_SCHEMA,
  MAX_ROUND_FINDINGS,
} from "../records/deliverySchemas.ts";

/** A finding as the reviewer wrote it, before Magpie numbered or checked it. */
export type RawFinding = Omit<
  FindingRecord,
  "id" | "checkId" | "status" | "reason"
>;

const _REVIEW_RESPONSE_SCHEMA = z.strictObject({
  version: z.literal(1),
  findings: z
    .array(
      FINDING_RECORD_SCHEMA.omit({
        id: true,
        checkId: true,
        status: true,
        reason: true,
      }),
    )
    .max(MAX_ROUND_FINDINGS),
});

const _LABEL = "review response";

/** Parses the answer as JSON, and names it in every error. */
function _parseJson(text: string): Record<string, unknown> {
  try {
    return parseStrictJsonObject({
      text,
      label: _LABEL,
      rejectForbiddenKeys: true,
    });
  } catch (error: unknown) {
    const detail = error instanceof Error ? error.message : String(error);
    const prefix = `Invalid ${_LABEL}: `;
    throw new Error(detail.startsWith(prefix) ? detail : `${prefix}${detail}`, {
      cause: error,
    });
  }
}

/**
 * Parses a reviewer's whole answer, which must be one strict JSON object.
 *
 * It checks only the form. Whether a criterion exists, a citation is real, or a
 * command is allowed needs more than the text.
 */
export function parseReviewResponse(text: string): { findings: RawFinding[] } {
  const parsed = _REVIEW_RESPONSE_SCHEMA.safeParse(_parseJson(text));
  if (!parsed.success) {
    throw new Error(
      `Invalid ${_LABEL}: ${formatZodIssue(parsed.error.issues[0])}`,
    );
  }
  return { findings: parsed.data.findings };
}
