import type { ObservedCount } from "../evidence/schemas.ts";
import type {
  MeterState,
  PiUsageRecord,
  RequestTracker,
  TokenAccountingSummary,
  UpstreamUsageRecord,
} from "./meterTypes.ts";

type ReconciledRequestResult =
  | {
      ok: true;
      promptTotal: number;
      input: number;
      cacheRead: number;
      cacheWrite: number;
      output: number;
    }
  | { ok: false };

type ReconciledTotals = {
  firstPrompt: number;
  totalInput: number;
  totalCacheRead: number;
  totalCacheWrite: number;
  totalOutput: number;
  missingUsage: boolean;
  hasConflict: boolean;
};

/** Returns true iff a pi usage record matches authoritative upstream counts. */
function _matchesPiUsage(
  upstream: Readonly<UpstreamUsageRecord>,
  piUsage: Readonly<PiUsageRecord>,
): boolean {
  const piPromptTotal = piUsage.input + piUsage.cacheRead + piUsage.cacheWrite;
  if (
    piPromptTotal !== upstream.promptTokens ||
    piUsage.output !== upstream.completionTokens
  ) {
    return false;
  }
  if (
    upstream.cachedTokens !== undefined &&
    upstream.cachedTokens !== piUsage.cacheRead
  ) {
    return false;
  }
  if (
    upstream.cacheWriteTokens !== undefined &&
    upstream.cacheWriteTokens !== piUsage.cacheWrite
  ) {
    return false;
  }
  return true;
}

/** Reconciles one upstream request's usage with an optional pi usage. */
function _reconcileSingleRequest(
  upstream: Readonly<UpstreamUsageRecord>,
  piUsage: Readonly<PiUsageRecord> | undefined,
): ReconciledRequestResult {
  const upCached = upstream.cachedTokens ?? 0;
  const upWrite = upstream.cacheWriteTokens ?? 0;
  if (upCached + upWrite > upstream.promptTokens) {
    return { ok: false };
  }
  if (piUsage === undefined) {
    return {
      ok: true,
      promptTotal: upstream.promptTokens,
      input: upstream.promptTokens - upCached - upWrite,
      cacheRead: upCached,
      cacheWrite: upWrite,
      output: upstream.completionTokens,
    };
  }
  if (!_matchesPiUsage(upstream, piUsage)) {
    return { ok: false };
  }
  return {
    ok: true,
    promptTotal: upstream.promptTokens,
    input: piUsage.input,
    cacheRead: piUsage.cacheRead,
    cacheWrite: piUsage.cacheWrite,
    output: upstream.completionTokens,
  };
}

/** Builds an all-unknown `TokenAccountingSummary` for a given fault reason. */
function _unknownTokenSummary(options: {
  reason: "unobserved" | "provider_omitted" | "drain_failed" | "stream_dropped";
  hasConflict: boolean;
  missingUsage: boolean;
  anyDrainFailed: boolean;
  anyTransportError: boolean;
  anyMalformedFrame: boolean;
}): TokenAccountingSummary {
  const unknown: ObservedCount = { status: "unknown", reason: options.reason };
  return {
    firstPromptTokens: unknown,
    inputTokens: unknown,
    cacheReadTokens: unknown,
    cacheWriteTokens: unknown,
    outputTokens: unknown,
    hasConflict: options.hasConflict,
    missingUsage: options.missingUsage,
    anyDrainFailed: options.anyDrainFailed,
    anyTransportError: options.anyTransportError,
    anyMalformedFrame: options.anyMalformedFrame,
  };
}

/** Returns true iff one tracked upstream request ended cleanly with usage. */
function _hasAuthoritativeFinalUsage(
  request: Readonly<RequestTracker>,
): boolean {
  if (
    request.drainFailed ||
    request.error ||
    request.sawStreamError ||
    request.sawMalformedFrame ||
    request.finalUsage === undefined
  ) {
    return false;
  }
  return !request.sawSsePrefix || request.sawDoneMarker;
}

/**
 * Returns true iff `piUsage` is an unpopulated 0/0 error/aborted `message_end`
 * emitted by `pi` after `deliveryCut` severed downstream delivery.
 */
function _isPostCutZeroErrorUsage(piUsage: Readonly<PiUsageRecord>): boolean {
  const isErrorOrAborted =
    piUsage.stopReason === "error" || piUsage.stopReason === "aborted";
  const isZeroUsage =
    piUsage.input === 0 &&
    piUsage.cacheRead === 0 &&
    piUsage.cacheWrite === 0 &&
    piUsage.output === 0;
  return piUsage.afterDeliveryCut && isErrorOrAborted && isZeroUsage;
}

/**
 * Returns `undefined` when an interrupted, cleanly drained request with
 * validated terminal upstream usage aligns with a post-cut 0/0 error/aborted
 * `message_end` emitted by `pi` before cgroup freeze.
 */
