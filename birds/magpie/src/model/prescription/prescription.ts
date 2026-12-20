import { z } from "zod";

const ORIGIN = "http://127.0.0.1:11434" as const;

/** Fixed identity and limits for the current bird. */
export const MAGPIE_MODEL = Object.freeze({
  origin: ORIGIN,
  provider: "ollama",
  id: "inkling-2-mini-128k",
  digest: "fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0",
  api: "openai-completions",
  baseUrl: `${ORIGIN}/v1`,
  apiKey: "ollama",
  contextWindow: 131072,
  maxTokens: 32768,
  input: "text",
  maxTokensField: "max_tokens",
  thinking: "high",
} as const);

/** Prescribed local Ollama build metadata shared across runtime checks. */
export const MAGPIE_PRESCRIBED_BUILD = Object.freeze({
  architecture: "inkling2_loop",
  quantizationLevel: "nvfp4",
  runner: "mlx",
  requiredCapabilities: Object.freeze([
    "completion",
    "tools",
    "thinking",
  ] as const),
} as const);

const LATEST_TAG = `${MAGPIE_MODEL.id}:latest` as const;
const DIGEST_PATTERN = /^(?:sha256:)?([a-fA-F0-9]{64})$/;
const WHITESPACE_PATTERN = /\s/;
const REMOTE_STRING_KEYS = [
  "remote_host",
  "remote_model",
  "remoteHost",
  "remoteModel",
] as const;

const RECORD_SCHEMA = z.record(z.string(), z.unknown());
const ROW_SCHEMA = z.looseObject({
  name: z.unknown(),
  model: z.unknown().optional(),
  digest: z.unknown().optional(),
  remote_host: z.unknown().optional(),
  remote_model: z.unknown().optional(),
  remoteHost: z.unknown().optional(),
  remoteModel: z.unknown().optional(),
  remote: z.unknown().optional(),
  details: z.unknown().optional(),
});

/** Validated target match selected from an Ollama model list. */
export type SelectedTarget<TRow> = {
  row: TRow;
  name: string;
  digest: string;
};

/** Structured reason codes for rejecting an Ollama model list. */
export type TargetMalformedCode =
  | "invalid-rows"
  | "invalid-row"
  | "missing-name"
  | "invalid-name"
  | "conflicting-alias"
  | "duplicate-target"
  | "remote-candidate"
  | "invalid-digest"
  | "digest-mismatch";

/** Outcome of selecting Magpie's prescribed model from a list of rows. */
export type SelectTargetResult<TRow> =
  | { status: "matched"; target: SelectedTarget<TRow>; others: TRow[] }
  | { status: "absent"; others: TRow[] }
  | {
      status: "malformed";
      code: TargetMalformedCode;
      reason: string;
      observedDigest?: string;
    };

type CandidateEntry<TRow> = {
  row: TRow;
  name: string;
  record: Record<string, unknown>;
};

type RowFailure = {
  status: "malformed";
  code: TargetMalformedCode;
  reason: string;
  observedDigest?: string;
};

type IdentityCheck =
  | { kind: "ok"; name: string }
  | { kind: "failure"; failure: RowFailure };

type RowClassification<TRow> =
  | { kind: "candidate"; entry: CandidateEntry<TRow> }
  | { kind: "other"; row: TRow }
  | { kind: "failure"; failure: RowFailure };

type PartitionState<TRow> = {
  candidates: Array<CandidateEntry<TRow>>;
  others: TRow[];
  failure: RowFailure | undefined;
};

/**
 * Returns true when `name` matches Magpie's prescribed bare ID or `:latest`
 * tag exactly.
 */
export function isTargetName(name: string): boolean {
  return name === MAGPIE_MODEL.id || name === LATEST_TAG;
}

/**
 * Normalizes a 64-hex SHA-256 digest with an optional `sha256:` prefix to
 * lowercase hex, or returns `undefined` when malformed.
 */
