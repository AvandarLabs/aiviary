import type {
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
import type { z } from "zod";
import type { Check } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import type { Resolution } from "../applyAnswers/applyAnswers.ts";
import type { Baseline } from "../baseline/baseline.types.ts";
import type {
  CoverageRow,
  Draft,
  Finding,
  Question,
} from "../records/records.types.ts";
import type { PLANNING_RECORD_VERSION } from "../records/recordsPathHelpers.ts";
import type { DecimalFileIdentity } from "../sharedHelpers/fileIdentityHelpers.ts";
import type {
  PlanTreeGitBinding,
  TreeBinding,
} from "../workspace/workspace.types.ts";
import type { DECISION_FILENAME, DRAFT_FILENAME } from "./store.constants.ts";
import type {
  DECISION_KIND_SCHEMA,
  DECISION_SOURCE_SCHEMA,
  DECISION_WORKSPACE_SCHEMA,
  FROZEN_DRAFT_RECORD_SCHEMA,
  PINNED_FILE_REF_SCHEMA,
  PLAN_DECISION_RECORD_SCHEMA,
  PLAN_INPUTS_SCHEMA,
  PLAN_PROGRESS_INPUT_SCHEMA,
  PLAN_PROGRESS_RECORD_SCHEMA,
} from "./storeSchemaHelpers.ts";

/** Lifecycle state of one saved planning run. */
export type PlanState = "questions" | "pending" | "approved" | "declined";

/** Pinned `(dev, ino)` identity and SHA-256 hash of one private plan file. */
export type PinnedFileRef = z.infer<typeof PINNED_FILE_REF_SCHEMA>;

/** Controller-bound goal and planning depth for a run. */
export type PlanInputs = z.infer<typeof PLAN_INPUTS_SCHEMA>;

/** Pinned caller check declarations and SHA-256 declaration digest. */
export type PlanDeclarations = {
  checks: Check[];
  declarationDigest: string;
};

/** Validated version-1 `progress.json` record stored on disk. */
export type PlanProgressRecord = z.infer<typeof PLAN_PROGRESS_RECORD_SCHEMA>;

/** Parsed `saveProgress` input payload validated by schema. */
export type ParsedPlanProgressInput = z.infer<
  typeof PLAN_PROGRESS_INPUT_SCHEMA
>;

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
export type FrozenDraftRecord = z.infer<typeof FROZEN_DRAFT_RECORD_SCHEMA>;

/** Terminal planning decision kind (`approved` or `declined`). */
export type DecisionKind = z.infer<typeof DECISION_KIND_SCHEMA>;

/** Channel through which a decision was submitted (`terminal` or `flag`). */
export type DecisionSource = z.infer<typeof DECISION_SOURCE_SCHEMA>;

/** Workspace scope identity pinned into a `decision.json` record. */
export type DecisionWorkspace = z.infer<typeof DECISION_WORKSPACE_SCHEMA>;

/** Validated version-1 `decision.json` record stored on disk. */
export type PlanDecisionRecord = z.infer<typeof PLAN_DECISION_RECORD_SCHEMA>;

/** Validated approval receipt yielded only for intact approved runs. */
export type ApprovalReceipt = PlanDecisionRecord & {
  decision: "approved";
};

/** Verified on-disk snapshot of a planning run with identities and hashes. */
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

/** Fully defaulted filesystem operations used by planning store modules. */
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

/** Verified private `plans` and `<runId>` directory chain identities. */
export type VerifiedPlanDirectories = {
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

/** Options for validating `<birdHome>/plans/<runId>` private directories. */
export type PlanDirectoryChainOptions = {
  scope: WorkspaceScope;
  runId: string;
  expectedPlansIdentity?: Readonly<FileIdentity>;
  expectedRunIdentity?: Readonly<FileIdentity>;
  io: EffectivePlanStoreIo;
};

/** Options for executing a mutating callback under the exclusive run lock. */
export type WithPlanRunLockOptions<TResult> = {
  scope: WorkspaceScope;
  runId: string;
  expectedPlansIdentity?: Readonly<FileIdentity>;
  expectedRunIdentity?: Readonly<FileIdentity>;
  io: EffectivePlanStoreIo;
  operation: (lock: HeldPlanLock) => Promise<TResult>;
};

/** Options for publishing one immutable plan file exclusively via `link`. */
export type PublishExclusivePlanFileOptions = {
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

/** Options for reading and verifying one saved plan with explicit IO. */
export type ReadPlanWithIoOptions = {
  scope: WorkspaceScope;
  id: string;
  expectedPlansIdentity?: Readonly<FileIdentity>;
  expectedRunIdentity?: Readonly<FileIdentity>;
  allowLock?: boolean;
  io: EffectivePlanStoreIo;
};

/** Options for revalidating workspace tree, targets, and optional baseline. */
export type RevalidateWorkspaceOptions = {
  scope: WorkspaceScope;
  runId: string;
  tree: Readonly<StoredTreeBinding>;
  declarations: Readonly<PlanDeclarations>;
  baseline: Readonly<Baseline> | undefined;
  targetFiles?: readonly string[];
  io: EffectivePlanStoreIo;
  gitEnv?: Record<string, string>;
};

/** Verified draft file read summary paired with derived coverage rows. */
export type VerifiedDraftRead = {
  draft: FrozenDraftRecord;
  fileRef: PinnedFileRef;
  byteLength: bigint;
  coverage: CoverageRow[];
};

/** Verified decision file read summary with pinned file ref and size. */
export type VerifiedDecisionRead = {
  decision: PlanDecisionRecord;
  fileRef: PinnedFileRef;
  byteLength: bigint;
};
