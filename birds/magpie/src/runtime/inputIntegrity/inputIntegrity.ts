import { z } from "zod";

/** Fixed estimation and truncation thresholds for Magpie input integrity. */
export const INPUT_INTEGRITY_THRESHOLDS = Object.freeze({
  charsPerToken: 4,
  minShortfallFloor: 2048,
  relativeShortfallRatio: 0.3,
} as const);

const POSITIVE_SAFE_INT_SCHEMA = z.int().positive();
const NONNEGATIVE_SAFE_INT_SCHEMA = z.int().nonnegative();
const PAYLOAD_SCHEMA = z.looseObject({
  messages: z.array(z.unknown()),
  tools: z.array(z.unknown()).optional(),
});
const USAGE_SCHEMA = z.looseObject({
  input: NONNEGATIVE_SAFE_INT_SCHEMA,
  cacheRead: NONNEGATIVE_SAFE_INT_SCHEMA,
  cacheWrite: NONNEGATIVE_SAFE_INT_SCHEMA,
});
const RAW_USAGE_SCHEMA = z.looseObject({
  prompt_tokens: NONNEGATIVE_SAFE_INT_SCHEMA,
});

/** Outcome kind for Magpie's per-request input integrity reconciliation. */
export type InputIntegrityKind =
  | "verified"
  | "possible input truncation"
  | "input unverified";

/** Reconciled pi usage counters consumed by input integrity checks. */
export type ProviderUsageCounts = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
};

/** Inputs to `verifyCounts`, validated independently at runtime. */
export type VerifyCountsOptions = {
  estimate: unknown;
  raw: unknown;
  usage: unknown;
};

/** Verified per-request input reconciliation result. */
export type VerifiedInputIntegrity = {
  kind: "verified";
  estimate: number;
  raw: number;
  reported: number;
  shortfall: number;
  threshold: number;
};

/** Conservative truncation suspicion when shortfall meets threshold. */
export type TruncatedInputIntegrity = {
  kind: "possible input truncation";
  estimate: number;
  raw: number;
  reported: number;
  shortfall: number;
  threshold: number;
  reason: string;
};

/** Unverified result when counts are missing, malformed, or conflicting. */
export type UnverifiedInputIntegrity = {
  kind: "input unverified";
  estimate: number | undefined;
  raw: number | undefined;
  reported: number | undefined;
  shortfall: number | undefined;
  threshold: number | undefined;
  reason: string;
};

/** Discriminated result of per-request input integrity verification. */
export type InputIntegrityResult =
  | VerifiedInputIntegrity
  | TruncatedInputIntegrity
  | UnverifiedInputIntegrity;

/** Per-request input estimation and raw stream usage tracker. */
export type InputAccounting = {
  /** Clears prior counts and estimates input tokens for a prepared request. */
  begin: (payload: unknown) => number;
  /** Clears raw stream response state for a retry while keeping estimate. */
  resetAttempt: () => void;
  /** Tracks raw top-level `usage.prompt_tokens` from a parsed stream chunk. */
  observe: (data: unknown) => void;
  /** Reconciles the pending request against pi usage and clears state. */
  finish: (usage: unknown) => InputIntegrityResult;
  /** Clears all pending request and raw stream counts without a verdict. */
  clear: () => void;
};

type RawStreamStatus = "absent" | "observed" | "malformed" | "contradictory";

type RawStreamState = {
  promptTokens: number | undefined;
  status: RawStreamStatus;
};

type ReportedUsageParseResult =
  | { status: "ok"; reported: number }
  | { status: "overflow" }
  | { status: "invalid" };

type UnverifiedBuildOptions = {
  estimate: number | undefined;
  raw: number | undefined;
  reported: number | undefined;
  threshold: number | undefined;
  reason: string;
};

type ParsedVerificationCounts = {
  estimate: number | undefined;
  threshold: number | undefined;
  raw: number | undefined;
  usageResult: ReportedUsageParseResult;
};