export function normalizeDigest(value: string): string | undefined {
  const match = DIGEST_PATTERN.exec(value);
  return match?.[1]?.toLowerCase();
}

/** Returns true when `value` is a non-empty string with no whitespace. */
function _isValidModelName(value: string): boolean {
  return value.length > 0 && !WHITESPACE_PATTERN.test(value);
}

/** Returns true when `reference` includes an explicit tag after any path. */
function _hasExplicitTag(reference: string): boolean {
  const lastSlashIndex = reference.lastIndexOf("/");
  return reference.indexOf(":", lastSlashIndex + 1) !== -1;
}

/** Returns true when `name` and optional `model` refer to the same tag. */
function _areCompatibleAliases(
  options: Readonly<{ name: string; model: string }>,
): boolean {
  const { name, model } = options;
  if (name === model) {
    return true;
  }
  if (!_hasExplicitTag(name) && model === `${name}:latest`) {
    return true;
  }
  return !_hasExplicitTag(model) && name === `${model}:latest`;
}

/** Returns true when a record exposes any remote host, model, or flag. */
function _hasRemoteFields(record: Readonly<Record<string, unknown>>): boolean {
  const hasRemoteString = REMOTE_STRING_KEYS.some((key) => {
    const value = record[key];
    return value !== undefined && value !== "";
  });
  if (hasRemoteString) {
    return true;
  }
  const remoteFlag = record["remote"];
  return remoteFlag !== undefined && remoteFlag !== false;
}

/** Returns true when a row or its `details` object marks a remote model. */
export function hasRemoteIndicator(
  record: Readonly<Record<string, unknown>>,
): boolean {
  if (_hasRemoteFields(record)) {
    return true;
  }
  const detailsResult = RECORD_SCHEMA.safeParse(record["details"]);
  return detailsResult.success && _hasRemoteFields(detailsResult.data);
}

/** Builds a structured malformed selection failure. */
function _buildMalformed(
  options: Readonly<{
    code: TargetMalformedCode;
    reason: string;
    observedDigest?: string;
  }>,
): RowFailure {
  return options.observedDigest === undefined
    ? { status: "malformed", code: options.code, reason: options.reason }
    : {
        status: "malformed",
        code: options.code,
        reason: options.reason,
        observedDigest: options.observedDigest,
      };
}

/** Validates an optional digest field on an unrelated model entry. */
function _isValidUnrelatedDigest(
  record: Readonly<Record<string, unknown>>,
): boolean {
  const rawDigest = record["digest"];
  if (rawDigest === undefined) {
    return true;
  }
  if (rawDigest === "" && hasRemoteIndicator(record)) {
    return true;
  }
  return (
    typeof rawDigest === "string" && normalizeDigest(rawDigest) !== undefined
  );
}

/** Wraps a malformed failure in a row classification failure result. */
function _buildFailureResult(
  options: Readonly<{
    code: TargetMalformedCode;
    reason: string;
  }>,
): { kind: "failure"; failure: RowFailure } {
  return { kind: "failure", failure: _buildMalformed(options) };
}

/** Validates `name` and optional `model` aliases on a parsed row. */
function _validateRowIdentity(
  record: Readonly<Record<string, unknown>>,
): IdentityCheck {
  const rawName = record["name"];
  if (rawName === undefined) {
    return _buildFailureResult({
      code: "missing-name",
      reason: "Model entry is missing a name.",
    });
  }
  if (typeof rawName !== "string" || !_isValidModelName(rawName)) {
    return _buildFailureResult({
      code: "invalid-name",
      reason: "Model entry has an empty or invalid name.",
    });
  }
  const rawModel = record["model"];
  if (rawModel === undefined) {
    return { kind: "ok", name: rawName };
  }
  if (typeof rawModel !== "string" || !_isValidModelName(rawModel)) {
    return _buildFailureResult({
      code: "invalid-name",
      reason: "Model entry has an invalid model alias.",
    });
  }
  if (!_areCompatibleAliases({ name: rawName, model: rawModel })) {
    return _buildFailureResult({
      code: "conflicting-alias",
      reason: "Model entry has contradictory name and model aliases.",
    });
  }
  return { kind: "ok", name: rawName };
}