function _getReconciledPiUsage(
  request: Readonly<RequestTracker>,
  alignedPi: PiUsageRecord | undefined,
): PiUsageRecord | undefined {
  if (
    _hasAuthoritativeFinalUsage(request) &&
    request.interrupted &&
    request.drained &&
    alignedPi !== undefined &&
    _isPostCutZeroErrorUsage(alignedPi)
  ) {
    return undefined;
  }
  return alignedPi;
}

/** Reconciles one tracked request into running `totals`. */
function _accumulateRequestUsage(
  totals: ReconciledTotals,
  request: Readonly<RequestTracker>,
  index: number,
  alignedPi: PiUsageRecord | undefined,
): void {
  if (!_hasAuthoritativeFinalUsage(request)) {
    totals.missingUsage = true;
    return;
  }
  const reconciled = _reconcileSingleRequest(
    request.finalUsage!,
    _getReconciledPiUsage(request, alignedPi),
  );
  if (!reconciled.ok) {
    totals.hasConflict = true;
    return;
  }
  if (index === 0) {
    totals.firstPrompt = reconciled.promptTotal;
  }
  totals.totalInput += reconciled.input;
  totals.totalCacheRead += reconciled.cacheRead;
  totals.totalCacheWrite += reconciled.cacheWrite;
  totals.totalOutput += reconciled.output;
}

/** Sums reconciled per-request token counts across all tracked requests. */
function _sumReconciledRequests(state: MeterState): ReconciledTotals {
  let piCursor = 0;
  const totals: ReconciledTotals = {
    firstPrompt: 0,
    totalInput: 0,
    totalCacheRead: 0,
    totalCacheWrite: 0,
    totalOutput: 0,
    missingUsage: false,
    hasConflict: false,
  };
  state.requests.forEach((request, index) => {
    const alignedPi =
      !request.isCompaction && piCursor < state.piAssistantUsages.length
        ? state.piAssistantUsages[piCursor++]
        : undefined;
    _accumulateRequestUsage(totals, request, index, alignedPi);
  });
  const trailingPi = state.piAssistantUsages.slice(piCursor);
  if (
    trailingPi.some((entry) => {
      return !(state.deliveryCut && _isPostCutZeroErrorUsage(entry));
    })
  ) {
    totals.hasConflict = true;
  }
  return totals;
}

/** Collects stream-level transport, drain, and frame failure flags. */
function _collectStreamFaultFlags(state: Readonly<MeterState>): {
  anyDrainFailed: boolean;
  anyTransportError: boolean;
  anyMalformedFrame: boolean;
} {
  const anyDrainFailed =
    state.processExit?.drainFailed === true ||
    state.requests.some((request) => {
      return request.drainFailed;
    });
  const anyTransportError =
    state.processExit?.transportError === true ||
    state.requests.some((request) => {
      return request.error || request.sawStreamError;
    });
  const anyMalformedFrame = state.requests.some((request) => {
    return (
      request.sawMalformedFrame ||
      (request.sawSsePrefix &&
        request.finalUsage !== undefined &&
        !request.sawDoneMarker)
    );
  });
  return { anyDrainFailed, anyTransportError, anyMalformedFrame };
}

/** Picks the canonical unknown-token reason when accounting is incomplete. */
function _getUnknownTokenReason(
  flags: Readonly<{
    anyDrainFailed: boolean;
    anyTransportError: boolean;
    anyMalformedFrame: boolean;
  }>,
  missingUsage: boolean,
): "drain_failed" | "stream_dropped" | "provider_omitted" | "unobserved" {
  if (flags.anyDrainFailed) {
    return "drain_failed";
  }
  if (flags.anyTransportError || flags.anyMalformedFrame) {
    return "stream_dropped";
  }
  return missingUsage ? "provider_omitted" : "unobserved";
}

/** Reconciles all relay requests against pi assistant usages. */
export function reconcileTokenAccounting(
  state: MeterState,
): TokenAccountingSummary {
  const flags = _collectStreamFaultFlags(state);
  if (state.requests.length === 0) {
    return _unknownTokenSummary({
      reason: _getUnknownTokenReason(flags, false),
      hasConflict: state.piAssistantUsages.length > 0,
      missingUsage: true,
      ...flags,
    });
  }
  const summed = _sumReconciledRequests(state);
  if (
    summed.missingUsage ||
    summed.hasConflict ||
    flags.anyDrainFailed ||
    flags.anyTransportError ||
    flags.anyMalformedFrame
  ) {
    return _unknownTokenSummary({
      reason: _getUnknownTokenReason(flags, summed.missingUsage),
      hasConflict: summed.hasConflict,
      missingUsage: summed.missingUsage,
      ...flags,
    });
  }
  return {
    firstPromptTokens: { status: "observed", value: summed.firstPrompt },
    inputTokens: { status: "observed", value: summed.totalInput },
    cacheReadTokens: { status: "observed", value: summed.totalCacheRead },
    cacheWriteTokens: { status: "observed", value: summed.totalCacheWrite },
    outputTokens: { status: "observed", value: summed.totalOutput },
    hasConflict: false,
    missingUsage: false,
    anyDrainFailed: false,
    anyTransportError: false,
    anyMalformedFrame: false,
  };
}
