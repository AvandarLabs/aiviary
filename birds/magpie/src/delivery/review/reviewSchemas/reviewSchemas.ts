import { z } from "zod";
import { formatZodIssue } from "../../../planning/records/formatZodIssue.ts";
import { parseStrictJsonObject } from "../../../planning/sharedHelpers/jsonObjectHelpers.ts";
import {
  MAX_ROUND_FINDINGS,
  RAW_FINDING_SCHEMA,
} from "../../records/roundRecordSchemas.ts";

/** A finding as the reviewer wrote it, before Magpie numbered or checked it. */
export type RawFinding = z.infer<typeof RAW_FINDING_SCHEMA>;

const _REVIEW_RESPONSE_SCHEMA = z.strictObject({
  version: z.literal(1),
  findings: z.array(RAW_FINDING_SCHEMA).max(MAX_ROUND_FINDINGS),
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
 * A finding may still hold a bad citation or command, which is a problem of
 * that finding alone. Whether a criterion exists needs more than the text.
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
