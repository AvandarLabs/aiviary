import { isAbsolute } from "node:path";
import { z } from "zod";
import { PLAN_RUN_ID_PATTERN } from "../records/recordsPathHelpers.ts";
import {
  PLANNING_STATUS_VERSION,
  type PlanningStatusPayload,
} from "./readPolicy.types.ts";
import { PLAN_CORRELATION_PATTERN } from "./readPolicyArgvHelpers.ts";

/** Dedicated RPC `ctx.ui.setStatus` key emitted by Magpie planning mode. */
export const MAGPIE_PLAN_STATUS_KEY = "magpie-plan" as const;

const _PLANNING_STATUS_SCHEMA = z
  .strictObject({
    version: z.literal(PLANNING_STATUS_VERSION),
    phase: z.enum(["ready", "settled"]),
    runId: z.string().regex(PLAN_RUN_ID_PATTERN),
    correlation: z.string().regex(PLAN_CORRELATION_PATTERN),
    cwd: z
      .string()
      .min(1)
      .refine((value) => {
        return !value.includes("\0") && isAbsolute(value);
      }),
    promptOrdinal: z.number().int().nonnegative().safe(),
  })
  .superRefine((payload, validationContext) => {
    if (payload.phase === "ready" && payload.promptOrdinal !== 0) {
      validationContext.addIssue({
        code: "custom",
        message: "Ready status must carry promptOrdinal 0.",
      });
    }
    if (payload.phase === "settled" && payload.promptOrdinal < 1) {
      validationContext.addIssue({
        code: "custom",
        message: "Settled status must carry promptOrdinal >= 1.",
      });
    }
  });

/** Validates and serializes one `magpie-plan` RPC status payload to JSON. */
export function formatPlanningStatusText(
  payload: Readonly<PlanningStatusPayload>,
): string {
  const validated = _PLANNING_STATUS_SCHEMA.parse(payload);
  return JSON.stringify(validated);
}

/** Parses and strictly validates one serialized `magpie-plan` status string. */
export function parsePlanningStatusText(
  rawText: unknown,
): PlanningStatusPayload | undefined {
  if (typeof rawText !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(rawText);
    const result = _PLANNING_STATUS_SCHEMA.safeParse(parsed);
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
