import { z } from "zod";
import type { TimeoutBudgetOptions } from "../shell.types.ts";

/** Default bash execution timeout in seconds when the caller omits one. */
export const DEFAULT_SHELL_TIMEOUT_SECONDS = 120;

/** Maximum bash execution timeout in seconds allowed for a single command. */
export const MAX_SHELL_TIMEOUT_SECONDS = 600;

const _TIMEOUT_BUDGET_OPTIONS_SCHEMA = z.object({
  requested: z.number().finite().positive().optional(),
  remainingMs: z.number().finite().positive(),
});

/**
 * Computes the effective bash timeout in seconds bounded by the default,
 * hard cap, and remaining wall time, or `undefined` when inputs are invalid
 * or wall time is exhausted.
 *
 * Called by `evaluateToolCall` before admitting a bash command.
 */
export function makeTimeoutSecondsFromBudget(
  options: Readonly<TimeoutBudgetOptions>,
): number | undefined {
  const parsedOptions = _TIMEOUT_BUDGET_OPTIONS_SCHEMA.safeParse(options);
  if (!parsedOptions.success) {
    return undefined;
  }
  const requestedSeconds =
    parsedOptions.data.requested ?? DEFAULT_SHELL_TIMEOUT_SECONDS;
  const remainingSeconds = parsedOptions.data.remainingMs / 1_000;
  const effectiveSeconds = Math.min(
    requestedSeconds,
    MAX_SHELL_TIMEOUT_SECONDS,
    remainingSeconds,
  );
  return Number.isFinite(effectiveSeconds) && effectiveSeconds > 0
    ? effectiveSeconds
    : undefined;
}
