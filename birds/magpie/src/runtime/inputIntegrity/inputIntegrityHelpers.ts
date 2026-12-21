import { z } from "zod";
import type {
  FinishAccountingOptions,
  InputIntegrityResult,
  ParsedVerificationCounts,
  RawStreamState,
  ReconcileCountsOptions,
  ReportedUsageParseResult,
  UnverifiedBuildOptions,
  UnverifiedInputIntegrity,
  ValidatedInputPayload,
  VerifyCountsOptions,
} from "./inputIntegrity.types.ts";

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

/** Normalizes `-0` to `0` while returning all other numbers unchanged. */
function _normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

/** Returns true when `value` is a non-null, non-array object record. */
function _isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

/** Builds a mutable `"input unverified"` result preserving known counts. */
export function buildUnverifiedResult(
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

/** Classifies validated numeric counts using Magpie's shortfall rule. */
function _reconcileValidatedCounts(
  options: Readonly<ReconcileCountsOptions>,
): InputIntegrityResult {
  const { estimate, threshold, raw, reported } = options;
  const shortfall = estimate - reported;
  if (!Number.isSafeInteger(reported) || reported <= 0 || raw !== reported) {
    return buildUnverifiedResult({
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

/** Creates a clean initial raw stream tracking state. */
export function createInitialRawStreamState(): RawStreamState {
  return { promptTokens: undefined, status: "absent" };
}

/** Validates a provider payload and extracts `{ messages, tools }`. */
export function parseInputPayload(payload: unknown): ValidatedInputPayload {
  const parsed = PAYLOAD_SCHEMA.safeParse(payload);
  if (!parsed.success) {
    throw new Error(
      "Invalid provider request payload: expected messages array and optional tools array.",
    );
  }
  return parsed.data.tools === undefined
    ? { messages: parsed.data.messages }
    : { messages: parsed.data.messages, tools: parsed.data.tools };
}

/** Counts Unicode code points in `text` without allocating an array. */
export function countUnicodeCodePoints(text: string): number {
  let codePointCount = 0;
  let index = 0;
  while (index < text.length) {
    const codePoint = text.codePointAt(index);
    index += codePoint !== undefined && codePoint > 0xffff ? 2 : 1;
    codePointCount += 1;
  }
  return codePointCount;
}

/** Computes the next raw stream state from one parsed provider stream chunk. */
export function nextRawStreamState(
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

/** Reconciles estimate, raw stream prompt tokens, and provider usage counts. */
export function reconcileInputCounts(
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
    return buildUnverifiedResult({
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

/** Reconciles accounting state against pi usage, preserving known counts. */
export function finishAccountingSnapshot(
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
    return buildUnverifiedResult({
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
  return reconcileInputCounts({
    estimate: options.estimate,
    raw: options.rawStatus === "observed" ? options.raw : undefined,
    usage: options.usage,
  });
}