type ReconcileCountsOptions = {
  estimate: number;
  threshold: number;
  raw: number;
  reported: number;
};

type FinishAccountingOptions = {
  estimate: number | undefined;
  raw: number | undefined;
  rawStatus: RawStreamStatus;
  usage: unknown;
};

/** Normalizes `-0` to `0` while returning all other numbers unchanged. */
function _normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

/** Returns true when `value` is a non-null, non-array object record. */
function _isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Creates a clean initial raw stream tracking state. */
function _createInitialRawStreamState(): RawStreamState {
  return { promptTokens: undefined, status: "absent" };
}

/** Computes the conservative shortfall threshold for a validated estimate. */
function _computeShortfallThreshold(estimate: number): number {
  return Math.max(
    INPUT_INTEGRITY_THRESHOLDS.minShortfallFloor,
    Math.ceil(estimate * INPUT_INTEGRITY_THRESHOLDS.relativeShortfallRatio),
  );
}

/** Parses a nonnegative safe integer and normalizes `-0` to `0`. */
function _parseNonNegativeSafeInt(value: unknown): number | undefined {
  const parsed = NONNEGATIVE_SAFE_INT_SCHEMA.safeParse(value);
  return parsed.success ? _normalizeZero(parsed.data) : undefined;
}

/** Parses a positive safe integer or returns `undefined`. */
function _parsePositiveSafeInt(value: unknown): number | undefined {
  const parsed = POSITIVE_SAFE_INT_SCHEMA.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** Validates pi usage counters independently and reconstructs server input. */
function _parseReportedUsage(usage: unknown): ReportedUsageParseResult {
  const parsed = USAGE_SCHEMA.safeParse(usage);
  if (!parsed.success) {
    return { status: "invalid" };
  }
  const input = _normalizeZero(parsed.data.input);
  const cacheRead = _normalizeZero(parsed.data.cacheRead);
  const cacheWrite = _normalizeZero(parsed.data.cacheWrite);
  const partialSum = input + cacheRead;
  const reported = partialSum + cacheWrite;
  if (!Number.isSafeInteger(partialSum) || !Number.isSafeInteger(reported)) {
    return { status: "overflow" };
  }
  return { status: "ok", reported: _normalizeZero(reported) };
}

/** Builds a mutable `"input unverified"` result preserving known counts. */
function _buildUnverifiedResult(
  options: Readonly<UnverifiedBuildOptions>,
): UnverifiedInputIntegrity {
  return {
    kind: "input unverified",
    estimate: options.estimate,
    raw: options.raw,
    reported: options.reported,
    shortfall: undefined,
    threshold: options.threshold,
    reason: options.reason,
  };
}

/** Parses all verification inputs independently without mutating callers. */
function _parseVerificationCounts(
  options: Readonly<VerifyCountsOptions>,
): ParsedVerificationCounts {
  const estimate = _parsePositiveSafeInt(options.estimate);
  return {
    estimate,
    threshold:
      estimate === undefined ? undefined : _computeShortfallThreshold(estimate),
    raw: _parseNonNegativeSafeInt(options.raw),
    usageResult: _parseReportedUsage(options.usage),
  };
}

/** Classifies validated numeric counts using Magpie's shortfall rule. */
function _reconcileValidatedCounts(
  options: Readonly<ReconcileCountsOptions>,
): InputIntegrityResult {
  const { estimate, threshold, raw, reported } = options;
  const shortfall = estimate - reported;
  if (!Number.isSafeInteger(reported) || reported <= 0 || raw !== reported) {
    return _buildUnverifiedResult({
      estimate,
      raw,
      reported,
      threshold,
      reason:
        reported <= 0
          ? "Provider reported zero input tokens."
          : "Raw stream prompt_tokens does not match reconstructed provider usage.",
    });
  }
  if (shortfall >= threshold) {
    return {
      kind: "possible input truncation",
      estimate,
      raw,
      reported,
      shortfall,
      threshold,
      reason: `Provider input shortfall (${shortfall}) reached truncation threshold (${threshold}).`,
    };
  }
  return {
    kind: "verified",
    estimate,
    raw,
    reported,
    shortfall,
    threshold,
  };
}

/** Extracts non-null choice-level `usage` fields from a stream chunk. */
function _collectChoiceUsages(
  record: Readonly<Record<string, unknown>>,
): unknown[] {
  const choices = record["choices"];
  if (!Array.isArray(choices)) {
    return [];
  }
  const usages: unknown[] = [];
  choices.forEach((choice) => {
    if (
      _isRecord(choice) &&
      Object.hasOwn(choice, "usage") &&
      choice["usage"] !== undefined &&
      choice["usage"] !== null
    ) {
      usages.push(choice["usage"]);
    }
  });
  return usages;
}

/** Parses raw `usage.prompt_tokens` from an untrusted usage object. */
function _parseRawPromptTokens(usage: unknown): number | undefined {
  const parsed = RAW_USAGE_SCHEMA.safeParse(usage);
  return parsed.success ? _normalizeZero(parsed.data.prompt_tokens) : undefined;
}

/** Computes the next raw stream state from one parsed provider stream chunk. */
function _nextRawStreamState(
  options: Readonly<{ current: Readonly<RawStreamState>; data: unknown }>,
): RawStreamState {
  const { current, data } = options;
  if (!_isRecord(data)) {
    return { promptTokens: undefined, status: "malformed" };
  }
  const hasTopLevelUsage =
    Object.hasOwn(data, "usage") &&
    data["usage"] !== undefined &&
    data["usage"] !== null;
  const choiceUsages = _collectChoiceUsages(data);
  if (!hasTopLevelUsage && choiceUsages.length === 0) {
    return { promptTokens: current.promptTokens, status: current.status };
  }
  if (!hasTopLevelUsage) {
    return { promptTokens: undefined, status: "contradictory" };
  }
  const topLevelPromptTokens = _parseRawPromptTokens(data["usage"]);
  if (topLevelPromptTokens === undefined) {
    return { promptTokens: undefined, status: "malformed" };
  }
  const hasContradictoryChoice = choiceUsages.some((choiceUsage) => {
    return _parseRawPromptTokens(choiceUsage) !== topLevelPromptTokens;
  });
  if (hasContradictoryChoice) {
    return { promptTokens: undefined, status: "contradictory" };
  }
  if (current.status === "malformed" || current.status === "contradictory") {
    return { promptTokens: undefined, status: current.status };
  }
  return { promptTokens: topLevelPromptTokens, status: "observed" };
}

/** Reconciles accounting state against pi usage, preserving known counts. */
function _finishAccounting(
  options: Readonly<FinishAccountingOptions>,
): InputIntegrityResult {
  if (
    options.rawStatus === "malformed" ||
    options.rawStatus === "contradictory"
  ) {
    const estimate = _parsePositiveSafeInt(options.estimate);
    const threshold =
      estimate === undefined ? undefined : _computeShortfallThreshold(estimate);
    const usageResult = _parseReportedUsage(options.usage);
    const reported =
      usageResult.status === "ok" ? usageResult.reported : undefined;
    return _buildUnverifiedResult({
      estimate,
      raw: undefined,
      reported,
      threshold,
      reason:
        options.rawStatus === "malformed"
          ? "Malformed raw stream usage frame."
          : "Contradictory raw stream usage source.",
    });
  }
  return verifyCounts({
    estimate: options.estimate,
    raw: options.rawStatus === "observed" ? options.raw : undefined,
    usage: options.usage,
  });
}

/** Counts Unicode code points in `text` without allocating an array. */
function _countUnicodeCodePoints(text: string): number {
  let codePointCount = 0;
  let index = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index);
    index += codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
    codePointCount += 1;
  }
  return codePointCount;
}

