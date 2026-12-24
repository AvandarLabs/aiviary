import { isAbsolute } from "node:path";
import { z } from "zod";
import { MAX_CHECKPOINT_FILES } from "../../guards/checkpoint/checkpoint.types.ts";
import { validateRelativePathSegments } from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import { MAX_DECLARED_CHECKS } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import { isValidIsoTimestamp } from "../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import {
  RESOLUTION_SCHEMA,
  RESOLUTION_SOURCE_SCHEMA,
} from "../applyAnswers/applyAnswers.ts";
import { BASELINE_SCHEMA } from "../baseline/baselineSchemaHelpers.ts";
import {
  MAX_FINDINGS,
  MAX_OPTION_LABEL_CHARS,
  MAX_PROSE_BYTES,
  MAX_QUESTIONS,
  PLANNING_RECORD_VERSION,
  PLAN_RUN_ID_PATTERN,
  SHA256_HEX_PATTERN,
  isSafePlanningRelativePath,
} from "../records/recordsPathHelpers.ts";
import {
  DRAFT_SCHEMA,
  FINDING_SCHEMA,
  OPTION_ID_SCHEMA,
  PLANNING_DEPTH_SCHEMA,
  QUESTION_ID_SCHEMA,
  QUESTION_SCHEMA,
} from "../records/recordsSchemaHelpers.ts";
import { DECIMAL_FILE_IDENTITY_SCHEMA } from "../sharedHelpers/fileIdentityHelpers.ts";
import {
  isPlainRecord,
  isWellFormedUtf16,
} from "../sharedHelpers/jsonObjectHelpers.ts";
import type { PlanTreeGitBinding } from "../workspace/workspace.types.ts";
import { MAX_PLAN_PATH_LISTING_BYTES } from "../workspace/workspaceHelpers.ts";

const _MAX_OMISSION_KEYS = 64;

/** Strict Zod schema for a count or size: a safe integer of at least zero. */
export const NONNEGATIVE_SAFE_INT_SCHEMA = z
  .number()
  .int()
  .nonnegative()
  .safe()
  .refine((value) => {
    return !Object.is(value, -0);
  });

const _PROSE_SCHEMA = z.string().refine((value) => {
  return (
    isWellFormedUtf16(value) &&
    value.trim().length > 0 &&
    Buffer.byteLength(value, "utf8") <= MAX_PROSE_BYTES
  );
});

const _OPTION_LABEL_SCHEMA = z.string().refine((value) => {
  return (
    isWellFormedUtf16(value) &&
    value.trim().length > 0 &&
    Buffer.byteLength(value, "utf8") <= MAX_PROSE_BYTES &&
    Array.from(value).length <= MAX_OPTION_LABEL_CHARS
  );
});

const _CLEAN_ABSOLUTE_PATH_SCHEMA = z.string().refine((value) => {
  return (
    isWellFormedUtf16(value) &&
    value.length > 0 &&
    !value.includes("\0") &&
    isAbsolute(value)
  );
});

/** Strict Zod schema for a canonical workspace-relative POSIX path. */
export const RELATIVE_PATH_SCHEMA = z.string().refine((value) => {
  if (!isWellFormedUtf16(value)) {
    return false;
  }
  try {
    validateRelativePathSegments(value);
    return true;
  } catch {
    return false;
  }
});

const _PLAN_RUN_ID_SCHEMA = z.string().regex(PLAN_RUN_ID_PATTERN);

/** Strict Zod schema for a 64-hex lowercase SHA-256 digest. */
export const SHA256_HEX_SCHEMA = z.string().regex(SHA256_HEX_PATTERN);

/** Strict Zod schema for a pinned private plan file identity and hash. */
export const PINNED_FILE_REF_SCHEMA = z.strictObject({
  identity: DECIMAL_FILE_IDENTITY_SCHEMA,
  sha256: SHA256_HEX_SCHEMA,
});

/** Strict Zod schema for controller-bound goal and planning depth. */
export const PLAN_INPUTS_SCHEMA = z.strictObject({
  goal: _PROSE_SCHEMA,
  depth: PLANNING_DEPTH_SCHEMA,
});

