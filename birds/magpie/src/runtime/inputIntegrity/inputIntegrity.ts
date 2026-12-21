import type {
  FinishAccountingOptions,
  InputAccounting,
  InputIntegrityKind,
  InputIntegrityResult,
  ProviderUsageCounts,
  TruncatedInputIntegrity,
  UnverifiedInputIntegrity,
  ValidatedInputPayload,
  VerifiedInputIntegrity,
  VerifyCountsOptions,
} from "./inputIntegrity.types.ts";
import {
  INPUT_INTEGRITY_THRESHOLDS,
  countUnicodeCodePoints,
  createInitialRawStreamState,
  finishAccountingSnapshot,
  nextRawStreamState,
  parseInputPayload,
  reconcileInputCounts,
} from "./inputIntegrityHelpers.ts";

export { INPUT_INTEGRITY_THRESHOLDS, parseInputPayload };

export type {
  InputAccounting,
  InputIntegrityKind,
  InputIntegrityResult,
  ProviderUsageCounts,
  TruncatedInputIntegrity,
  UnverifiedInputIntegrity,
  ValidatedInputPayload,
  VerifiedInputIntegrity,
  VerifyCountsOptions,
};

/**
 * Estimates local input tokens from a prepared provider request payload.
 *
 * Counts compact JSON Unicode code points for `{ messages, tools }` divided by
 * four and rounded up, throwing a sanitized `Error` on invalid input.
 */
export function estimateInput(payload: unknown): number {
  const validated = parseInputPayload(payload);
  let compactJson: string;
  try {
    compactJson = JSON.stringify({
      messages: validated.messages,
      tools: validated.tools,
    });
  } catch (error: unknown) {
    throw new Error(
      "Failed to serialize provider request payload for input estimation.",
      { cause: error },
    );
  }
  const codePointCount = countUnicodeCodePoints(compactJson);
  return Math.ceil(codePointCount / INPUT_INTEGRITY_THRESHOLDS.charsPerToken);
}

/**
 * Reconciles a local input estimate against raw `usage.prompt_tokens` and pi's
 * final `usage` counters (`input`, `cacheRead`, `cacheWrite`).
 */
export function verifyCounts(
  options: Readonly<VerifyCountsOptions>,
): InputIntegrityResult {
  return reconcileInputCounts(options);
}

/**
 * Creates a stateful per-request input integrity tracker retaining only
 * numeric counts and validity flags.
 */
export function createAccounting(): InputAccounting {
  let currentEstimate: number | undefined;
  let rawState = createInitialRawStreamState();

  return {
    begin: (payload: unknown): number => {
      currentEstimate = undefined;
      rawState = createInitialRawStreamState();
      const estimate = estimateInput(payload);
      currentEstimate = estimate;
      return estimate;
    },
    resetAttempt: (): void => {
      rawState = createInitialRawStreamState();
    },
    observe: (data: unknown): void => {
      rawState = nextRawStreamState({ current: rawState, data });
    },
    finish: (usage: unknown): InputIntegrityResult => {
      const snapshot: FinishAccountingOptions = {
        estimate: currentEstimate,
        raw: rawState.promptTokens,
        rawStatus: rawState.status,
        usage,
      };
      try {
        return finishAccountingSnapshot(snapshot);
      } finally {
        currentEstimate = undefined;
        rawState = createInitialRawStreamState();
      }
    },
    clear: (): void => {
      currentEstimate = undefined;
      rawState = createInitialRawStreamState();
    },
  };
}
