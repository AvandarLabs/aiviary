import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  unlink,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import { MAX_CHECKPOINT_FILES } from "../guards/checkpoint/checkpoint.types.ts";
import { validateRelativePathSegments } from "../guards/checkpoint/enumerateWorkspaceHelpers/enumeratePathHelpers.ts";
import {
  assertPrivateRealDirectory,
  assertPrivateRegularFileStats,
  generateStorageHexId,
} from "../guards/checkpoint/storageHelpers/storageHelpers.ts";
import { assertCapturedScopeIntact } from "../guards/checkpoint/treeIdentity/createTreeIdentity.ts";
import {
  MAX_DECLARED_CHECKS,
  makeDeclarationDigestFromChecks,
  parseChecks,
  type Check,
  type Selection,
} from "../guards/evidence/declarations/declarationsHelpers.ts";
import {
  makeEffectiveLedgerIo,
  readBoundedPrivateFile,
} from "../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import { isValidIsoTimestamp } from "../guards/evidence/recordsHelpers/recordsHelpers.ts";
import {
  getErrnoCodeFromError,
  getSafeRealDirectoryFromPath,
} from "../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import { areIdentitiesEqual } from "../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../guards/safety/safety.types.ts";
import {
  RESOLUTION_SCHEMA,
  RESOLUTION_SOURCE_SCHEMA,
  type Resolution,
} from "./answers.ts";
import {
  BASELINE_SCHEMA,
  DECIMAL_FILE_IDENTITY_SCHEMA,
  loadBaseline,
  type Baseline,
} from "./baseline.ts";
import {
  DRAFT_SCHEMA,
  FINDING_SCHEMA,
  MAX_FINDINGS,
  MAX_OPTION_LABEL_CHARS,
  MAX_PROSE_BYTES,
  MAX_QUESTIONS,
  OPTION_ID_SCHEMA,
  PLANNING_DEPTH_SCHEMA,
  PLANNING_RECORD_VERSION,
  PLAN_RUN_ID_PATTERN,
  QUESTION_ID_SCHEMA,
  QUESTION_SCHEMA,
  SHA256_HEX_PATTERN,
  deriveCoverage,
  isSafePlanningRelativePath,
  isWellFormedUtf16,
  type CoverageRow,
  type Draft,
  type Finding,
  type PlanningDepth,
  type Question,
} from "./records.ts";
import {
  MAX_PLAN_PATH_LISTING_BYTES,
  assertPlanTargets,
  buildEligiblePathListing,
  scanPlanTree,
  type DecimalFileIdentity,
  type PlanTreeGitBinding,
  type TreeBinding,
} from "./workspace.ts";

export { PLAN_RUN_ID_PATTERN } from "./records.ts";

/** Maximum byte size permitted for one private `progress.json` record (16 MiB). */
export const MAX_PROGRESS_BYTES = 16 * 1024 * 1024;

/** Maximum byte size permitted for one private `draft.json` record (16 MiB). */
export const MAX_DRAFT_BYTES = 16 * 1024 * 1024;

/** Maximum byte size permitted for one private `decision.json` record (16 KiB). */
export const MAX_DECISION_BYTES = 16 * 1024;

/** Filename for mutable pre-draft planning progress inside a run directory. */
export const PROGRESS_FILENAME = "progress.json";

/** Filename for the immutable frozen planning draft inside a run directory. */
export const DRAFT_FILENAME = "draft.json";

/** Filename for the single exclusive decision record inside a run directory. */
export const DECISION_FILENAME = "decision.json";

/** Filename for the exclusive per-run update lock inside a run directory. */
export const LOCK_FILENAME = ".lock";

/** Filename for the persistent marker retained after uncertain publication. */
export const BLOCKING_MARKER_FILENAME = ".publication-blocked";

const _JSON_TOKEN_PATTERN = /"(?:\\.|[^"\\])*"|[{}[\]:,]|[^\s{}[\]:,"]+/g;
const _PRIVATE_DIR_MODE = 0o700;
const _PRIVATE_FILE_MODE = 0o600;
const _MAX_OMISSION_KEYS = 64;
const _NEW_RUN_REMEDY = "Start a new planning run with --magpie-plan.";

type JsonContainerState =
  | { kind: "object"; expectKey: boolean; keys: Set<string> }
  | { kind: "array" };

const _STRICT_UTF8_DECODER = new TextDecoder("utf-8", {
  fatal: true,
  ignoreBOM: true,
});

const _NONNEGATIVE_SAFE_INT = z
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

