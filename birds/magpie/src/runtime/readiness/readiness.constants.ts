import { INDEFINITE_EXPIRES_AT_MS } from "../ollama/metadata.ts";

/** Bytes per gibibyte used for memory thresholds and diagnostics. */
export const READINESS_GIB_BYTES = 2 ** 30;

/** Fixed memory and lease thresholds enforced by Magpie readiness policy. */
export const READINESS_THRESHOLDS = Object.freeze({
  minFootprintBytes: 24 * READINESS_GIB_BYTES,
  memoryHeadroomBytes: 8 * READINESS_GIB_BYTES,
  skipRenewMs: 600_000,
  afterAcquireMinRemainingMs: 540_000,
  finalProofMinRemainingMs: 120_000,
  indefiniteExpiresAtMs: INDEFINITE_EXPIRES_AT_MS,
} as const);