/**
 * Estimates local input tokens from a prepared provider request payload.
 *
 * Validates `messages` (required array) and `tools` (optional array), then
 * counts compact JSON Unicode code points for `{ messages, tools }` divided by
 * four and rounded up. Throws a sanitized `Error` without echoing payload text
 * when the payload is malformed or non-serializable.
 */
export function estimateInput(payload: unknown): number {
  const parsed = PAYLOAD_SCHEMA.safeParse(payload);
  if (!parsed.success) {
    throw new Error(
      "Invalid provider request payload: expected messages array and optional tools array.",
    );
  }
  let compactJson: string;
  try {
    compactJson = JSON.stringify({
      messages: parsed.data.messages,
      tools: parsed.data.tools,
    });
  } catch (error: unknown) {
    throw new Error(
      "Failed to serialize provider request payload for input estimation.",
      { cause: error },
    );
  }
  const codePointCount = _countUnicodeCodePoints(compactJson);
  return Math.ceil(codePointCount / INPUT_INTEGRITY_THRESHOLDS.charsPerToken);
}

/** Describes the first numeric validation error in `parsed`. */
function _describeInvalidInput(
  parsed: Readonly<ParsedVerificationCounts>,
): string {
  if (parsed.estimate === undefined || parsed.threshold === undefined) {
    return "Missing or invalid local input token estimate.";
  }
  if (parsed.raw === undefined) {
    return "Missing or invalid raw stream prompt_tokens.";
  }
  if (parsed.usageResult.status === "overflow") {
    return "Reconstructed provider input overflowed safe integer range.";
  }
  return "Missing or invalid provider usage counts.";
}