const _PLAN_CHECK_SCHEMA = z.strictObject({
  id: z.string(),
  command: z.string(),
});

const _PLAN_DECLARATIONS_SCHEMA = z.strictObject({
  checks: z.array(_PLAN_CHECK_SCHEMA).max(MAX_DECLARED_CHECKS),
  declarationDigest: SHA256_HEX_SCHEMA,
});

const _PLAN_TREE_GIT_BINDING_SCHEMA: z.ZodType<PlanTreeGitBinding> =
  z.strictObject({
    topLevel: _CLEAN_ABSOLUTE_PATH_SCHEMA,
    gitDir: _CLEAN_ABSOLUTE_PATH_SCHEMA,
    gitCommonDir: _CLEAN_ABSOLUTE_PATH_SCHEMA,
    identities: z.array(DECIMAL_FILE_IDENTITY_SCHEMA).min(1).max(2),
  });

const _OMISSIONS_RECORD_SCHEMA = z
  .record(
    z.string().min(1).max(64).refine(isWellFormedUtf16),
    NONNEGATIVE_SAFE_INT_SCHEMA,
  )
  .refine((record) => {
    return Object.keys(record).length <= _MAX_OMISSION_KEYS;
  });

const _OMISSIONS_SCHEMA = z
  .unknown()
  .refine((value) => {
    return (
      isPlainRecord(value) &&
      !Object.hasOwn(value, "__proto__") &&
      !Object.hasOwn(value, "constructor") &&
      !Object.hasOwn(value, "prototype")
    );
  }, "Omissions must be a plain object without forbidden keys.")
  .pipe(_OMISSIONS_RECORD_SCHEMA);

const _ELIGIBLE_PATH_LISTING_SCHEMA = z.strictObject({
  paths: z
    .array(RELATIVE_PATH_SCHEMA.refine(isSafePlanningRelativePath))
    .max(MAX_CHECKPOINT_FILES),
  omittedCount: NONNEGATIVE_SAFE_INT_SCHEMA,
  excludedCount: NONNEGATIVE_SAFE_INT_SCHEMA,
  totalCount: NONNEGATIVE_SAFE_INT_SCHEMA,
  byteLength: NONNEGATIVE_SAFE_INT_SCHEMA.max(MAX_PLAN_PATH_LISTING_BYTES),
});

/** Strict Zod schema for a persisted workspace tree binding. */
export const TREE_BINDING_SCHEMA = z.strictObject({
  runId: _PLAN_RUN_ID_SCHEMA,
  cwd: _CLEAN_ABSOLUTE_PATH_SCHEMA,
  cwdIdentity: DECIMAL_FILE_IDENTITY_SCHEMA,
  sourceMode: z.enum(["git", "plain"]),
  declarationDigest: SHA256_HEX_SCHEMA,
  git: _PLAN_TREE_GIT_BINDING_SCHEMA.optional(),
  digest: SHA256_HEX_SCHEMA,
  initialPaths: z.array(RELATIVE_PATH_SCHEMA).max(MAX_CHECKPOINT_FILES),
  presentPaths: z.array(RELATIVE_PATH_SCHEMA).max(MAX_CHECKPOINT_FILES),
  omissions: _OMISSIONS_SCHEMA,
  pathListing: _ELIGIBLE_PATH_LISTING_SCHEMA,
});

/** Strict Zod schema for a controller-derived approach selection. */
export const SELECTED_APPROACH_SCHEMA = z.strictObject({
  questionId: z.literal("Q1"),
  optionId: OPTION_ID_SCHEMA,
  label: _OPTION_LABEL_SCHEMA,
  consequences: _PROSE_SCHEMA,
  source: RESOLUTION_SOURCE_SCHEMA,
});