const _VALID_RELATIVE_PATH_SCHEMA = z.string().refine((value) => {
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

const _PINNED_FILE_REF_SCHEMA = z.strictObject({
  identity: DECIMAL_FILE_IDENTITY_SCHEMA,
  sha256: SHA256_HEX_SCHEMA,
});

const _PLAN_INPUTS_SCHEMA = z.strictObject({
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
    _NONNEGATIVE_SAFE_INT,
  )
  .refine((record) => {
    return Object.keys(record).length <= _MAX_OMISSION_KEYS;
  });

const _OMISSIONS_SCHEMA = z
  .unknown()
  .refine((value) => {
    return (
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      !Object.hasOwn(value, "__proto__") &&
      !Object.hasOwn(value, "constructor") &&
      !Object.hasOwn(value, "prototype")
    );
  }, "Omissions must be a plain object without forbidden keys.")
  .pipe(_OMISSIONS_RECORD_SCHEMA);

const _ELIGIBLE_PATH_LISTING_SCHEMA = z.strictObject({
  paths: z
    .array(_VALID_RELATIVE_PATH_SCHEMA.refine(isSafePlanningRelativePath))
    .max(MAX_CHECKPOINT_FILES),
  omittedCount: _NONNEGATIVE_SAFE_INT,
  excludedCount: _NONNEGATIVE_SAFE_INT,
  totalCount: _NONNEGATIVE_SAFE_INT,
  byteLength: _NONNEGATIVE_SAFE_INT.max(MAX_PLAN_PATH_LISTING_BYTES),
});

const _TREE_BINDING_SCHEMA = z.strictObject({
  runId: _PLAN_RUN_ID_SCHEMA,
  cwd: _CLEAN_ABSOLUTE_PATH_SCHEMA,
  cwdIdentity: DECIMAL_FILE_IDENTITY_SCHEMA,
  sourceMode: z.enum(["git", "plain"]),
  declarationDigest: SHA256_HEX_SCHEMA,
  git: _PLAN_TREE_GIT_BINDING_SCHEMA.optional(),
  digest: SHA256_HEX_SCHEMA,
  initialPaths: z.array(_VALID_RELATIVE_PATH_SCHEMA).max(MAX_CHECKPOINT_FILES),
  presentPaths: z.array(_VALID_RELATIVE_PATH_SCHEMA).max(MAX_CHECKPOINT_FILES),
  omissions: _OMISSIONS_SCHEMA,
  pathListing: _ELIGIBLE_PATH_LISTING_SCHEMA,
});

const _SELECTED_APPROACH_SCHEMA = z.strictObject({
  questionId: z.literal("Q1"),
  optionId: OPTION_ID_SCHEMA,
  label: _OPTION_LABEL_SCHEMA,
  consequences: _PROSE_SCHEMA,
  source: RESOLUTION_SOURCE_SCHEMA,
});

const _PLAN_ASSUMPTION_SCHEMA = z.strictObject({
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
  inputs: _PLAN_INPUTS_SCHEMA,
  tree: _TREE_BINDING_SCHEMA,
  declarations: _PLAN_DECLARATIONS_SCHEMA,
  baseline: BASELINE_SCHEMA.optional(),
  findings: z.array(FINDING_SCHEMA).min(1).max(MAX_FINDINGS),
  questions: z.array(QUESTION_SCHEMA).max(MAX_QUESTIONS),
  resolutions: z.array(RESOLUTION_SCHEMA).max(MAX_QUESTIONS),
};

const _PLAN_PROGRESS_RECORD_SCHEMA = z.strictObject({
  version: z.literal(PLANNING_RECORD_VERSION),
  createdAt: z.string().refine(isValidIsoTimestamp),
  updatedAt: z.string().refine(isValidIsoTimestamp),
  ..._PROGRESS_SHARED_FIELDS,
  draftPin: _PINNED_FILE_REF_SCHEMA.optional(),
});

const _PLAN_PROGRESS_INPUT_SCHEMA = z.strictObject({
  version: z.literal(PLANNING_RECORD_VERSION).optional(),
  createdAt: z.string().refine(isValidIsoTimestamp).optional(),
  updatedAt: z.string().refine(isValidIsoTimestamp).optional(),
  ..._PROGRESS_SHARED_FIELDS,
});

const _FROZEN_DRAFT_RECORD_SCHEMA = z.strictObject({
  version: z.literal(PLANNING_RECORD_VERSION),
  publishedAt: z.string().refine(isValidIsoTimestamp),
  ..._PROGRESS_SHARED_FIELDS,
  selectedApproach: _SELECTED_APPROACH_SCHEMA.optional(),
  assumptions: z.array(_PLAN_ASSUMPTION_SCHEMA).max(MAX_QUESTIONS),
  spec: DRAFT_SCHEMA.shape.spec,
  plan: DRAFT_SCHEMA.shape.plan,
});

/** Strict Zod schema for the two terminal planning decisions. */
export const DECISION_KIND_SCHEMA = z.enum(["approved", "declined"]);

/** Strict Zod schema for decision channel (`terminal` or `flag`). */
export const DECISION_SOURCE_SCHEMA = z.enum(["terminal", "flag"]);

const _DECISION_WORKSPACE_SCHEMA = z.strictObject({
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
  workspace: _DECISION_WORKSPACE_SCHEMA,
  treeDigest: SHA256_HEX_SCHEMA,
  decidedAt: z.string().refine(isValidIsoTimestamp),
  source: DECISION_SOURCE_SCHEMA,
});

/** Lifecycle state of one saved planning run. */
export type PlanState = "questions" | "pending" | "approved" | "declined";

/** Pinned `(dev, ino)` identity and SHA-256 hash of one private plan file. */
export type PinnedFileRef = z.infer<typeof _PINNED_FILE_REF_SCHEMA>;

/** Controller-bound goal and planning depth for a run. */
export type PlanInputs = z.infer<typeof _PLAN_INPUTS_SCHEMA>;

/** Pinned caller check declarations and SHA-256 declaration digest. */
export type PlanDeclarations = {
  checks: Check[];
  declarationDigest: string;
};

/** Controller-derived approach selection bound into a full-depth draft. */
export type SelectedApproach = z.infer<typeof _SELECTED_APPROACH_SCHEMA>;

/** Controller-derived assumption provenance frozen into a draft. */
export type PlanAssumption = z.infer<typeof _PLAN_ASSUMPTION_SCHEMA>;

/** Validated version-1 `progress.json` record stored on disk. */
export type PlanProgressRecord = z.infer<typeof _PLAN_PROGRESS_RECORD_SCHEMA>;

/** Persisted `TreeBinding` allowing omitted or `undefined` `git` metadata. */
export type StoredTreeBinding = Omit<TreeBinding, "git"> & {
  git?: PlanTreeGitBinding | undefined;
};

/** Input accepted by `saveProgress` for creation or answer advancement. */
export type PlanProgressInput = {
  version?: typeof PLANNING_RECORD_VERSION;
  runId: string;
  createdAt?: string;
  updatedAt?: string;
  inputs: PlanInputs;
  tree: StoredTreeBinding;
  declarations: PlanDeclarations;
  baseline?: Baseline;
  findings: Finding[];
  questions: Question[];
  resolutions: Resolution[];
};

/** Validated version-1 frozen `draft.json` record stored on disk. */
export type FrozenDraftRecord = z.infer<typeof _FROZEN_DRAFT_RECORD_SCHEMA>;

/** Terminal planning decision kind (`approved` or `declined`). */
export type DecisionKind = z.infer<typeof DECISION_KIND_SCHEMA>;

/** Channel through which a decision was submitted (`terminal` or `flag`). */
export type DecisionSource = z.infer<typeof DECISION_SOURCE_SCHEMA>;

/** Workspace scope identity pinned into a `decision.json` record. */
export type DecisionWorkspace = z.infer<typeof _DECISION_WORKSPACE_SCHEMA>;

/** Validated version-1 `decision.json` record stored on disk. */
export type PlanDecisionRecord = z.infer<typeof PLAN_DECISION_RECORD_SCHEMA>;

/** Validated approval receipt yielded only for intact matching approved runs. */
export type ApprovalReceipt = PlanDecisionRecord & {
  decision: "approved";
};

/** Verified on-disk snapshot of a planning run with record identities and hashes. */
export type SavedPlan = {
  runId: string;
  state: PlanState;
  directories: {
    plansDirectoryIdentity: DecimalFileIdentity;
    runDirectoryIdentity: DecimalFileIdentity;
  };
  files: {
    progress: PinnedFileRef;
    draft?: PinnedFileRef;
    decision?: PinnedFileRef;
  };
  progress: PlanProgressRecord;
  draft?: FrozenDraftRecord;
  draftSha256?: string;
  coverage?: CoverageRow[];
  decision?: PlanDecisionRecord;
  receipt?: ApprovalReceipt;
};

/** Optional filesystem overrides injected for deterministic fault tests. */
export type PlanStoreIo = {
  open?: typeof open;
  lstat?: typeof lstat;
  realpath?: typeof realpath;
  mkdir?: typeof mkdir;
  rename?: typeof rename;
  link?: typeof link;
  unlink?: typeof unlink;
  readdir?: typeof readdir;
  rmdir?: typeof rmdir;
};

/** Fully defaulted filesystem operations used by `store.ts` and `decision.ts`. */
export type EffectivePlanStoreIo = {
  open: typeof open;
  lstat: typeof lstat;
  realpath: typeof realpath;
  mkdir: typeof mkdir;
  rename: typeof rename;
  link: typeof link;
  unlink: typeof unlink;
  readdir: typeof readdir;
  rmdir: typeof rmdir;
};

type VerifiedPlanDirectories = {
  birdHome: string;
  plansDirectory: string;
  plansDirectoryIdentity: FileIdentity;
  runDirectory: string;
  runDirectoryIdentity: FileIdentity;
};

/** Active exclusive lock handle bound to one planning run directory. */
export type HeldPlanLock = {
  directories: VerifiedPlanDirectories;
  lockPath: string;
  lockIdentity: FileIdentity;
  markAmbiguous: (stage: string) => void;
};

/** Options accepted by `readPlan`. */
export type ReadPlanOptions = {
  scope: WorkspaceScope;
  id: string;
  io?: Readonly<PlanStoreIo>;
};

/** Options accepted by `saveProgress`. */
export type SaveProgressOptions = {
  scope: WorkspaceScope;
  expected?: Readonly<SavedPlan>;
  progress: Readonly<PlanProgressInput>;
  now?: () => string;
  io?: Readonly<PlanStoreIo>;
  gitEnv?: Record<string, string>;
};

/** Options accepted by `publishDraft`. */
export type PublishDraftOptions = {
  scope: WorkspaceScope;
  expected: Readonly<SavedPlan>;
  draft: Readonly<Draft>;
  now?: () => string;
  io?: Readonly<PlanStoreIo>;
  gitEnv?: Record<string, string>;
};

type PlanDirectoryChainOptions = {
  scope: WorkspaceScope;
  runId: string;
  expectedPlansIdentity?: Readonly<FileIdentity>;
  expectedRunIdentity?: Readonly<FileIdentity>;
  io: EffectivePlanStoreIo;
};

type WithPlanRunLockOptions<TResult> = {
  scope: WorkspaceScope;
  runId: string;
  expectedPlansIdentity?: Readonly<FileIdentity>;
  expectedRunIdentity?: Readonly<FileIdentity>;
  io: EffectivePlanStoreIo;
  operation: (lock: HeldPlanLock) => Promise<TResult>;
};

type PublishExclusivePlanFileOptions = {
  scope: WorkspaceScope;
  runId: string;
  lock: HeldPlanLock;
  fileName: typeof DRAFT_FILENAME | typeof DECISION_FILENAME;
  filePrefix: string;
  payload: Buffer;
  maxBytes: number;
  signal?: AbortSignal;
  io: EffectivePlanStoreIo;
  beforeLink?: () => Promise<void> | void;
};

type SubmitExclusiveLinkOptions = {
  scope: WorkspaceScope;
  runId: string;
  lock: HeldPlanLock;
  tempPath: string;
  targetPath: string;
  filePrefix: string;
  beforeLink?: () => Promise<void> | void;
  signal?: AbortSignal;
  io: EffectivePlanStoreIo;
};

type ReadPlanWithIoOptions = {
  scope: WorkspaceScope;
  id: string;
  expectedPlansIdentity?: Readonly<FileIdentity>;
  expectedRunIdentity?: Readonly<FileIdentity>;
  allowLock?: boolean;
  io: EffectivePlanStoreIo;
};

type RevalidateWorkspaceOptions = {
  scope: WorkspaceScope;
  runId: string;
  tree: Readonly<StoredTreeBinding>;
  declarations: Readonly<PlanDeclarations>;
  baseline: Readonly<Baseline> | undefined;
  targetFiles?: readonly string[];
  io: EffectivePlanStoreIo;
  gitEnv?: Record<string, string>;
};

type AmbiguousPublicationState = {
  isAmbiguous: boolean;
  stage: string;
};

type TempFileWriteOptions = {
  lock: HeldPlanLock;
  filePrefix: string;
  payload: Buffer;
  maxBytes: number;
  io: EffectivePlanStoreIo;
};

type VerifiedDraftRead = {
  draft: FrozenDraftRecord;
  fileRef: PinnedFileRef;
  byteLength: bigint;
  coverage: CoverageRow[];
};

type VerifiedDecisionRead = {
  decision: PlanDecisionRecord;
  fileRef: PinnedFileRef;
  byteLength: bigint;
};

type PostReadIntegrityOptions = {
  scope: WorkspaceScope;
  runId: string;
  directories: VerifiedPlanDirectories;
  progressRef: PinnedFileRef;
  progressBytes: bigint;
  draftResult: VerifiedDraftRead | undefined;
  decisionResult: VerifiedDecisionRead | undefined;
  allowLock: boolean;
  io: EffectivePlanStoreIo;
};

type AssembleSavedPlanOptions = {
  runId: string;
  directories: VerifiedPlanDirectories;
  progress: PlanProgressRecord;
  progressRef: PinnedFileRef;
  draftResult: VerifiedDraftRead | undefined;
  decisionResult: VerifiedDecisionRead | undefined;
};

type ProgressLockUpdateOptions = {
  scope: WorkspaceScope;
  expected: Readonly<SavedPlan>;
  nextRecord: PlanProgressRecord;
  payload: Buffer;
  io: EffectivePlanStoreIo;
  gitEnv?: Record<string, string>;
};

type PublishDraftUnderLockOptions = {
  scope: WorkspaceScope;
  expected: Readonly<SavedPlan>;
  validatedDraft: Readonly<Draft>;
  publishedAt: string;
  lock: HeldPlanLock;
  io: EffectivePlanStoreIo;
  gitEnv?: Record<string, string>;
};

type LockedOperationErrorOptions = {
  scope: WorkspaceScope;
  runId: string;
  lock: HeldPlanLock;
  ambiguous: AmbiguousPublicationState;
  io: EffectivePlanStoreIo;
  error: unknown;
};

/** Allocates a fresh 32-hex planning run ID before the first tree scan. */
export function allocatePlanRunId(): string {
  return _assertValidPlanRunId(generateStorageHexId());
}

/** Validates that `id` is strictly 32 lowercase hex characters. */
function _assertValidPlanRunId(id: string): string {
  if (!PLAN_RUN_ID_PATTERN.test(id)) {
    throw new Error("Invalid planning run identifier: expected 32 hex chars.");
  }
  return id;
}

/** Fills omitted `PlanStoreIo` overrides with `node:fs/promises` defaults. */
export function makeEffectivePlanStoreIo(
  io: Readonly<PlanStoreIo> = {},
): EffectivePlanStoreIo {
  return {
    open: io.open ?? open,
    lstat: io.lstat ?? lstat,
    realpath: io.realpath ?? realpath,
    mkdir: io.mkdir ?? mkdir,
    rename: io.rename ?? rename,
    link: io.link ?? link,
    unlink: io.unlink ?? unlink,
    readdir: io.readdir ?? readdir,
    rmdir: io.rmdir ?? rmdir,
  };
}

/** Encodes a `FileIdentity` into JSON-safe decimal string fields. */
function _toDecimalFileIdentity(
  identity: Readonly<FileIdentity>,
): DecimalFileIdentity {
  return {
    dev: identity.dev.toString(10),
    ino: identity.ino.toString(10),
  };
}

/** Decodes a validated `DecimalFileIdentity` into `bigint` fields. */
export function toFileIdentity(
  identity: Readonly<DecimalFileIdentity>,
): FileIdentity {
  return {
    dev: BigInt(identity.dev),
    ino: BigInt(identity.ino),
  };
}

/** Resolves and validates an ISO-8601 timestamp from an optional clock. */
export function resolvePlanTimestamp(now?: () => string): string {
  const timestamp = now === undefined ? new Date().toISOString() : now();
  if (!isValidIsoTimestamp(timestamp)) {
    throw new Error("Planning store timestamp must be a valid ISO-8601 value.");
  }
  return timestamp;
}

/** Converts pinned `PlanDeclarations` into an M5 `Selection`. */
function _declarationsToSelection(
  declarations: Readonly<PlanDeclarations>,
): Selection {
  const expectedDigest = makeDeclarationDigestFromChecks(declarations.checks);
  if (declarations.checks.length === 0) {
    if (declarations.declarationDigest !== expectedDigest) {
      throw new Error(
        "Empty check declarations digest does not match empty list.",
      );
    }
    return Object.freeze({ kind: "omitted" as const });
  }
  const parsed = parseChecks(JSON.stringify(declarations.checks));
  if (
    parsed.kind !== "declared" ||
    parsed.declarationDigest !== declarations.declarationDigest ||
    expectedDigest !== declarations.declarationDigest
  ) {
    throw new Error("Pinned planning check declarations failed validation.");
  }
  return parsed;
}

/** Verifies `paths` are strictly sorted by UTF-16 code units with no dupes. */
function _assertSortedUniquePaths(
  options: Readonly<{ paths: readonly string[]; label: string }>,
): void {
  options.paths.forEach((current, index) => {
    const previous = index === 0 ? undefined : options.paths[index - 1];
    if (previous !== undefined && !(previous < current)) {
      throw new Error(
        `${options.label} must be strictly sorted without duplicates.`,
      );
    }
  });
}

/** Verifies `TreeBinding` invariants including scope mode and path listing. */
function _assertValidTreeBinding(
  tree: Readonly<z.infer<typeof _TREE_BINDING_SCHEMA>>,
): void {
  if (
    (tree.sourceMode === "git" && tree.git === undefined) ||
    (tree.sourceMode === "plain" && tree.git !== undefined)
  ) {
    throw new Error("Persisted tree binding sourceMode contradicts Git state.");
  }
  _assertSortedUniquePaths({
    paths: tree.initialPaths,
    label: "Tree initialPaths",
  });
  _assertSortedUniquePaths({
    paths: tree.presentPaths,
    label: "Tree presentPaths",
  });
  const initialSet = new Set(tree.initialPaths);
  const allPresentRetained = tree.presentPaths.every((relativePath) => {
    return initialSet.has(relativePath);
  });
  if (!allPresentRetained) {
    throw new Error("Tree presentPaths must be a subset of initialPaths.");
  }
  const expectedListing = buildEligiblePathListing(tree.presentPaths);
  if (JSON.stringify(tree.pathListing) !== JSON.stringify(expectedListing)) {
    throw new Error("Tree pathListing does not match presentPaths.");
  }
}

/** Verifies question order and depth rules (`standard` vs `full`). */
function _assertQuestionsMatchDepth(
  options: Readonly<{ questions: readonly Question[]; depth: PlanningDepth }>,
): void {
  options.questions.forEach((question, index) => {
    if (question.id !== `Q${index + 1}`) {
      throw new Error("Planning questions must be ordered Q1..Qn.");
    }
  });
  if (options.depth === "standard") {
    const hasApproach = options.questions.some((question) => {
      return question.kind !== "clarification";
    });
    if (hasApproach) {
      throw new Error("Standard planning depth forbids approach questions.");
    }
    return;
  }
  const first = options.questions[0];
  if (first === undefined || first.kind !== "approach") {
    throw new Error(
      "Full planning depth requires Q1 to be an approach choice.",
    );
  }
  const hasExtraApproach = options.questions.slice(1).some((question) => {
    return question.kind !== "clarification";
  });
  if (hasExtraApproach) {
    throw new Error("Full planning depth allows only one approach question.");
  }
}

/** Verifies ordered resolutions match questions and assumption provenance. */
function _assertResolutionsMatchQuestions(
  options: Readonly<{
    questions: readonly Question[];
    resolutions: readonly Resolution[];
  }>,
): void {
  const indexById = new Map<string, number>();
  const questionById = new Map<string, Question>();
  options.questions.forEach((question, index) => {
    indexById.set(question.id, index);
    questionById.set(question.id, question);
  });
  let lastIndex = -1;
  options.resolutions.forEach((resolution) => {
    const questionIndex = indexById.get(resolution.questionId);
    const question = questionById.get(resolution.questionId);
    if (questionIndex === undefined || question === undefined) {
      throw new Error("Resolution references an unknown planning question.");
    }
    if (questionIndex <= lastIndex) {
      throw new Error("Resolutions must follow question order without dupes.");
    }
    lastIndex = questionIndex;
    const validOption = question.options.some((option) => {
      return option.id === resolution.optionId;
    });
    if (!validOption) {
      throw new Error("Resolution option does not exist on question.");
    }
    if (
      resolution.source !== "explicit" &&
      (resolution.optionId !== question.recommendedOptionId ||
        resolution.reason !== question.recommendationReason ||
        resolution.changeCondition !== question.changeCondition)
    ) {
      throw new Error("Assumed resolution does not match recommendation.");
    }
  });
}

/** Verifies optional baseline check rows match declared checks in order. */
function _assertBaselineMatchesDeclarations(
  options: Readonly<{
    baseline: Readonly<Baseline> | undefined;
    declarations: Readonly<PlanDeclarations>;
  }>,
): void {
  if (options.baseline === undefined) {
    return;
  }
  if (options.declarations.checks.length === 0) {
    throw new Error("Pinned baseline requires declared checks.");
  }
  const rowIds = options.baseline.rows.map((row) => {
    return row.id;
  });
  const checkIds = options.declarations.checks.map((check) => {
    return check.id;
  });
  if (JSON.stringify(rowIds) !== JSON.stringify(checkIds)) {
    throw new Error("Pinned baseline rows do not match declared check IDs.");
  }
}

/** Runs all cross-field semantic checks on a parsed `PlanProgressRecord`. */
function _assertProgressSemantics(
  options: Readonly<{
    progress: Readonly<PlanProgressRecord>;
    expectedRunId: string;
  }>,
): void {
  const { progress, expectedRunId } = options;
  if (
    progress.runId !== expectedRunId ||
    progress.tree.runId !== expectedRunId
  ) {
    throw new Error("Planning progress runId does not match run directory.");
  }
  _assertValidTreeBinding(progress.tree);
  _declarationsToSelection(progress.declarations);
  if (
    progress.declarations.declarationDigest !== progress.tree.declarationDigest
  ) {
    throw new Error(
      "Planning progress declarations digest does not match tree binding.",
    );
  }
  _assertBaselineMatchesDeclarations({
    baseline: progress.baseline,
    declarations: progress.declarations,
  });
  _assertQuestionsMatchDepth({
    questions: progress.questions,
    depth: progress.inputs.depth,
  });
  _assertResolutionsMatchQuestions({
    questions: progress.questions,
    resolutions: progress.resolutions,
  });
  if (
    progress.draftPin !== undefined &&
    progress.resolutions.length !== progress.questions.length
  ) {
    throw new Error(
      "Progress cannot pin a draft while planning questions remain unresolved.",
    );
  }
}

/** Derives controller-bound `selectedApproach` from full-depth Q1 resolution. */
function _deriveSelectedApproach(
  progress: Readonly<PlanProgressRecord>,
): SelectedApproach | undefined {
  if (progress.inputs.depth === "standard") {
    return undefined;
  }
  const question = progress.questions[0];
  const resolution = progress.resolutions.find((entry) => {
    return entry.questionId === "Q1";
  });
  if (
    question === undefined ||
    question.id !== "Q1" ||
    question.kind !== "approach" ||
    resolution === undefined
  ) {
    throw new Error("Full-depth draft requires a resolved Q1 approach choice.");
  }
  const option = question.options.find((entry) => {
    return entry.id === resolution.optionId;
  });
  if (option === undefined) {
    throw new Error("Resolved Q1 option is missing from question Q1.");
  }
  return {
    questionId: "Q1",
    optionId: option.id,
    label: option.label,
    consequences: option.consequences,
    source: resolution.source,
  };
}

/** Derives controller-bound assumptions list from dismissed/defaulted picks. */
function _deriveAssumptions(
  progress: Readonly<PlanProgressRecord>,
): PlanAssumption[] {
  const questionById = new Map<string, Question>();
  progress.questions.forEach((question) => {
    questionById.set(question.id, question);
  });
  return progress.resolutions.flatMap((resolution) => {
    if (resolution.source === "explicit") {
      return [];
    }
    const question = questionById.get(resolution.questionId);
    const option = question?.options.find((entry) => {
      return entry.id === resolution.optionId;
    });
    if (question === undefined || option === undefined) {
      throw new Error("Assumed resolution does not match saved question.");
    }
    return [
      {
        questionId: question.id,
        kind: question.kind,
        prompt: question.prompt,
        optionId: option.id,
        label: option.label,
        consequences: option.consequences,
        source: resolution.source,
        reason: resolution.reason,
        changeCondition: resolution.changeCondition,
      },
    ];
  });
}

/** Validates a `Draft` against `DRAFT_SCHEMA` and declared check IDs. */
function _validateDraftAgainstChecks(
  options: Readonly<{ draft: Readonly<Draft>; checks: readonly Check[] }>,
): Draft {
  const validated = DRAFT_SCHEMA.parse(options.draft);
  const allowedCheckIds = new Set(
    options.checks.map((check) => {
      return check.id;
    }),
  );
  validated.plan.tasks.forEach((task) => {
    task.links.forEach((linkEntry) => {
      if ("checkId" in linkEntry && !allowedCheckIds.has(linkEntry.checkId)) {
        throw new Error(
          `Draft task ${task.id} references undeclared check ${linkEntry.checkId}.`,
        );
      }
    });
  });
  return validated;
}

type SharedFrozenSnapshotSource = {
  runId: string;
  inputs: PlanInputs;
  tree: StoredTreeBinding;
  declarations: PlanDeclarations;
  baseline?: Baseline;
  findings: Finding[];
  questions: Question[];
  resolutions: Resolution[];
  selectedApproach?: SelectedApproach;
  assumptions: PlanAssumption[];
};

/** Builds a canonical comparison snapshot of progress/draft shared fields. */
function _buildSharedFrozenSnapshot(
  source: Readonly<SharedFrozenSnapshotSource>,
): string {
  return JSON.stringify({
    runId: source.runId,
    inputs: source.inputs,
    tree: source.tree,
    declarations: source.declarations,
    baseline: source.baseline,
    findings: source.findings,
    questions: source.questions,
    resolutions: source.resolutions,
    selectedApproach: source.selectedApproach,
    assumptions: source.assumptions,
  });
}

/** Cross-validates a frozen `draft.json` against `progress.json`. */
function _assertFrozenDraftMatchesProgress(
  options: Readonly<{
    progress: Readonly<PlanProgressRecord>;
    draft: Readonly<FrozenDraftRecord>;
  }>,
): void {
  const { progress, draft } = options;
  _validateDraftAgainstChecks({
    draft: {
      version: PLANNING_RECORD_VERSION,
      spec: draft.spec,
      plan: draft.plan,
    },
    checks: progress.declarations.checks,
  });
  if (draft.spec.goal !== progress.inputs.goal) {
    throw new Error("Frozen draft spec goal does not match controller goal.");
  }
  const expectedSnapshot = _buildSharedFrozenSnapshot({
    ...progress,
    selectedApproach: _deriveSelectedApproach(progress),
    assumptions: _deriveAssumptions(progress),
  });
  if (_buildSharedFrozenSnapshot(draft) !== expectedSnapshot) {
    throw new Error("Frozen draft contents do not match pinned progress.");
  }
}

/** Creates expected `DecisionWorkspace` from a `StoredTreeBinding`. */
export function createDecisionWorkspaceFromTree(
  tree: Readonly<StoredTreeBinding>,
): DecisionWorkspace {
  return {
    cwd: tree.cwd,
    cwdIdentity: { ...tree.cwdIdentity },
    sourceMode: tree.sourceMode,
    ...(tree.git !== undefined
      ? {
          git: {
            topLevel: tree.git.topLevel,
            gitDir: tree.git.gitDir,
            gitCommonDir: tree.git.gitCommonDir,
            identities: tree.git.identities.map((identity) => {
              return { dev: identity.dev, ino: identity.ino };
            }),
          },
        }
      : {}),
  };
}

/** Cross-validates a `decision.json` record against progress and draft pin. */
function _assertDecisionMatchesPlan(
  options: Readonly<{
    progress: Readonly<PlanProgressRecord>;
    draftPin: Readonly<PinnedFileRef>;
    decision: Readonly<PlanDecisionRecord>;
  }>,
): void {
  const { progress, draftPin, decision } = options;
  if (decision.runId !== progress.runId) {
    throw new Error("Decision record runId does not match planning run.");
  }
  if (decision.draftSha256 !== draftPin.sha256) {
    throw new Error(
      "Decision record draftSha256 does not match pinned draft bytes.",
    );
  }
  if (decision.treeDigest !== progress.tree.digest) {
    throw new Error(
      "Decision record treeDigest does not match pinned workspace tree.",
    );
  }
  const expectedWorkspace = createDecisionWorkspaceFromTree(progress.tree);
  if (
    JSON.stringify(decision.workspace) !== JSON.stringify(expectedWorkspace)
  ) {
    throw new Error(
      "Decision record workspace identity does not match pinned tree.",
    );
  }
}

/** Verifies canonical owned `birdHome` matches `scope.birdHomeIdentity`. */
async function _assertOwnedBirdHome(
  options: Readonly<{ scope: WorkspaceScope; io: EffectivePlanStoreIo }>,
): Promise<string> {
  const { scope, io } = options;
  if (scope.birdHomeIdentity === undefined) {
    throw new Error(
      `Planning storage requires an existing validated birdHome. ${_NEW_RUN_REMEDY}`,
    );
  }
  const canonicalHome = await getSafeRealDirectoryFromPath({
    path: scope.birdHome,
    label: "birdHome",
  });
  const liveRealHome = await io.realpath(scope.birdHome);
  if (canonicalHome !== scope.birdHome || liveRealHome !== scope.birdHome) {
    throw new Error("Unsafe birdHome: canonical path drifted.");
  }
  const stats = await io.lstat(canonicalHome, { bigint: true });
  const modeBits = Number(stats.mode & 0o7777n);
  if (
    stats.isSymbolicLink() ||
    !stats.isDirectory() ||
    (typeof process.getuid === "function" &&
      stats.uid !== BigInt(process.getuid())) ||
    ((modeBits & 0o002) !== 0 && (modeBits & 0o1000) === 0) ||
    !areIdentitiesEqual({
      left: { dev: stats.dev, ino: stats.ino },
      right: scope.birdHomeIdentity,
    })
  ) {
    throw new Error(
      "Unsafe birdHome: owner, permissions, or identity drifted.",
    );
  }
  return canonicalHome;
}

/** Validates `<birdHome>/plans/<runId>` as private `0700` real directories. */
async function _assertPlanDirectoryChain(
  options: Readonly<PlanDirectoryChainOptions>,
): Promise<VerifiedPlanDirectories> {
  const runId = _assertValidPlanRunId(options.runId);
  const birdHome = await _assertOwnedBirdHome({
    scope: options.scope,
    io: options.io,
  });
  const plansDirectory = join(birdHome, "plans");
  const plansDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: plansDirectory,
    label: "plans directory",
    expectedIdentity: options.expectedPlansIdentity,
    io: options.io,
  });
  const runDirectory = join(plansDirectory, runId);
  if (
    dirname(runDirectory) !== plansDirectory ||
    basename(runDirectory) !== runId
  ) {
    throw new Error("Unsafe plan directory: must reside directly under plans.");
  }
  const runDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: runDirectory,
    label: "plan run directory",
    expectedIdentity: options.expectedRunIdentity,
    io: options.io,
  });
  return {
    birdHome,
    plansDirectory,
    plansDirectoryIdentity,
    runDirectory,
    runDirectoryIdentity,
  };
}

