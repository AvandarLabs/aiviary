/** Outcome kind for Magpie's per-request input integrity reconciliation. */
export type InputIntegrityKind =
  | "verified"
  | "possible input truncation"
  | "input unverified";

/** Validated provider request payload shape used for input estimation. */
export type ValidatedInputPayload = {
  messages: unknown[];
  tools?: unknown[];
};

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

/** Raw provider stream usage observation status for one attempt. */
export type RawStreamStatus =
  | "absent"
  | "observed"
  | "malformed"
  | "contradictory";

/** Mutable raw stream usage tracking state for one physical attempt. */
export type RawStreamState = {
  promptTokens: number | undefined;
  status: RawStreamStatus;
};

/** Result of parsing and summing pi's reported input usage counters. */
export type ReportedUsageParseResult =
  | { status: "ok"; reported: number }
  | { status: "overflow" }
  | { status: "invalid" };

/** Inputs for building an `"input unverified"` reconciliation result. */
export type UnverifiedBuildOptions = {
  estimate: number | undefined;
  raw: number | undefined;
  reported: number | undefined;
  threshold: number | undefined;
  reason: string;
};

/** Independently parsed numeric inputs for `verifyCounts`. */
export type ParsedVerificationCounts = {
  estimate: number | undefined;
  threshold: number | undefined;
  raw: number | undefined;
  usageResult: ReportedUsageParseResult;
};

/** Validated numeric counts ready for shortfall classification. */
export type ReconcileCountsOptions = {
  estimate: number;
  threshold: number;
  raw: number;
  reported: number;
};

/** Snapshot of accounting state reconciled inside `accounting.finish`. */
export type FinishAccountingOptions = {
  estimate: number | undefined;
  raw: number | undefined;
  rawStatus: RawStreamStatus;
  usage: unknown;
};