/**
 * Reconciles a local input estimate against raw `usage.prompt_tokens` and pi's
 * final `usage` counters (`input`, `cacheRead`, `cacheWrite`).
 *
 * Fails closed with `"input unverified"` if any count is missing, invalid,
 * zero, overflowing, or conflicting, and flags `"possible input truncation"`
 * when `estimate - reported >= max(2048, ceil(estimate * 0.3))`.
 */
export function verifyCounts(
  options: Readonly<VerifyCountsOptions>,
): InputIntegrityResult {
  const parsed = _parseVerificationCounts(options);
  const { estimate, threshold, raw, usageResult } = parsed;
  if (
    estimate === undefined ||
    threshold === undefined ||
    raw === undefined ||
    usageResult.status !== "ok"
  ) {
    return _buildUnverifiedResult({
      estimate,
      raw,
      reported: usageResult.status === "ok" ? usageResult.reported : undefined,
      threshold,
      reason: _describeInvalidInput(parsed),
    });
  }
  return _reconcileValidatedCounts({
    estimate,
    threshold,
    raw,
    reported: usageResult.reported,
  });
}

/**
 * Creates a stateful per-request input integrity tracker retaining only
 * numeric counts and validity flags.
 */
export function createAccounting(): InputAccounting {
  let currentEstimate: number | undefined;
  let rawState = _createInitialRawStreamState();

  return {
    begin: (payload: unknown): number => {
      currentEstimate = undefined;
      rawState = _createInitialRawStreamState();
      const estimate = estimateInput(payload);
      currentEstimate = estimate;
      return estimate;
    },
    resetAttempt: (): void => {
      rawState = _createInitialRawStreamState();
    },
    observe: (data: unknown): void => {
      rawState = _nextRawStreamState({ current: rawState, data });
    },
    finish: (usage: unknown): InputIntegrityResult => {
      const snapshot: FinishAccountingOptions = {
        estimate: currentEstimate,
        raw: rawState.promptTokens,
        rawStatus: rawState.status,
        usage,
      };
      try {
        return _finishAccounting(snapshot);
      } finally {
        currentEstimate = undefined;
        rawState = _createInitialRawStreamState();
      }
    },
    clear: (): void => {
      currentEstimate = undefined;
      rawState = _createInitialRawStreamState();
    },
  };
}