/** Classifies a row after inspecting both `name` and optional `model`. */
function _classifyRow<TRow>(row: TRow): RowClassification<TRow> {
  const parsed = ROW_SCHEMA.safeParse(row);
  if (!parsed.success) {
    return _buildFailureResult({
      code: "invalid-row",
      reason: "Model entry must be an object.",
    });
  }
  const record = parsed.data;
  const identity = _validateRowIdentity(record);
  if (identity.kind === "failure") {
    return identity;
  }
  if (isTargetName(identity.name)) {
    return { kind: "candidate", entry: { row, name: identity.name, record } };
  }
  if (!_isValidUnrelatedDigest(record)) {
    return _buildFailureResult({
      code: "invalid-digest",
      reason: "Unrelated model entry has a malformed digest.",
    });
  }
  return { kind: "other", row };
}

/** Validates a single candidate's locality and pinned SHA-256 digest. */
function _validateCandidate<TRow>(
  options: Readonly<{
    candidate: Readonly<CandidateEntry<TRow>>;
    others: TRow[];
  }>,
): SelectTargetResult<TRow> {
  const { candidate, others } = options;
  if (hasRemoteIndicator(candidate.record)) {
    return _buildMalformed({
      code: "remote-candidate",
      reason: "Prescribed model entry contains remote indicators.",
    });
  }
  const rawDigest = candidate.record["digest"];
  const normalized =
    typeof rawDigest === "string" ? normalizeDigest(rawDigest) : undefined;
  if (normalized === undefined) {
    return _buildMalformed({
      code: "invalid-digest",
      reason: "Prescribed model entry has a missing or malformed digest.",
    });
  }
  if (normalized !== MAGPIE_MODEL.digest) {
    return _buildMalformed({
      code: "digest-mismatch",
      reason: "Prescribed model digest does not match Magpie's pinned build.",
      observedDigest: normalized,
    });
  }
  return {
    status: "matched",
    target: { row: candidate.row, name: candidate.name, digest: normalized },
    others,
  };
}

/**
 * Selects Magpie's single prescribed local model from Ollama model rows.
 *
 * Inspects both `name` and optional `model` before filtering, rejects
 * contradictory aliases, duplicate candidates, remote indicators, malformed
 * entries, and unpinned digests, and distinguishes an absent target from
 * malformed input.
 */
export function selectTarget<TRow>(
  rows: readonly TRow[],
): SelectTargetResult<TRow> {
  if (!Array.isArray(rows)) {
    return _buildMalformed({
      code: "invalid-rows",
      reason: "Model list must be an array.",
    });
  }
  const partitioned = rows.reduce<PartitionState<TRow>>(
    (state, row) => {
      if (state.failure !== undefined) {
        return state;
      }
      const classified = _classifyRow(row);
      if (classified.kind === "failure") {
        state.failure = classified.failure;
      } else if (classified.kind === "candidate") {
        state.candidates.push(classified.entry);
      } else {
        state.others.push(classified.row);
      }
      return state;
    },
    { candidates: [], others: [], failure: undefined },
  );
  if (partitioned.failure !== undefined) {
    return partitioned.failure;
  }
  const firstCandidate = partitioned.candidates[0];
  if (firstCandidate === undefined) {
    return { status: "absent", others: partitioned.others };
  }
  if (partitioned.candidates.length > 1) {
    return _buildMalformed({
      code: "duplicate-target",
      reason: "Multiple entries matched Magpie's prescribed model.",
    });
  }
  return _validateCandidate({
    candidate: firstCandidate,
    others: partitioned.others,
  });
}