/** Strict Zod schema for a controller-derived assumption entry. */
export const PLAN_ASSUMPTION_SCHEMA = z.strictObject({
  questionId: QUESTION_ID_SCHEMA,
  kind: z.enum(["approach", "clarification"]),
  prompt: _PROSE_SCHEMA,
  optionId: OPTION_ID_SCHEMA,
  label: _OPTION_LABEL_SCHEMA,
  consequences: _PROSE_SCHEMA,
  source: z.enum(["dismissed", "defaulted"]),
  reason: _PROSE_SCHEMA,
  changeCondition: _PROSE_SCHEMA,
});

const _PROGRESS_SHARED_FIELDS = {
  runId: _PLAN_RUN_ID_SCHEMA,
  inputs: PLAN_INPUTS_SCHEMA,
  tree: TREE_BINDING_SCHEMA,
  declarations: _PLAN_DECLARATIONS_SCHEMA,
  baseline: BASELINE_SCHEMA.optional(),
  findings: z.array(FINDING_SCHEMA).min(1).max(MAX_FINDINGS),
  questions: z.array(QUESTION_SCHEMA).max(MAX_QUESTIONS),
  resolutions: z.array(RESOLUTION_SCHEMA).max(MAX_QUESTIONS),
};

/** Strict Zod schema for a persisted version-1 `progress.json` record. */
export const PLAN_PROGRESS_RECORD_SCHEMA = z.strictObject({
  version: z.literal(PLANNING_RECORD_VERSION),
  createdAt: z.string().refine(isValidIsoTimestamp),
  updatedAt: z.string().refine(isValidIsoTimestamp),
  ..._PROGRESS_SHARED_FIELDS,
  draftPin: PINNED_FILE_REF_SCHEMA.optional(),
});

/** Strict Zod schema for `saveProgress` input payloads. */
export const PLAN_PROGRESS_INPUT_SCHEMA = z.strictObject({
  version: z.literal(PLANNING_RECORD_VERSION).optional(),
  createdAt: z.string().refine(isValidIsoTimestamp).optional(),
  updatedAt: z.string().refine(isValidIsoTimestamp).optional(),
  ..._PROGRESS_SHARED_FIELDS,
});

/** Strict Zod schema for a persisted version-1 `draft.json` record. */
export const FROZEN_DRAFT_RECORD_SCHEMA = z.strictObject({
  version: z.literal(PLANNING_RECORD_VERSION),
  publishedAt: z.string().refine(isValidIsoTimestamp),
  ..._PROGRESS_SHARED_FIELDS,
  selectedApproach: SELECTED_APPROACH_SCHEMA.optional(),
  assumptions: z.array(PLAN_ASSUMPTION_SCHEMA).max(MAX_QUESTIONS),
  spec: DRAFT_SCHEMA.shape.spec,
  plan: DRAFT_SCHEMA.shape.plan,
});

/** Strict Zod schema for the two terminal planning decisions. */
export const DECISION_KIND_SCHEMA = z.enum(["approved", "declined"]);

/** Strict Zod schema for decision channel (`terminal` or `flag`). */
export const DECISION_SOURCE_SCHEMA = z.enum(["terminal", "flag"]);

/** Strict Zod schema for workspace identity pinned into `decision.json`. */
export const DECISION_WORKSPACE_SCHEMA = z.strictObject({
  cwd: _CLEAN_ABSOLUTE_PATH_SCHEMA,
  cwdIdentity: DECIMAL_FILE_IDENTITY_SCHEMA,
  sourceMode: z.enum(["git", "plain"]),
  git: _PLAN_TREE_GIT_BINDING_SCHEMA.optional(),
});

/** Strict Zod schema for a version-1 exclusive `decision.json` record. */
export const PLAN_DECISION_RECORD_SCHEMA = z.strictObject({
  version: z.literal(PLANNING_RECORD_VERSION),
  runId: _PLAN_RUN_ID_SCHEMA,
  decision: DECISION_KIND_SCHEMA,
  draftSha256: SHA256_HEX_SCHEMA,
  workspace: DECISION_WORKSPACE_SCHEMA,
  treeDigest: SHA256_HEX_SCHEMA,
  decidedAt: z.string().refine(isValidIsoTimestamp),
  source: DECISION_SOURCE_SCHEMA,
});