/** Fails closed if `.publication-blocked` exists or cannot be inspected. */
async function _assertNoBlockingMarker(
  options: Readonly<{
    runDirectory: string;
    runId: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  const markerPath = join(options.runDirectory, BLOCKING_MARKER_FILENAME);
  try {
    await options.io.lstat(markerPath, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return;
    }
    throw new Error(
      `Failed to inspect blocking marker for run ${options.runId}. ${_NEW_RUN_REMEDY}`,
      { cause: error },
    );
  }
  throw new Error(
    `Planning run ${options.runId} is blocked after an interrupted publication or uncertain sync. ${_NEW_RUN_REMEDY}`,
  );
}

/** Verifies `dirHandle` stats remain a real owned `0700` directory. */
function _assertPrivateDirectoryHandleStats(
  options: Readonly<{
    stats: BigIntStats;
    label: string;
    expectedIdentity: Readonly<FileIdentity>;
  }>,
): void {
  const { stats, label, expectedIdentity } = options;
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Unsafe ${label}: handle is not a real directory.`);
  }
  if (
    typeof process.getuid === "function" &&
    stats.uid !== BigInt(process.getuid())
  ) {
    throw new Error(`Unsafe ${label}: unexpected directory owner.`);
  }
  const modeBits = Number(stats.mode & 0o7777n);
  if ((modeBits & 0o6077) !== 0 || (modeBits & 0o700) !== 0o700) {
    throw new Error(`Unsafe ${label}: directory permissions must be 0700.`);
  }
  if (
    !areIdentitiesEqual({
      left: { dev: stats.dev, ino: stats.ino },
      right: expectedIdentity,
    })
  ) {
    throw new Error(`Unsafe ${label}: directory handle identity drifted.`);
  }
}

/** Opens and fsyncs a private directory handle, verifying its identity. */
async function _syncPrivateDirectory(
  options: Readonly<{
    directoryPath: string;
    expectedIdentity: Readonly<FileIdentity>;
    label: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  const openFlags =
    fsConstants.O_RDONLY |
    fsConstants.O_NOFOLLOW |
    (fsConstants.O_DIRECTORY ?? 0);
  const directoryHandle = await options.io.open(
    options.directoryPath,
    openFlags,
  );
  try {
    const handleStats = await directoryHandle.stat({ bigint: true });
    _assertPrivateDirectoryHandleStats({
      stats: handleStats,
      label: options.label,
      expectedIdentity: options.expectedIdentity,
    });
    await directoryHandle.sync();
  } finally {
    await directoryHandle.close();
  }
}

/** Best-effort opens, verifies, writes, and syncs `.publication-blocked`. */
async function _writeBlockingMarkerFile(
  options: Readonly<{
    markerPath: string;
    payload: Buffer;
    io: EffectivePlanStoreIo;
  }>,
): Promise<boolean> {
  const flags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW;
  let handle: FileHandle | undefined;
  try {
    handle = await options.io.open(
      options.markerPath,
      flags,
      _PRIVATE_FILE_MODE,
    );
    assertPrivateRegularFileStats({
      stats: await handle.stat({ bigint: true }),
      label: "planning blocking marker",
    });
    await _writeAllTempBytes({ fileHandle: handle, payload: options.payload });
    await handle.sync();
    return true;
  } catch {
    return false;
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => {
        return undefined;
      });
    }
  }
}

/** Encodes the JSON payload written into `.publication-blocked`. */
function _buildBlockingMarkerPayload(
  options: Readonly<{ runId: string; stage: string }>,
): Buffer {
  return Buffer.from(
    `${JSON.stringify({
      version: PLANNING_RECORD_VERSION,
      runId: options.runId,
      stage: options.stage,
      recordedAt: new Date().toISOString(),
    })}\n`,
    "utf8",
  );
}

/** Verifies `directories` still match expected identities without throwing. */
async function _isPlanDirectoryChainIntact(
  options: Readonly<{
    scope: WorkspaceScope;
    directories: VerifiedPlanDirectories;
    runId: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<boolean> {
  try {
    await _assertPlanDirectoryChain({
      scope: options.scope,
      runId: options.runId,
      expectedPlansIdentity: options.directories.plansDirectoryIdentity,
      expectedRunIdentity: options.directories.runDirectoryIdentity,
      io: options.io,
    });
    return true;
  } catch {
    return false;
  }
}

/** Syncs `runDirectory` and confirms `.publication-blocked` is intact. */
async function _syncAndVerifyBlockingMarker(
  options: Readonly<{
    scope: WorkspaceScope;
    directories: VerifiedPlanDirectories;
    runId: string;
    markerPath: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<boolean> {
  try {
    await _syncPrivateDirectory({
      directoryPath: options.directories.runDirectory,
      expectedIdentity: options.directories.runDirectoryIdentity,
      label: "plan run directory",
      io: options.io,
    });
  } catch {
    return false;
  }
  if (!(await _isPlanDirectoryChainIntact(options))) {
    return false;
  }
  try {
    const markerStats = await options.io.lstat(options.markerPath, {
      bigint: true,
    });
    assertPrivateRegularFileStats({
      stats: markerStats,
      label: "planning blocking marker",
    });
    return true;
  } catch {
    return false;
  }
}

/** Verifies parent dir chain, writes, and fsyncs `.publication-blocked`. */
async function _recordBlockingMarker(
  options: Readonly<{
    scope: WorkspaceScope;
    directories: VerifiedPlanDirectories;
    runId: string;
    stage: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<boolean> {
  if (!(await _isPlanDirectoryChainIntact(options))) {
    return false;
  }
  const markerPath = join(
    options.directories.runDirectory,
    BLOCKING_MARKER_FILENAME,
  );
  const wroteAndSynced = await _writeBlockingMarkerFile({
    markerPath,
    payload: _buildBlockingMarkerPayload({
      runId: options.runId,
      stage: options.stage,
    }),
    io: options.io,
  });
  if (!wroteAndSynced) {
    return false;
  }
  return _syncAndVerifyBlockingMarker({ ...options, markerPath });
}

/** Verifies `.lock` and the parent directory chain match held identities. */
async function _assertHeldLockIntact(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    lock: HeldPlanLock;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  await _assertPlanDirectoryChain({
    scope: options.scope,
    runId: options.runId,
    expectedPlansIdentity: options.lock.directories.plansDirectoryIdentity,
    expectedRunIdentity: options.lock.directories.runDirectoryIdentity,
    io: options.io,
  });
  const lockStats = await options.io.lstat(options.lock.lockPath, {
    bigint: true,
  });
  assertPrivateRegularFileStats({
    stats: lockStats,
    label: "planning run lock",
    expectedIdentity: options.lock.lockIdentity,
    expectedSize: 0n,
  });
}

/** Verifies no leftover lock, temporary, blocking, or unexpected files exist. */
async function _assertCleanRunDirectoryEntries(
  options: Readonly<{
    runDirectory: string;
    runId: string;
    allowLock: boolean;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  const entries = await options.io.readdir(options.runDirectory);
  const allowedEntries = new Set<string>(
    options.allowLock
      ? [LOCK_FILENAME, PROGRESS_FILENAME, DRAFT_FILENAME, DECISION_FILENAME]
      : [PROGRESS_FILENAME, DRAFT_FILENAME, DECISION_FILENAME],
  );
  const unexpected = entries.find((entry) => {
    return !allowedEntries.has(entry);
  });
  if (unexpected !== undefined) {
    throw new Error(
      `Planning run ${options.runId} contains blocking, lock, or interrupted artifact ${unexpected}. ${_NEW_RUN_REMEDY}`,
    );
  }
}

/** Opens `.lock` exclusively with `O_CREAT | O_EXCL | O_NOFOLLOW`. */
async function _openExclusiveLockFile(
  options: Readonly<{
    lockPath: string;
    runId: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<FileHandle> {
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_NOFOLLOW;
  try {
    return await options.io.open(
      options.lockPath,
      openFlags,
      _PRIVATE_FILE_MODE,
    );
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "EEXIST") {
      throw new Error(
        `Planning run ${options.runId} is locked by another writer or stale lock. ${_NEW_RUN_REMEDY}`,
        { cause: error },
      );
    }
    throw new Error("Failed to acquire exclusive planning run lock.", {
      cause: error,
    });
  }
}

/** Acquires and verifies the exclusive `.lock` file without stealing locks. */
async function _acquireRunLock(
  options: Readonly<{
    runId: string;
    directories: VerifiedPlanDirectories;
    io: EffectivePlanStoreIo;
  }>,
): Promise<{ lockPath: string; lockIdentity: FileIdentity }> {
  await _assertNoBlockingMarker({
    runDirectory: options.directories.runDirectory,
    runId: options.runId,
    io: options.io,
  });
  const lockPath = join(options.directories.runDirectory, LOCK_FILENAME);
  const lockHandle = await _openExclusiveLockFile({
    lockPath,
    runId: options.runId,
    io: options.io,
  });
  try {
    const [handleStats, pathStats] = await Promise.all([
      lockHandle.stat({ bigint: true }),
      options.io.lstat(lockPath, { bigint: true }),
    ]);
    const lockIdentity = assertPrivateRegularFileStats({
      stats: handleStats,
      label: "planning run lock handle",
      expectedSize: 0n,
    });
    assertPrivateRegularFileStats({
      stats: pathStats,
      label: "planning run lock path",
      expectedIdentity: lockIdentity,
      expectedSize: 0n,
    });
    return { lockPath, lockIdentity };
  } finally {
    await lockHandle.close().catch(() => {
      return undefined;
    });
  }
}

/** Verifies held lock identity before unlinking `.lock`. */
async function _releaseRunLock(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    lock: HeldPlanLock;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  await _assertHeldLockIntact(options);
  await options.io.unlink(options.lock.lockPath);
}

/** Handles locked-operation failure, recording blocking marker if ambiguous. */
async function _handleLockedOperationError(
  options: Readonly<LockedOperationErrorOptions>,
): Promise<never> {
  const { scope, runId, lock, ambiguous, io, error } = options;
  if (ambiguous.isAmbiguous) {
    const markerRecorded = await _recordBlockingMarker({
      scope,
      directories: lock.directories,
      runId,
      stage: ambiguous.stage,
      io,
    });
    if (markerRecorded) {
      await _releaseRunLock({ scope, runId, lock, io }).catch(() => {
        return undefined;
      });
    }
    throw new Error(
      `Planning run ${runId} blocked during ${ambiguous.stage}. ${_NEW_RUN_REMEDY}`,
      { cause: error },
    );
  }
  await _releaseRunLock({ scope, runId, lock, io }).catch(() => {
    return undefined;
  });
  throw error;
}

/** Creates a `HeldPlanLock` handle tracking ambiguous publication state. */
function _createHeldPlanLock(
  options: Readonly<{
    directories: VerifiedPlanDirectories;
    lockPath: string;
    lockIdentity: FileIdentity;
    ambiguous: AmbiguousPublicationState;
  }>,
): HeldPlanLock {
  return {
    directories: options.directories,
    lockPath: options.lockPath,
    lockIdentity: options.lockIdentity,
    markAmbiguous: (stage) => {
      options.ambiguous.isAmbiguous = true;
      options.ambiguous.stage = stage;
    },
  };
}

/** Verifies lock state, executes `operation`, and releases the run lock. */
async function _executeUnderHeldLock<TResult>(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    lock: HeldPlanLock;
    io: EffectivePlanStoreIo;
    operation: (lock: HeldPlanLock) => Promise<TResult>;
  }>,
): Promise<TResult> {
  await _assertHeldLockIntact({
    scope: options.scope,
    runId: options.runId,
    lock: options.lock,
    io: options.io,
  });
  await _assertCleanRunDirectoryEntries({
    runDirectory: options.lock.directories.runDirectory,
    runId: options.runId,
    allowLock: true,
    io: options.io,
  });
  const result = await options.operation(options.lock);
  await _releaseRunLock({
    scope: options.scope,
    runId: options.runId,
    lock: options.lock,
    io: options.io,
  });
  return result;
}

/**
 * Serializes one mutating planning operation under the exclusive per-run lock,
 * retaining `.publication-blocked` whenever an outcome becomes ambiguous.
 */
export async function withPlanRunLock<TResult>(
  options: Readonly<WithPlanRunLockOptions<TResult>>,
): Promise<TResult> {
  const directories = await _assertPlanDirectoryChain({
    scope: options.scope,
    runId: options.runId,
    expectedPlansIdentity: options.expectedPlansIdentity,
    expectedRunIdentity: options.expectedRunIdentity,
    io: options.io,
  });
  const { lockPath, lockIdentity } = await _acquireRunLock({
    runId: options.runId,
    directories,
    io: options.io,
  });
  const ambiguous: AmbiguousPublicationState = {
    isAmbiguous: false,
    stage: "publication",
  };
  const lock = _createHeldPlanLock({
    directories,
    lockPath,
    lockIdentity,
    ambiguous,
  });
  try {
    return await _executeUnderHeldLock({
      scope: options.scope,
      runId: options.runId,
      lock,
      io: options.io,
      operation: options.operation,
    });
  } catch (error: unknown) {
    return _handleLockedOperationError({
      scope: options.scope,
      runId: options.runId,
      lock,
      ambiguous,
      io: options.io,
      error,
    });
  }
}

/** Recursively writes every byte of `payload`, rejecting zero or over writes. */
async function _writeAllTempBytes(
  options: Readonly<{
    fileHandle: FileHandle;
    payload: Buffer;
    offset?: number;
  }>,
): Promise<void> {
  const { fileHandle, payload, offset = 0 } = options;
  const remaining = payload.byteLength - offset;
  if (remaining <= 0) {
    return;
  }
  const { bytesWritten } = await fileHandle.write(payload, offset, remaining);
  if (
    !Number.isInteger(bytesWritten) ||
    bytesWritten <= 0 ||
    bytesWritten > remaining
  ) {
    throw new Error("Short or invalid write while writing planning file.");
  }
  return _writeAllTempBytes({
    fileHandle,
    payload,
    offset: offset + bytesWritten,
  });
}

/** Closes an open temp handle and unlinks it, marking ambiguous on failure. */
async function _cleanupFailedTempFile(
  options: Readonly<{
    handle: FileHandle | undefined;
    tempPath: string;
    wasCreated: boolean;
    lock: HeldPlanLock;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  if (options.handle !== undefined) {
    await options.handle.close().catch(() => {
      return undefined;
    });
  }
  if (!options.wasCreated) {
    return;
  }
  try {
    await options.io.unlink(options.tempPath);
  } catch {
    options.lock.markAmbiguous("temp-cleanup");
  }
}

/** Verifies synced temp handle and path stats match identity and byte length. */
async function _verifySyncedTempStats(
  options: Readonly<{
    handle: FileHandle;
    tempPath: string;
    filePrefix: string;
    identity: FileIdentity;
    expectedSize: bigint;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  const [afterHandleStats, afterPathStats] = await Promise.all([
    options.handle.stat({ bigint: true }),
    options.io.lstat(options.tempPath, { bigint: true }),
  ]);
  assertPrivateRegularFileStats({
    stats: afterHandleStats,
    label: `planning ${options.filePrefix} temp handle`,
    expectedIdentity: options.identity,
    expectedSize: options.expectedSize,
  });
  assertPrivateRegularFileStats({
    stats: afterPathStats,
    label: `planning ${options.filePrefix} temp path`,
    expectedIdentity: options.identity,
    expectedSize: options.expectedSize,
  });
}

/** Writes all bytes to an open temp handle, syncs it, and checks stats. */
async function _writeSyncAndVerifyTempHandle(
  options: Readonly<{
    handle: FileHandle;
    tempPath: string;
    filePrefix: string;
    payload: Buffer;
    io: EffectivePlanStoreIo;
  }>,
): Promise<FileIdentity> {
  const identity = assertPrivateRegularFileStats({
    stats: await options.handle.stat({ bigint: true }),
    label: `planning ${options.filePrefix} temp file`,
    expectedSize: 0n,
  });
  await _writeAllTempBytes({
    fileHandle: options.handle,
    payload: options.payload,
  });
  await options.handle.sync();
  await _verifySyncedTempStats({
    handle: options.handle,
    tempPath: options.tempPath,
    filePrefix: options.filePrefix,
    identity,
    expectedSize: BigInt(options.payload.byteLength),
    io: options.io,
  });
  return identity;
}

/** Writes, verifies, syncs, and closes an exclusive same-directory temp file. */
async function _writeSyncedTempFile(
  options: Readonly<TempFileWriteOptions>,
): Promise<{ tempPath: string; identity: FileIdentity }> {
  if (options.payload.byteLength > options.maxBytes) {
    throw new Error(
      `Planning ${options.filePrefix} exceeds ${options.maxBytes} byte cap.`,
    );
  }
  const tempPath = join(
    options.lock.directories.runDirectory,
    `.${options.filePrefix}-${generateStorageHexId()}.tmp`,
  );
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_NOFOLLOW;
  let handle: FileHandle | undefined;
  let wasCreated = false;
  try {
    handle = await options.io.open(tempPath, openFlags, _PRIVATE_FILE_MODE);
    wasCreated = true;
    const identity = await _writeSyncAndVerifyTempHandle({
      handle,
      tempPath,
      filePrefix: options.filePrefix,
      payload: options.payload,
      io: options.io,
    });
    const toClose = handle;
    handle = undefined;
    await toClose.close();
    return { tempPath, identity };
  } catch (error: unknown) {
    await _cleanupFailedTempFile({
      handle,
      tempPath,
      wasCreated,
      lock: options.lock,
      io: options.io,
    });
    throw error;
  }
}

/** Syncs `runDirectory`, verifies published path stats, and hashes payload. */
async function _syncAndVerifyPublishedFile(
  options: Readonly<{
    runDirectory: string;
    runDirectoryIdentity: FileIdentity;
    targetPath: string;
    label: string;
    identity: FileIdentity;
    payload: Buffer;
    io: EffectivePlanStoreIo;
  }>,
): Promise<{ identity: FileIdentity; sha256: string }> {
  await _syncPrivateDirectory({
    directoryPath: options.runDirectory,
    expectedIdentity: options.runDirectoryIdentity,
    label: "plan run directory",
    io: options.io,
  });
  const publishedStats = await options.io.lstat(options.targetPath, {
    bigint: true,
  });
  assertPrivateRegularFileStats({
    stats: publishedStats,
    label: options.label,
    expectedIdentity: options.identity,
    expectedSize: BigInt(options.payload.byteLength),
  });
  return {
    identity: options.identity,
    sha256: createHash("sha256").update(options.payload).digest("hex"),
  };
}

/** Runs pre-publish checks and cleans up the temp file cleanly on failure. */
async function _assertReadyBeforePublish(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    lock: HeldPlanLock;
    tempPath: string;
    beforePublish?: () => Promise<void> | void;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  try {
    await options.beforePublish?.();
    await _assertHeldLockIntact({
      scope: options.scope,
      runId: options.runId,
      lock: options.lock,
      io: options.io,
    });
  } catch (error: unknown) {
    await _cleanupFailedTempFile({
      handle: undefined,
      tempPath: options.tempPath,
      wasCreated: true,
      lock: options.lock,
      io: options.io,
    });
    throw error;
  }
}

/** Atomically replaces `progress.json` via synced temp, rename, and dir sync. */
async function _replaceProgressAtomically(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    lock: HeldPlanLock;
    payload: Buffer;
    io: EffectivePlanStoreIo;
  }>,
): Promise<{ identity: FileIdentity; sha256: string }> {
  const { tempPath, identity } = await _writeSyncedTempFile({
    lock: options.lock,
    filePrefix: "progress",
    payload: options.payload,
    maxBytes: MAX_PROGRESS_BYTES,
    io: options.io,
  });
  await _assertReadyBeforePublish({
    scope: options.scope,
    runId: options.runId,
    lock: options.lock,
    tempPath,
    io: options.io,
  });
  const targetPath = join(
    options.lock.directories.runDirectory,
    PROGRESS_FILENAME,
  );
  options.lock.markAmbiguous("progress-publish");
  await options.io.rename(tempPath, targetPath);
  return _syncAndVerifyPublishedFile({
    runDirectory: options.lock.directories.runDirectory,
    runDirectoryIdentity: options.lock.directories.runDirectoryIdentity,
    targetPath,
    label: "planning progress",
    identity,
    payload: options.payload,
    io: options.io,
  });
}

/**
 * Runs pre-link validations, samples `signal` synchronously inside temp-file
 * cleanup protection, and submits the exclusive `link()` commit point.
 */
async function _validateAndSubmitExclusiveLink(
  options: Readonly<SubmitExclusiveLinkOptions>,
): Promise<void> {
  let linkPromise: Promise<void>;
  let submitted = false;
  try {
    await options.beforeLink?.();
    await _assertHeldLockIntact({
      scope: options.scope,
      runId: options.runId,
      lock: options.lock,
      io: options.io,
    });
    if (options.signal?.aborted) {
      throw new Error(
        `Planning ${options.filePrefix} cancelled before publication.`,
        { cause: options.signal.reason },
      );
    }
    options.lock.markAmbiguous(`${options.filePrefix}-publish`);
    submitted = true;
    linkPromise = options.io.link(options.tempPath, options.targetPath);
  } catch (error: unknown) {
    if (!submitted) {
      await _cleanupFailedTempFile({
        handle: undefined,
        tempPath: options.tempPath,
        wasCreated: true,
        lock: options.lock,
        io: options.io,
      });
    }
    throw error;
  }
  await linkPromise;
}

/**
 * Publishes an immutable private file (`draft.json` or `decision.json`)
 * exclusively under the held lock via synced temp file, `link`, `unlink`, and
 * directory sync without ever overwriting an existing target.
 *
 * The synchronous `link()` submission after final lock validation is the
 * publication commit point: cancellations sampled before it clean up the temp
 * file without creating the target or blocking marker.
 */
export async function publishExclusivePlanFile(
  options: Readonly<PublishExclusivePlanFileOptions>,
): Promise<{ identity: FileIdentity; sha256: string }> {
  const { tempPath, identity } = await _writeSyncedTempFile({
    lock: options.lock,
    filePrefix: options.filePrefix,
    payload: options.payload,
    maxBytes: options.maxBytes,
    io: options.io,
  });
  const targetPath = join(
    options.lock.directories.runDirectory,
    options.fileName,
  );
  await _validateAndSubmitExclusiveLink({
    scope: options.scope,
    runId: options.runId,
    lock: options.lock,
    tempPath,
    targetPath,
    filePrefix: options.filePrefix,
    beforeLink: options.beforeLink,
    signal: options.signal,
    io: options.io,
  });
  await options.io.unlink(tempPath);
  return _syncAndVerifyPublishedFile({
    runDirectory: options.lock.directories.runDirectory,
    runDirectoryIdentity: options.lock.directories.runDirectoryIdentity,
    targetPath,
    label: `planning ${options.filePrefix}`,
    identity,
    payload: options.payload,
    io: options.io,
  });
}

/** Rejects duplicate or forbidden (`__proto__`) keys in validated JSON text. */
function _assertSafeJsonObjectKeys(text: string): void {
  const stack: JsonContainerState[] = [];
  Array.from(text.matchAll(_JSON_TOKEN_PATTERN)).forEach((match) => {
    const token = match[0];
    if (token === "{") {
      stack.push({ kind: "object", expectKey: true, keys: new Set() });
      return;
    }
    if (token === "[") {
      stack.push({ kind: "array" });
      return;
    }
    if (token === "}" || token === "]") {
      stack.pop();
      return;
    }
    const current = stack[stack.length - 1];
    if (current === undefined || current.kind !== "object") {
      return;
    }
    if (token === ",") {
      current.expectKey = true;
      return;
    }
    if (token === ":") {
      current.expectKey = false;
      return;
    }
    if (current.expectKey && token.startsWith('"')) {
      const decodedKey: unknown = JSON.parse(token);
      if (
        typeof decodedKey !== "string" ||
        !isWellFormedUtf16(decodedKey) ||
        decodedKey === "__proto__" ||
        current.keys.has(decodedKey)
      ) {
        throw new Error(
          "JSON object contains a duplicate, invalid, or forbidden key.",
        );
      }
      current.keys.add(decodedKey);
      current.expectKey = false;
    }
  });
}

/** Decodes strict UTF-8 JSON bytes into a plain object without duplicate keys. */
function _decodeStrictJsonObject(
  options: Readonly<{ rawBytes: Buffer; label: string }>,
): Record<string, unknown> {
  const text = (() => {
    try {
      return _STRICT_UTF8_DECODER.decode(options.rawBytes);
    } catch (error: unknown) {
      throw new Error(`Invalid ${options.label}: malformed UTF-8 bytes.`, {
        cause: error,
      });
    }
  })();
  if (!isWellFormedUtf16(text)) {
    throw new Error(`Invalid ${options.label}: unpaired UTF-16 surrogate.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error: unknown) {
    throw new Error(`Invalid ${options.label}: malformed JSON.`, {
      cause: error,
    });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid ${options.label}: expected a JSON object.`);
  }
  _assertSafeJsonObjectKeys(text);
  return parsed as Record<string, unknown>;
}

/** Asserts that `filePath` does not exist on disk without following links. */
export async function assertPlanFileAbsent(
  options: Readonly<{
    filePath: string;
    label: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  try {
    await options.io.lstat(options.filePath, { bigint: true });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return;
    }
    throw new Error(`Failed to inspect ${options.label}.`, { cause: error });
  }
  throw new Error(
    `Unsafe planning run: found unreferenced or unexpected ${options.label}. ${_NEW_RUN_REMEDY}`,
  );
}

/** Checks whether `filePath` exists (`ENOENT` returns `false`, others throw). */
async function _doesFileExist(
  options: Readonly<{ filePath: string; io: EffectivePlanStoreIo }>,
): Promise<boolean> {
  try {
    await options.io.lstat(options.filePath, { bigint: true });
    return true;
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "ENOENT") {
      return false;
    }
    throw error;
  }
}

/** Verifies `scope` matches the run's persisted canonical cwd and inode. */
export function assertScopeMatchesPlanCwd(
  options: Readonly<{
    scope: WorkspaceScope;
    tree: Readonly<StoredTreeBinding>;
  }>,
): void {
  const { scope, tree } = options;
  if (
    scope.cwd !== tree.cwd ||
    !areIdentitiesEqual({
      left: scope.cwdIdentity,
      right: toFileIdentity(tree.cwdIdentity),
    })
  ) {
    throw new Error(
      `Crossed workspace cwd: planning run belongs to another directory. ${_NEW_RUN_REMEDY}`,
    );
  }
}

/** Decodes, validates, and derives coverage from verified draft bytes. */
function _decodeAndVerifyDraftBytes(
  options: Readonly<{
    rawBytes: Buffer;
    sha256: string;
    identity: FileIdentity;
    progress: Readonly<PlanProgressRecord>;
  }>,
): VerifiedDraftRead {
  const rawObject = _decodeStrictJsonObject({
    rawBytes: options.rawBytes,
    label: "planning draft",
  });
  const draft = _FROZEN_DRAFT_RECORD_SCHEMA.parse(rawObject);
  _assertFrozenDraftMatchesProgress({ progress: options.progress, draft });
  const coverage = deriveCoverage({
    version: PLANNING_RECORD_VERSION,
    spec: draft.spec,
    plan: draft.plan,
  });
  return {
    draft,
    fileRef: {
      identity: _toDecimalFileIdentity(options.identity),
      sha256: options.sha256,
    },
    byteLength: BigInt(options.rawBytes.byteLength),
    coverage,
  };
}

/** Reads and strictly validates `draft.json` against `progress.draftPin`. */
async function _readAndVerifyDraft(
  options: Readonly<{
    runDirectory: string;
    progress: Readonly<PlanProgressRecord>;
    io: EffectivePlanStoreIo;
  }>,
): Promise<VerifiedDraftRead | undefined> {
  const draftPath = join(options.runDirectory, DRAFT_FILENAME);
  if (options.progress.draftPin === undefined) {
    await assertPlanFileAbsent({
      filePath: draftPath,
      label: "draft.json",
      io: options.io,
    });
    return undefined;
  }
  const { rawBytes, sha256, identity } = await readBoundedPrivateFile({
    filePath: draftPath,
    label: "planning draft",
    maxBytes: MAX_DRAFT_BYTES,
    expectedIdentity: toFileIdentity(options.progress.draftPin.identity),
    io: makeEffectiveLedgerIo(options.io),
  });
  if (sha256 !== options.progress.draftPin.sha256) {
    throw new Error(
      `Planning draft SHA-256 mismatch against pinned progress. ${_NEW_RUN_REMEDY}`,
    );
  }
  return _decodeAndVerifyDraftBytes({
    rawBytes,
    sha256,
    identity,
    progress: options.progress,
  });
}

/** Reads and strictly validates optional `decision.json` against draft pin. */
async function _readAndVerifyDecision(
  options: Readonly<{
    runDirectory: string;
    progress: Readonly<PlanProgressRecord>;
    draftPin: Readonly<PinnedFileRef> | undefined;
    io: EffectivePlanStoreIo;
  }>,
): Promise<VerifiedDecisionRead | undefined> {
  const decisionPath = join(options.runDirectory, DECISION_FILENAME);
  if (options.draftPin === undefined) {
    await assertPlanFileAbsent({
      filePath: decisionPath,
      label: "decision.json",
      io: options.io,
    });
    return undefined;
  }
  if (!(await _doesFileExist({ filePath: decisionPath, io: options.io }))) {
    return undefined;
  }
  const { rawBytes, sha256, identity } = await readBoundedPrivateFile({
    filePath: decisionPath,
    label: "planning decision",
    maxBytes: MAX_DECISION_BYTES,
    io: makeEffectiveLedgerIo(options.io),
  });
  const rawObject = _decodeStrictJsonObject({
    rawBytes,
    label: "planning decision",
  });
  const decision = PLAN_DECISION_RECORD_SCHEMA.parse(rawObject);
  _assertDecisionMatchesPlan({
    progress: options.progress,
    draftPin: options.draftPin,
    decision,
  });
  return {
    decision,
    fileRef: { identity: _toDecimalFileIdentity(identity), sha256 },
    byteLength: BigInt(rawBytes.byteLength),
  };
}

/**
 * Verifies one private plan file's path stats match `expectedIdentity`
 * (and optional `expectedSize`) as a `0600` single-link regular file.
 */
export async function assertPrivatePlanFileOnDisk(
  options: Readonly<{
    filePath: string;
    label: string;
    expectedIdentity: Readonly<DecimalFileIdentity>;
    expectedSize?: bigint;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  const stats = await options.io.lstat(options.filePath, { bigint: true });
  assertPrivateRegularFileStats({
    stats,
    label: options.label,
    expectedIdentity: toFileIdentity(options.expectedIdentity),
    expectedSize: options.expectedSize,
  });
}

/** Verifies directory chain, marker absence, and clean directory entries. */
async function _assertRunDirectoryClean(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    expectedPlansIdentity?: Readonly<FileIdentity>;
    expectedRunIdentity?: Readonly<FileIdentity>;
    allowLock: boolean;
    io: EffectivePlanStoreIo;
  }>,
): Promise<VerifiedPlanDirectories> {
  const directories = await _assertPlanDirectoryChain({
    scope: options.scope,
    runId: options.runId,
    expectedPlansIdentity: options.expectedPlansIdentity,
    expectedRunIdentity: options.expectedRunIdentity,
    io: options.io,
  });
  await _assertNoBlockingMarker({
    runDirectory: directories.runDirectory,
    runId: options.runId,
    io: options.io,
  });
  await _assertCleanRunDirectoryEntries({
    runDirectory: directories.runDirectory,
    runId: options.runId,
    allowLock: options.allowLock,
    io: options.io,
  });
  return directories;
}

/** Rechecks private dirs, clean entries, and file path stats after reading. */
async function _assertPostReadIntegrity(
  options: Readonly<PostReadIntegrityOptions>,
): Promise<void> {
  await _assertRunDirectoryClean({
    scope: options.scope,
    runId: options.runId,
    expectedPlansIdentity: options.directories.plansDirectoryIdentity,
    expectedRunIdentity: options.directories.runDirectoryIdentity,
    allowLock: options.allowLock,
    io: options.io,
  });
  await assertPrivatePlanFileOnDisk({
    filePath: join(options.directories.runDirectory, PROGRESS_FILENAME),
    label: "planning progress",
    expectedIdentity: options.progressRef.identity,
    expectedSize: options.progressBytes,
    io: options.io,
  });
  if (options.draftResult !== undefined) {
    await assertPrivatePlanFileOnDisk({
      filePath: join(options.directories.runDirectory, DRAFT_FILENAME),
      label: "planning draft",
      expectedIdentity: options.draftResult.fileRef.identity,
      expectedSize: options.draftResult.byteLength,
      io: options.io,
    });
  }
  if (options.decisionResult !== undefined) {
    await assertPrivatePlanFileOnDisk({
      filePath: join(options.directories.runDirectory, DECISION_FILENAME),
      label: "planning decision",
      expectedIdentity: options.decisionResult.fileRef.identity,
      expectedSize: options.decisionResult.byteLength,
      io: options.io,
    });
  }
}

/** Computes lifecycle state and optional approval receipt from disk records. */
function _resolvePlanStateAndReceipt(
  options: Readonly<{
    draftResult: VerifiedDraftRead | undefined;
    decisionResult: VerifiedDecisionRead | undefined;
  }>,
): { state: PlanState; receipt: ApprovalReceipt | undefined } {
  const { draftResult, decisionResult } = options;
  const state: PlanState =
    decisionResult !== undefined
      ? decisionResult.decision.decision
      : draftResult !== undefined
        ? "pending"
        : "questions";
  const receipt: ApprovalReceipt | undefined =
    state === "approved" &&
    decisionResult !== undefined &&
    decisionResult.decision.decision === "approved" &&
    draftResult !== undefined
      ? { ...decisionResult.decision, decision: "approved" }
      : undefined;
  return { state, receipt };
}

/** Assembles a verified `SavedPlan`, yielding `receipt` only when approved. */
function _assembleSavedPlan(
  options: Readonly<AssembleSavedPlanOptions>,
): SavedPlan {
  const { draftResult, decisionResult } = options;
  const { state, receipt } = _resolvePlanStateAndReceipt({
    draftResult,
    decisionResult,
  });
  return {
    runId: options.runId,
    state,
    directories: {
      plansDirectoryIdentity: _toDecimalFileIdentity(
        options.directories.plansDirectoryIdentity,
      ),
      runDirectoryIdentity: _toDecimalFileIdentity(
        options.directories.runDirectoryIdentity,
      ),
    },
    files: {
      progress: options.progressRef,
      ...(draftResult !== undefined ? { draft: draftResult.fileRef } : {}),
      ...(decisionResult !== undefined
        ? { decision: decisionResult.fileRef }
        : {}),
    },
    progress: options.progress,
    ...(draftResult !== undefined
      ? {
          draft: draftResult.draft,
          draftSha256: draftResult.fileRef.sha256,
          coverage: draftResult.coverage,
        }
      : {}),
    ...(decisionResult !== undefined
      ? { decision: decisionResult.decision }
      : {}),
    ...(receipt !== undefined ? { receipt } : {}),
  };
}

/** Reads, decodes, and semantically validates `progress.json` for `runId`. */
async function _readValidatedProgressFile(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    runDirectory: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<{
  progress: PlanProgressRecord;
  progressRef: PinnedFileRef;
  progressBytes: bigint;
}> {
  const progressRead = await readBoundedPrivateFile({
    filePath: join(options.runDirectory, PROGRESS_FILENAME),
    label: "planning progress",
    maxBytes: MAX_PROGRESS_BYTES,
    io: makeEffectiveLedgerIo(options.io),
  });
  const rawProgress = _decodeStrictJsonObject({
    rawBytes: progressRead.rawBytes,
    label: "planning progress",
  });
  const progress = _PLAN_PROGRESS_RECORD_SCHEMA.parse(rawProgress);
  _assertProgressSemantics({ progress, expectedRunId: options.runId });
  assertScopeMatchesPlanCwd({ scope: options.scope, tree: progress.tree });
  return {
    progress,
    progressRef: {
      identity: _toDecimalFileIdentity(progressRead.identity),
      sha256: progressRead.sha256,
    },
    progressBytes: BigInt(progressRead.rawBytes.byteLength),
  };
}

/** Reads optional `draft.json` and `decision.json` files for `progress`. */
async function _readOptionalDraftAndDecision(
  options: Readonly<{
    runDirectory: string;
    progress: Readonly<PlanProgressRecord>;
    io: EffectivePlanStoreIo;
  }>,
): Promise<{
  draftResult: VerifiedDraftRead | undefined;
  decisionResult: VerifiedDecisionRead | undefined;
}> {
  const draftResult = await _readAndVerifyDraft(options);
  const decisionResult = await _readAndVerifyDecision({
    runDirectory: options.runDirectory,
    progress: options.progress,
    draftPin: draftResult?.fileRef,
    io: options.io,
  });
  return { draftResult, decisionResult };
}

/**
 * Reads and verifies one saved planning run from disk without acquiring a lock.
 *
 * Shared by `readPlan`, lock-serialized update checks, and `decision.ts`.
 */
export async function readPlanWithIo(
  options: Readonly<ReadPlanWithIoOptions>,
): Promise<SavedPlan> {
  const runId = _assertValidPlanRunId(options.id);
  const allowLock = options.allowLock ?? false;
  const directories = await _assertRunDirectoryClean({
    scope: options.scope,
    runId,
    expectedPlansIdentity: options.expectedPlansIdentity,
    expectedRunIdentity: options.expectedRunIdentity,
    allowLock,
    io: options.io,
  });
  const { progress, progressRef, progressBytes } =
    await _readValidatedProgressFile({
      scope: options.scope,
      runId,
      runDirectory: directories.runDirectory,
      io: options.io,
    });
  const { draftResult, decisionResult } = await _readOptionalDraftAndDecision({
    runDirectory: directories.runDirectory,
    progress,
    io: options.io,
  });
  const readSummary = {
    runId,
    directories,
    progress,
    progressRef,
    draftResult,
    decisionResult,
  };
  await _assertPostReadIntegrity({
    scope: options.scope,
    progressBytes,
    allowLock,
    io: options.io,
    ...readSummary,
  });
  return _assembleSavedPlan(readSummary);
}

/**
 * Reads, validates, and returns a private Magpie planning run from disk under
 * `<MAGPIE_HOME>/plans/<id>/` without creating directories or modifying state.
 */
export async function readPlan(
  options: Readonly<ReadPlanOptions>,
): Promise<SavedPlan> {
  return readPlanWithIo({
    scope: options.scope,
    id: options.id,
    allowLock: false,
    io: makeEffectivePlanStoreIo(options.io),
  });
}

/** Encodes a published `{ identity, sha256 }` into a `PinnedFileRef`. */
export function toPinnedFileRef(
  published: Readonly<{ identity: FileIdentity; sha256: string }>,
): PinnedFileRef {
  return {
    identity: _toDecimalFileIdentity(published.identity),
    sha256: published.sha256,
  };
}

/** Compares two optional `PinnedFileRef` values by exact `(dev, ino, sha256)`. */
export function arePinnedFileRefsEqual(
  left: Readonly<PinnedFileRef> | undefined,
  right: Readonly<PinnedFileRef> | undefined,
): boolean {
  if (left === undefined || right === undefined) {
    return left === right;
  }
  return (
    left.sha256 === right.sha256 &&
    left.identity.dev === right.identity.dev &&
    left.identity.ino === right.identity.ino
  );
}

/**
 * Confirms that a freshly reread `SavedPlan` still matches `expected`'s
 * directory identities, file identities, and raw-byte SHA-256 hashes.
 */
export function assertMatchesExpectedPlan(
  options: Readonly<{
    current: Readonly<SavedPlan>;
    expected: Readonly<SavedPlan>;
  }>,
): void {
  const { current, expected } = options;
  const directoriesMatch =
    current.directories.plansDirectoryIdentity.dev ===
      expected.directories.plansDirectoryIdentity.dev &&
    current.directories.plansDirectoryIdentity.ino ===
      expected.directories.plansDirectoryIdentity.ino &&
    current.directories.runDirectoryIdentity.dev ===
      expected.directories.runDirectoryIdentity.dev &&
    current.directories.runDirectoryIdentity.ino ===
      expected.directories.runDirectoryIdentity.ino;
  const filesMatch =
    arePinnedFileRefsEqual(current.files.progress, expected.files.progress) &&
    arePinnedFileRefsEqual(current.files.draft, expected.files.draft) &&
    arePinnedFileRefsEqual(current.files.decision, expected.files.decision);
  if (
    current.runId !== expected.runId ||
    current.state !== expected.state ||
    !directoriesMatch ||
    !filesMatch
  ) {
    throw new Error(
      `Stale planning state: on-disk records changed since last read. ${_NEW_RUN_REMEDY}`,
    );
  }
}

/** Verifies live `scope` matches saved tree mode and Git roots/identities. */
function _assertScopeMatchesSavedTree(
  options: Readonly<{
    scope: WorkspaceScope;
    tree: Readonly<StoredTreeBinding>;
  }>,
): "git" | "plain" {
  assertScopeMatchesPlanCwd(options);
  const { scope, tree } = options;
  if (scope.git.status === "error") {
    throw new Error(`${scope.git.reason} ${_NEW_RUN_REMEDY}`);
  }
  const liveMode = scope.git.status === "repo" ? "git" : "plain";
  if (liveMode !== tree.sourceMode) {
    throw new Error(
      `Workspace scope mode drifted from pinned planning tree. ${_NEW_RUN_REMEDY}`,
    );
  }
  if (liveMode === "git" && scope.git.status === "repo") {
    const liveGit = {
      topLevel: scope.git.topLevel,
      gitDir: scope.git.gitDir,
      gitCommonDir: scope.git.gitCommonDir,
      identities: scope.gitIdentities.map(_toDecimalFileIdentity),
    };
    if (JSON.stringify(liveGit) !== JSON.stringify(tree.git)) {
      throw new Error(
        `Workspace Git roots or identities drifted from pinned plan. ${_NEW_RUN_REMEDY}`,
      );
    }
  }
  return liveMode;
}

/** Revalidates an optional pinned M5 baseline against the live workspace. */
async function _revalidateOptionalBaseline(
  options: Readonly<{
    scope: WorkspaceScope;
    declarations: Readonly<PlanDeclarations>;
    baseline: Readonly<Baseline> | undefined;
    io: EffectivePlanStoreIo;
    gitEnv?: Record<string, string>;
  }>,
): Promise<void> {
  if (options.baseline === undefined) {
    return;
  }
  const selection = _declarationsToSelection(options.declarations);
  try {
    await loadBaseline({
      scope: options.scope,
      selection,
      sourceId: options.baseline.sourceId,
      expected: options.baseline,
      io: options.io,
      gitEnv: options.gitEnv,
    });
  } catch (error: unknown) {
    throw new Error(
      `Pinned historical baseline failed revalidation. ${_NEW_RUN_REMEDY}`,
      { cause: error },
    );
  }
}

/**
 * Revalidates cwd, scope, retained tree digest, optional target files, and
 * optional pinned M5 baseline history against the live workspace.
 */
export async function revalidateWorkspaceAndBaseline(
  options: Readonly<RevalidateWorkspaceOptions>,
): Promise<void> {
  const sourceMode = _assertScopeMatchesSavedTree({
    scope: options.scope,
    tree: options.tree,
  });
  await assertCapturedScopeIntact({
    workspace: options.scope,
    sourceMode,
    gitEnv: options.gitEnv,
  });
  const freshTree = await scanPlanTree({
    scope: options.scope,
    runId: options.runId,
    declarationDigest: options.declarations.declarationDigest,
    retainedPaths: options.tree.initialPaths,
    gitEnv: options.gitEnv,
  });
  if (
    freshTree.digest !== options.tree.digest ||
    JSON.stringify(freshTree.initialPaths) !==
      JSON.stringify(options.tree.initialPaths) ||
    JSON.stringify(freshTree.presentPaths) !==
      JSON.stringify(options.tree.presentPaths)
  ) {
    throw new Error(
      `Workspace tree drifted from pinned planning digest. ${_NEW_RUN_REMEDY}`,
    );
  }
  if (options.targetFiles !== undefined && options.targetFiles.length > 0) {
    await assertPlanTargets({
      scope: options.scope,
      files: options.targetFiles,
      gitEnv: options.gitEnv,
    });
  }
  await _revalidateOptionalBaseline({
    scope: options.scope,
    declarations: options.declarations,
    baseline: options.baseline,
    io: options.io,
    gitEnv: options.gitEnv,
  });
}

/** Ensures `<birdHome>/plans` exists as a private `0700` real directory. */
async function _ensurePrivatePlansRoot(
  options: Readonly<{ scope: WorkspaceScope; io: EffectivePlanStoreIo }>,
): Promise<{
  birdHome: string;
  plansDirectory: string;
  plansDirectoryIdentity: FileIdentity;
}> {
  const birdHome = await _assertOwnedBirdHome(options);
  const plansDirectory = join(birdHome, "plans");
  try {
    await options.io.mkdir(plansDirectory, { mode: _PRIVATE_DIR_MODE });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) !== "EEXIST") {
      throw new Error("Failed to create private plans directory.", {
        cause: error,
      });
    }
  }
  const plansDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: plansDirectory,
    label: "plans directory",
    io: options.io,
  });
  return { birdHome, plansDirectory, plansDirectoryIdentity };
}

/** Creates an exclusive `0700` `<birdHome>/plans/<runId>` directory. */
async function _createNewRunDirectory(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<VerifiedPlanDirectories> {
  const { birdHome, plansDirectory, plansDirectoryIdentity } =
    await _ensurePrivatePlansRoot({ scope: options.scope, io: options.io });
  const runDirectory = join(plansDirectory, options.runId);
  try {
    await options.io.mkdir(runDirectory, { mode: _PRIVATE_DIR_MODE });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) === "EEXIST") {
      throw new Error(
        `Planning run directory already exists for ${options.runId}. ${_NEW_RUN_REMEDY}`,
        { cause: error },
      );
    }
    throw new Error("Failed to create exclusive plan run directory.", {
      cause: error,
    });
  }
  const runDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: runDirectory,
    label: "plan run directory",
    io: options.io,
  });
  await _syncPrivateDirectory({
    directoryPath: plansDirectory,
    expectedIdentity: plansDirectoryIdentity,
    label: "plans directory",
    io: options.io,
  });
  return {
    birdHome,
    plansDirectory,
    plansDirectoryIdentity,
    runDirectory,
    runDirectoryIdentity,
  };
}

/** Serializes the immutable fields of `PlanProgressRecord` for comparison. */
function _serializeImmutableProgressFields(
  record: Readonly<PlanProgressRecord>,
): string {
  return JSON.stringify({
    runId: record.runId,
    inputs: record.inputs,
    tree: record.tree,
    declarations: record.declarations,
    baseline: record.baseline,
    findings: record.findings,
    questions: record.questions,
  });
}

/** Verifies an answer update keeps immutable fields and advances resolutions. */
function _assertProgressUpdateValid(
  options: Readonly<{
    current: Readonly<PlanProgressRecord>;
    next: Readonly<PlanProgressRecord>;
  }>,
): void {
  const { current, next } = options;
  if (current.draftPin !== undefined) {
    throw new Error(
      `Cannot update progress after draft publication. ${_NEW_RUN_REMEDY}`,
    );
  }
  if (
    _serializeImmutableProgressFields(current) !==
    _serializeImmutableProgressFields(next)
  ) {
    throw new Error(
      "Progress updates may only advance resolutions, not alter pinned inputs or context.",
    );
  }
  const nextById = new Map<string, Resolution>();
  next.resolutions.forEach((resolution) => {
    nextById.set(resolution.questionId, resolution);
  });
  const preservesPrior = current.resolutions.every((prior) => {
    return (
      JSON.stringify(nextById.get(prior.questionId)) === JSON.stringify(prior)
    );
  });
  if (
    !preservesPrior ||
    next.resolutions.length <= current.resolutions.length
  ) {
    throw new Error(
      "Progress update must preserve existing answers and resolve at least one new question.",
    );
  }
}

/** Serializes a validated `PlanProgressRecord` and checks its 16 MiB cap. */
function _encodeProgressRecord(record: Readonly<PlanProgressRecord>): Buffer {
  const validated = _PLAN_PROGRESS_RECORD_SCHEMA.parse(record);
  const payload = Buffer.from(`${JSON.stringify(validated)}\n`, "utf8");
  if (payload.byteLength > MAX_PROGRESS_BYTES) {
    throw new Error("Planning progress record exceeds 16 MiB byte cap.");
  }
  return payload;
}

/** Removes an empty run directory when creation fails before publication. */
async function _cleanupEmptyCreatedRunDirectory(
  options: Readonly<{
    directories: VerifiedPlanDirectories;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  try {
    await assertPrivateRealDirectory({
      directoryPath: options.directories.runDirectory,
      label: "plan run directory",
      expectedIdentity: options.directories.runDirectoryIdentity,
      io: options.io,
    });
    await options.io.rmdir(options.directories.runDirectory);
  } catch {
    // Keep any directory that already recorded a blocking marker or file.
  }
}

/** Publishes `progress.json`, rereads from disk, and verifies state+identity. */
async function _publishAndReadBackProgress(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    lock: HeldPlanLock;
    payload: Buffer;
    io: EffectivePlanStoreIo;
  }>,
): Promise<SavedPlan> {
  const published = await _replaceProgressAtomically(options);
  const saved = await readPlanWithIo({
    scope: options.scope,
    id: options.runId,
    expectedPlansIdentity: options.lock.directories.plansDirectoryIdentity,
    expectedRunIdentity: options.lock.directories.runDirectoryIdentity,
    allowLock: true,
    io: options.io,
  });
  if (
    saved.state !== "questions" ||
    saved.files.draft !== undefined ||
    saved.files.decision !== undefined ||
    saved.receipt !== undefined ||
    !arePinnedFileRefsEqual(saved.files.progress, toPinnedFileRef(published))
  ) {
    throw new Error("Read-back progress state, identity, or SHA-256 mismatch.");
  }
  return saved;
}

/** Creates a brand-new planning run directory and publishes initial progress. */
async function _createNewPlanRun(
  options: Readonly<{
    scope: WorkspaceScope;
    record: PlanProgressRecord;
    payload: Buffer;
    io: EffectivePlanStoreIo;
    gitEnv?: Record<string, string>;
  }>,
): Promise<SavedPlan> {
  await revalidateWorkspaceAndBaseline({
    scope: options.scope,
    runId: options.record.runId,
    tree: options.record.tree,
    declarations: options.record.declarations,
    baseline: options.record.baseline,
    io: options.io,
    gitEnv: options.gitEnv,
  });
  const directories = await _createNewRunDirectory({
    scope: options.scope,
    runId: options.record.runId,
    io: options.io,
  });
  try {
    return await withPlanRunLock({
      scope: options.scope,
      runId: options.record.runId,
      expectedPlansIdentity: directories.plansDirectoryIdentity,
      expectedRunIdentity: directories.runDirectoryIdentity,
      io: options.io,
      operation: (lock) => {
        return _publishAndReadBackProgress({
          scope: options.scope,
          runId: options.record.runId,
          lock,
          payload: options.payload,
          io: options.io,
        });
      },
    });
  } catch (error: unknown) {
    await _cleanupEmptyCreatedRunDirectory({ directories, io: options.io });
    throw error;
  }
}

/** Creates a validated `PlanProgressRecord` from parsed input and clocks. */
function _createProgressRecord(
  options: Readonly<{
    parsedInput: Readonly<z.infer<typeof _PLAN_PROGRESS_INPUT_SCHEMA>>;
    createdAt: string;
    updatedAt: string;
  }>,
): PlanProgressRecord {
  const { parsedInput, createdAt, updatedAt } = options;
  return _PLAN_PROGRESS_RECORD_SCHEMA.parse({
    version: PLANNING_RECORD_VERSION,
    runId: parsedInput.runId,
    createdAt,
    updatedAt,
    inputs: parsedInput.inputs,
    tree: parsedInput.tree,
    declarations: parsedInput.declarations,
    ...(parsedInput.baseline !== undefined
      ? { baseline: parsedInput.baseline }
      : {}),
    findings: parsedInput.findings,
    questions: parsedInput.questions,
    resolutions: parsedInput.resolutions,
  });
}

/** Rereads, validates, revalidates, and saves updated progress under lock. */
async function _runProgressUpdateUnderLock(
  options: Readonly<ProgressLockUpdateOptions & { lock: HeldPlanLock }>,
): Promise<SavedPlan> {
  const { scope, expected, nextRecord, payload, io, gitEnv, lock } = options;
  const current = await readPlanWithIo({
    scope,
    id: expected.runId,
    expectedPlansIdentity: lock.directories.plansDirectoryIdentity,
    expectedRunIdentity: lock.directories.runDirectoryIdentity,
    allowLock: true,
    io,
  });
  assertMatchesExpectedPlan({ current, expected });
  _assertProgressUpdateValid({ current: current.progress, next: nextRecord });
  await revalidateWorkspaceAndBaseline({
    scope,
    runId: current.runId,
    tree: current.progress.tree,
    declarations: current.progress.declarations,
    baseline: current.progress.baseline,
    io,
    gitEnv,
  });
  return _publishAndReadBackProgress({
    scope,
    runId: current.runId,
    lock,
    payload,
    io,
  });
}

/** Updates an existing planning run's resolutions under the per-run lock. */
async function _updateExistingProgress(
  options: Readonly<ProgressLockUpdateOptions>,
): Promise<SavedPlan> {
  return withPlanRunLock({
    scope: options.scope,
    runId: options.expected.runId,
    expectedPlansIdentity: toFileIdentity(
      options.expected.directories.plansDirectoryIdentity,
    ),
    expectedRunIdentity: toFileIdentity(
      options.expected.directories.runDirectoryIdentity,
    ),
    io: options.io,
    operation: (lock) => {
      return _runProgressUpdateUnderLock({ ...options, lock });
    },
  });
}

/** Validates and creates a brand-new planning run from initial progress. */
async function _saveInitialProgress(
  options: Readonly<{
    scope: WorkspaceScope;
    parsedInput: Readonly<z.infer<typeof _PLAN_PROGRESS_INPUT_SCHEMA>>;
    timestamp: string;
    io: EffectivePlanStoreIo;
    gitEnv?: Record<string, string>;
  }>,
): Promise<SavedPlan> {
  const record = _createProgressRecord({
    parsedInput: options.parsedInput,
    createdAt: options.parsedInput.createdAt ?? options.timestamp,
    updatedAt: options.timestamp,
  });
  _assertProgressSemantics({ progress: record, expectedRunId: record.runId });
  assertScopeMatchesPlanCwd({ scope: options.scope, tree: record.tree });
  return _createNewPlanRun({
    scope: options.scope,
    record,
    payload: _encodeProgressRecord(record),
    io: options.io,
    gitEnv: options.gitEnv,
  });
}

/**
 * Persists initial planning progress after exploration (`expected` omitted) or
 * advances saved resolutions (`expected` supplied) under an exclusive per-run
 * lock, verifying read-back from disk before returning.
 */
export async function saveProgress(
  options: Readonly<SaveProgressOptions>,
): Promise<SavedPlan> {
  const io = makeEffectivePlanStoreIo(options.io);
  const parsedInput = _PLAN_PROGRESS_INPUT_SCHEMA.parse(options.progress);
  const timestamp = resolvePlanTimestamp(options.now);
  if (options.expected === undefined) {
    return _saveInitialProgress({
      scope: options.scope,
      parsedInput,
      timestamp,
      io,
      gitEnv: options.gitEnv,
    });
  }
  const expected = options.expected;
  if (expected.state !== "questions" || expected.runId !== parsedInput.runId) {
    throw new Error(
      `Cannot update progress for run ${expected.runId} in state ${expected.state}. ${_NEW_RUN_REMEDY}`,
    );
  }
  assertScopeMatchesPlanCwd({
    scope: options.scope,
    tree: expected.progress.tree,
  });
  const nextRecord = _createProgressRecord({
    parsedInput,
    createdAt: expected.progress.createdAt,
    updatedAt: timestamp,
  });
  _assertProgressSemantics({
    progress: nextRecord,
    expectedRunId: expected.runId,
  });
  _assertProgressUpdateValid({ current: expected.progress, next: nextRecord });
  return _updateExistingProgress({
    scope: options.scope,
    expected,
    nextRecord,
    payload: _encodeProgressRecord(nextRecord),
    io,
    gitEnv: options.gitEnv,
  });
}

/** Collects all unique file targets listed across a draft's tasks. */
export function collectDraftTargetFiles(
  draft: Readonly<Pick<Draft, "plan">>,
): string[] {
  return Array.from(
    new Set(
      draft.plan.tasks.flatMap((task) => {
        return task.files;
      }),
    ),
  );
}

/** Creates a validated controller-bound `FrozenDraftRecord`. */
function _createFrozenDraftRecord(
  options: Readonly<{
    progress: Readonly<PlanProgressRecord>;
    draft: Readonly<Draft>;
    publishedAt: string;
  }>,
): FrozenDraftRecord {
  const { progress, draft, publishedAt } = options;
  const selectedApproach = _deriveSelectedApproach(progress);
  const assumptions = _deriveAssumptions(progress);
  return _FROZEN_DRAFT_RECORD_SCHEMA.parse({
    version: PLANNING_RECORD_VERSION,
    runId: progress.runId,
    publishedAt,
    inputs: progress.inputs,
    tree: progress.tree,
    declarations: progress.declarations,
    ...(progress.baseline !== undefined ? { baseline: progress.baseline } : {}),
    findings: progress.findings,
    questions: progress.questions,
    resolutions: progress.resolutions,
    ...(selectedApproach !== undefined ? { selectedApproach } : {}),
    assumptions,
    spec: {
      goal: progress.inputs.goal,
      criteria: draft.spec.criteria,
      exclusions: draft.spec.exclusions,
    },
    plan: draft.plan,
  });
}

/** Verifies a run is still in `questions` state with all questions resolved. */
function _assertEligibleForDraftPublication(plan: Readonly<SavedPlan>): void {
  if (plan.state !== "questions" || plan.progress.draftPin !== undefined) {
    throw new Error(
      `Cannot publish draft for run ${plan.runId} in state ${plan.state}. ${_NEW_RUN_REMEDY}`,
    );
  }
  if (plan.progress.resolutions.length !== plan.progress.questions.length) {
    throw new Error(
      "All planning questions must be resolved before publishing a draft.",
    );
  }
}

/** Verifies read-back `SavedPlan` after `publishDraft` is pending and exact. */
function _assertPublishedDraftReadBackMatches(
  options: Readonly<{
    saved: Readonly<SavedPlan>;
    publishedProgress: Readonly<{ identity: FileIdentity; sha256: string }>;
    publishedDraft: Readonly<{ identity: FileIdentity; sha256: string }>;
  }>,
): void {
  const { saved, publishedProgress, publishedDraft } = options;
  if (
    saved.state !== "pending" ||
    saved.files.decision !== undefined ||
    saved.decision !== undefined ||
    saved.receipt !== undefined ||
    saved.draftSha256 !== publishedDraft.sha256 ||
    !arePinnedFileRefsEqual(
      saved.files.progress,
      toPinnedFileRef(publishedProgress),
    ) ||
    !arePinnedFileRefsEqual(saved.files.draft, toPinnedFileRef(publishedDraft))
  ) {
    throw new Error(
      "Read-back frozen draft state, identity, or SHA-256 mismatch.",
    );
  }
}

/** Pins a freshly published `draft.json` inside `progress.json` and rereads. */
async function _pinPublishedDraftAndReadBack(
  options: Readonly<{
    scope: WorkspaceScope;
    current: Readonly<SavedPlan>;
    publishedDraft: Readonly<{ identity: FileIdentity; sha256: string }>;
    publishedAt: string;
    lock: HeldPlanLock;
    io: EffectivePlanStoreIo;
  }>,
): Promise<SavedPlan> {
  const { scope, current, publishedDraft, publishedAt, lock, io } = options;
  lock.markAmbiguous("draft-pin-update");
  const pinnedProgress = _PLAN_PROGRESS_RECORD_SCHEMA.parse({
    ...current.progress,
    updatedAt: publishedAt,
    draftPin: toPinnedFileRef(publishedDraft),
  });
  const publishedProgress = await _replaceProgressAtomically({
    scope,
    runId: current.runId,
    lock,
    payload: _encodeProgressRecord(pinnedProgress),
    io,
  });
  const saved = await readPlanWithIo({
    scope,
    id: current.runId,
    expectedPlansIdentity: lock.directories.plansDirectoryIdentity,
    expectedRunIdentity: lock.directories.runDirectoryIdentity,
    allowLock: true,
    io,
  });
  _assertPublishedDraftReadBackMatches({
    saved,
    publishedProgress,
    publishedDraft,
  });
  return saved;
}

/** Rereads and revalidates workspace, targets, and baseline before drafting. */
async function _loadAndRevalidateForDraftPublish(
  options: Readonly<PublishDraftUnderLockOptions>,
): Promise<SavedPlan> {
  const { scope, expected, validatedDraft, lock, io, gitEnv } = options;
  const current = await readPlanWithIo({
    scope,
    id: expected.runId,
    expectedPlansIdentity: lock.directories.plansDirectoryIdentity,
    expectedRunIdentity: lock.directories.runDirectoryIdentity,
    allowLock: true,
    io,
  });
  assertMatchesExpectedPlan({ current, expected });
  _assertEligibleForDraftPublication(current);
  await revalidateWorkspaceAndBaseline({
    scope,
    runId: current.runId,
    tree: current.progress.tree,
    declarations: current.progress.declarations,
    baseline: current.progress.baseline,
    targetFiles: collectDraftTargetFiles(validatedDraft),
    io,
    gitEnv,
  });
  return current;
}

/** Verifies progress identity and absent decision right before draft `link`. */
async function _assertCleanBeforeDraftLink(
  options: Readonly<{
    runDirectory: string;
    current: Readonly<SavedPlan>;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  await assertPrivatePlanFileOnDisk({
    filePath: join(options.runDirectory, PROGRESS_FILENAME),
    label: "planning progress",
    expectedIdentity: options.current.files.progress.identity,
    io: options.io,
  });
  await assertPlanFileAbsent({
    filePath: join(options.runDirectory, DECISION_FILENAME),
    label: "decision.json",
    io: options.io,
  });
}

/** Publishes `draft.json` exclusively, pins it in `progress.json`, and rereads. */
async function _publishDraftUnderLock(
  options: Readonly<PublishDraftUnderLockOptions>,
): Promise<SavedPlan> {
  const current = await _loadAndRevalidateForDraftPublish(options);
  const frozenDraft = _createFrozenDraftRecord({
    progress: current.progress,
    draft: options.validatedDraft,
    publishedAt: options.publishedAt,
  });
  const publishedDraft = await publishExclusivePlanFile({
    scope: options.scope,
    runId: current.runId,
    lock: options.lock,
    fileName: DRAFT_FILENAME,
    filePrefix: "draft",
    payload: Buffer.from(`${JSON.stringify(frozenDraft)}\n`, "utf8"),
    maxBytes: MAX_DRAFT_BYTES,
    io: options.io,
    beforeLink: () => {
      return _assertCleanBeforeDraftLink({
        runDirectory: options.lock.directories.runDirectory,
        current,
        io: options.io,
      });
    },
  });
  return _pinPublishedDraftAndReadBack({
    scope: options.scope,
    current,
    publishedDraft,
    publishedAt: options.publishedAt,
    lock: options.lock,
    io: options.io,
  });
}

/**
 * Revalidates workspace, targets, and optional baseline under the per-run lock,
 * publishes one immutable `draft.json` exclusively, pins its `(dev, ino)` and
 * exact UTF-8 SHA-256 in `progress.json`, and returns the read-back `SavedPlan`.
 */
export async function publishDraft(
  options: Readonly<PublishDraftOptions>,
): Promise<SavedPlan> {
  const { scope, expected, draft, gitEnv } = options;
  _assertEligibleForDraftPublication(expected);
  assertScopeMatchesPlanCwd({ scope, tree: expected.progress.tree });
  const validatedDraft = _validateDraftAgainstChecks({
    draft,
    checks: expected.progress.declarations.checks,
  });
  const publishedAt = resolvePlanTimestamp(options.now);
  const io = makeEffectivePlanStoreIo(options.io);
  return withPlanRunLock({
    scope,
    runId: expected.runId,
    expectedPlansIdentity: toFileIdentity(
      expected.directories.plansDirectoryIdentity,
    ),
    expectedRunIdentity: toFileIdentity(
      expected.directories.runDirectoryIdentity,
    ),
    io,
    operation: (lock) => {
      return _publishDraftUnderLock({
        scope,
        expected,
        validatedDraft,
        publishedAt,
        lock,
        io,
        gitEnv,
      });
    },
  });
}
