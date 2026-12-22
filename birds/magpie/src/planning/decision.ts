import { join } from "node:path";
import type { WorkspaceScope } from "../guards/safety/safety.types.ts";
import { PLANNING_RECORD_VERSION } from "./records.ts";
import {
  DECISION_FILENAME,
  DECISION_KIND_SCHEMA,
  DECISION_SOURCE_SCHEMA,
  DRAFT_FILENAME,
  MAX_DECISION_BYTES,
  PLAN_DECISION_RECORD_SCHEMA,
  PROGRESS_FILENAME,
  SHA256_HEX_SCHEMA,
  arePinnedFileRefsEqual,
  assertMatchesExpectedPlan,
  assertPlanFileAbsent,
  assertPrivatePlanFileOnDisk,
  assertScopeMatchesPlanCwd,
  collectDraftTargetFiles,
  createDecisionWorkspaceFromTree,
  makeEffectivePlanStoreIo,
  publishExclusivePlanFile,
  readPlanWithIo,
  resolvePlanTimestamp,
  revalidateWorkspaceAndBaseline,
  toFileIdentity,
  toPinnedFileRef,
  withPlanRunLock,
  type DecisionKind,
  type DecisionSource,
  type EffectivePlanStoreIo,
  type HeldPlanLock,
  type PlanDecisionRecord,
  type PlanStoreIo,
  type SavedPlan,
} from "./store.ts";

const _NEW_RUN_REMEDY = "Start a new planning run with --magpie-plan.";

/** Options accepted by `revalidatePlan`. */
export type RevalidatePlanOptions = {
  scope: WorkspaceScope;
  plan: Readonly<SavedPlan>;
  io?: Readonly<PlanStoreIo>;
  gitEnv?: Record<string, string>;
};

/** Options accepted by `decidePlan`. */
export type DecidePlanOptions = {
  scope: WorkspaceScope;
  expected: Readonly<SavedPlan>;
  decision: DecisionKind;
  digest: string;
  source: DecisionSource;
  signal?: AbortSignal;
  now?: () => string;
  io?: Readonly<PlanStoreIo>;
  gitEnv?: Record<string, string>;
};

type ValidatedDecideInputs = {
  decision: DecisionKind;
  digest: string;
  source: DecisionSource;
  decidedAt: string;
};

type DecideUnderLockOptions = {
  scope: WorkspaceScope;
  expected: Readonly<SavedPlan>;
  validated: Readonly<ValidatedDecideInputs>;
  signal: AbortSignal | undefined;
  lock: HeldPlanLock;
  io: EffectivePlanStoreIo;
  gitEnv?: Record<string, string>;
};

/** Throws a clear cancellation error when `signal` has aborted. */
function _assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new Error("Planning decision cancelled before publication.", {
      cause: signal.reason,
    });
  }
}

/** Verifies `expected` is a pending draft whose pinned hash matches `digest`. */
function _assertExpectedPendingMatchesDigest(
  options: Readonly<{ expected: Readonly<SavedPlan>; digest: string }>,
): void {
  const { expected, digest } = options;
  if (expected.state === "questions") {
    throw new Error(
      "Cannot record a decision before a draft has been published.",
    );
  }
  if (expected.state === "approved" || expected.state === "declined") {
    throw new Error(
      `Decision already recorded for planning run ${expected.runId}. ${_NEW_RUN_REMEDY}`,
    );
  }
  if (
    expected.draft === undefined ||
    expected.files.draft === undefined ||
    expected.progress.draftPin === undefined
  ) {
    throw new Error(
      `Pending planning run ${expected.runId} is missing its pinned draft. ${_NEW_RUN_REMEDY}`,
    );
  }
  if (
    digest !== expected.files.draft.sha256 ||
    digest !== expected.progress.draftPin.sha256
  ) {
    throw new Error(
      `Supplied draft digest does not match reviewed draft for run ${expected.runId}. ${_NEW_RUN_REMEDY}`,
    );
  }
}

/** Validates decision inputs, cwd binding, and pending-draft expectations. */
function _validateDecideInputs(
  options: Readonly<DecidePlanOptions>,
): ValidatedDecideInputs {
  _assertNotAborted(options.signal);
  const decision = DECISION_KIND_SCHEMA.parse(options.decision);
  const source = DECISION_SOURCE_SCHEMA.parse(options.source);
  const digestResult = SHA256_HEX_SCHEMA.safeParse(options.digest);
  if (!digestResult.success) {
    throw new Error(
      `Invalid draft digest: expected a 64-character lowercase SHA-256 hex digest. ${_NEW_RUN_REMEDY}`,
    );
  }
  _assertExpectedPendingMatchesDigest({
    expected: options.expected,
    digest: digestResult.data,
  });
  assertScopeMatchesPlanCwd({
    scope: options.scope,
    tree: options.expected.progress.tree,
  });
  return {
    decision,
    digest: digestResult.data,
    source,
    decidedAt: resolvePlanTimestamp(options.now),
  };
}

/** Builds and encodes the strict version-1 `decision.json` payload. */
function _encodeDecisionRecord(
  options: Readonly<{
    current: Readonly<SavedPlan>;
    validated: Readonly<ValidatedDecideInputs>;
  }>,
): Buffer {
  const { current, validated } = options;
  const record: PlanDecisionRecord = PLAN_DECISION_RECORD_SCHEMA.parse({
    version: PLANNING_RECORD_VERSION,
    runId: current.runId,
    decision: validated.decision,
    draftSha256: validated.digest,
    workspace: createDecisionWorkspaceFromTree(current.progress.tree),
    treeDigest: current.progress.tree.digest,
    decidedAt: validated.decidedAt,
    source: validated.source,
  });
  const payload = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
  if (payload.byteLength > MAX_DECISION_BYTES) {
    throw new Error("Planning decision record exceeds 16 KiB byte cap.");
  }
  return payload;
}

/** Rereads disk state under lock and confirms pending draft identity+digest. */
async function _loadVerifiedPendingUnderLock(
  options: Readonly<DecideUnderLockOptions>,
): Promise<SavedPlan & { draft: NonNullable<SavedPlan["draft"]> }> {
  const { scope, expected, validated, signal, lock, io } = options;
  _assertNotAborted(signal);
  const current = await readPlanWithIo({
    scope,
    id: expected.runId,
    expectedPlansIdentity: lock.directories.plansDirectoryIdentity,
    expectedRunIdentity: lock.directories.runDirectoryIdentity,
    allowLock: true,
    io,
  });
  assertMatchesExpectedPlan({ current, expected });
  if (
    current.state !== "pending" ||
    current.draft === undefined ||
    current.files.draft === undefined ||
    current.files.decision !== undefined
  ) {
    throw new Error(
      `Planning run ${current.runId} is no longer a pending draft. ${_NEW_RUN_REMEDY}`,
    );
  }
  if (current.files.draft.sha256 !== validated.digest) {
    throw new Error(
      `Reopened draft digest no longer matches reviewed digest. ${_NEW_RUN_REMEDY}`,
    );
  }
  return { ...current, draft: current.draft };
}

/** Rechecks abort, reviewed progress+draft identities, and absent decision. */
async function _assertReviewedFilesBeforeLink(
  options: Readonly<{
    current: Readonly<SavedPlan>;
    signal: AbortSignal | undefined;
    runDirectory: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  _assertNotAborted(options.signal);
  const draftFileRef = options.current.files.draft;
  if (draftFileRef === undefined) {
    throw new Error(
      `Pending planning run ${options.current.runId} lacks a pinned draft. ${_NEW_RUN_REMEDY}`,
    );
  }
  await assertPrivatePlanFileOnDisk({
    filePath: join(options.runDirectory, PROGRESS_FILENAME),
    label: "planning progress",
    expectedIdentity: options.current.files.progress.identity,
    io: options.io,
  });
  await assertPrivatePlanFileOnDisk({
    filePath: join(options.runDirectory, DRAFT_FILENAME),
    label: "planning draft",
    expectedIdentity: draftFileRef.identity,
    io: options.io,
  });
  await assertPlanFileAbsent({
    filePath: join(options.runDirectory, DECISION_FILENAME),
    label: "decision.json",
    io: options.io,
  });
}

/** Verifies full `(dev, ino, sha256)` identities and state on read-back. */
function _assertDecisionReadBackMatches(
  options: Readonly<{
    saved: Readonly<SavedPlan>;
    current: Readonly<SavedPlan>;
    validated: Readonly<ValidatedDecideInputs>;
    published: Readonly<{
      identity: { dev: bigint; ino: bigint };
      sha256: string;
    }>;
  }>,
): void {
  const { saved, current, validated, published } = options;
  const receiptOk =
    validated.decision === "approved"
      ? saved.receipt !== undefined
      : saved.receipt === undefined;
  if (
    saved.state !== validated.decision ||
    !receiptOk ||
    saved.draftSha256 !== validated.digest ||
    !arePinnedFileRefsEqual(saved.files.progress, current.files.progress) ||
    !arePinnedFileRefsEqual(saved.files.draft, current.files.draft) ||
    !arePinnedFileRefsEqual(saved.files.decision, toPinnedFileRef(published))
  ) {
    throw new Error(
      `Read-back decision or reviewed draft identity failed verification. ${_NEW_RUN_REMEDY}`,
    );
  }
}

/**
 * Builds the post-commit interruption error naming the durable decision state
 * and directing the caller to inspect it via `--status`.
 */
export function createPostCommitInterruptError(
  plan: Readonly<SavedPlan>,
  cause?: unknown,
): Error {
  const outcomeLabel = plan.state === "approved" ? "approval" : "decline";
  const digestNote =
    plan.draftSha256 === undefined ? "" : ` (draft ${plan.draftSha256})`;
  return new Error(
    `Planning ${outcomeLabel} was interrupted after publication became durable for run ${plan.runId}${digestNote}. Inspect saved state with: magpie --magpie-plan --resume ${plan.runId} --status`,
    cause === undefined ? undefined : { cause },
  );
}

/** Reconciles unlocked disk state after a post-commit abort and throws. */
async function _reconcileAndThrowPostCommitInterrupt(
  options: Readonly<{
    scope: WorkspaceScope;
    saved: Readonly<SavedPlan>;
    signal: AbortSignal;
    io: EffectivePlanStoreIo;
  }>,
): Promise<never> {
  const { scope, saved, signal, io } = options;
  let reconciled: SavedPlan;
  try {
    reconciled = await readPlanWithIo({
      scope,
      id: saved.runId,
      expectedPlansIdentity: toFileIdentity(
        saved.directories.plansDirectoryIdentity,
      ),
      expectedRunIdentity: toFileIdentity(
        saved.directories.runDirectoryIdentity,
      ),
      allowLock: false,
      io,
    });
  } catch (error: unknown) {
    throw new Error(
      `Planning decision was interrupted after the publication commit point for run ${saved.runId}; failed to reconcile final state. Inspect with: magpie --magpie-plan --resume ${saved.runId} --status`,
      { cause: error },
    );
  }
  if (
    reconciled.state !== saved.state ||
    reconciled.draftSha256 !== saved.draftSha256 ||
    !arePinnedFileRefsEqual(reconciled.files.decision, saved.files.decision)
  ) {
    throw new Error(
      `Planning decision was interrupted after the publication commit point for run ${saved.runId}; durable state mismatch. Inspect with: magpie --magpie-plan --resume ${saved.runId} --status`,
      { cause: signal.reason },
    );
  }
  throw createPostCommitInterruptError(reconciled, signal.reason);
}

/** Publishes `decision.json` exclusively, rereads from disk, and verifies it. */
async function _publishAndVerifyDecision(
  options: Readonly<{
    scope: WorkspaceScope;
    current: Readonly<SavedPlan>;
    validated: Readonly<ValidatedDecideInputs>;
    signal: AbortSignal | undefined;
    lock: HeldPlanLock;
    io: EffectivePlanStoreIo;
  }>,
): Promise<SavedPlan> {
  const { scope, current, validated, signal, lock, io } = options;
  const published = await publishExclusivePlanFile({
    scope,
    runId: current.runId,
    lock,
    fileName: DECISION_FILENAME,
    filePrefix: "decision",
    payload: _encodeDecisionRecord({ current, validated }),
    maxBytes: MAX_DECISION_BYTES,
    signal,
    io,
    beforeLink: () => {
      return _assertReviewedFilesBeforeLink({
        current,
        signal,
        runDirectory: lock.directories.runDirectory,
        io,
      });
    },
  });
  const saved = await readPlanWithIo({
    scope,
    id: current.runId,
    expectedPlansIdentity: lock.directories.plansDirectoryIdentity,
    expectedRunIdentity: lock.directories.runDirectoryIdentity,
    allowLock: true,
    io,
  });
  _assertDecisionReadBackMatches({ saved, current, validated, published });
  return saved;
}

/** Rereads, revalidates, checks cancellation, and publishes one decision. */
async function _decideUnderLock(
  options: Readonly<DecideUnderLockOptions>,
): Promise<SavedPlan> {
  const current = await _loadVerifiedPendingUnderLock(options);
  _assertNotAborted(options.signal);
  await revalidateWorkspaceAndBaseline({
    scope: options.scope,
    runId: current.runId,
    tree: current.progress.tree,
    declarations: current.progress.declarations,
    baseline: current.progress.baseline,
    targetFiles: collectDraftTargetFiles(current.draft),
    io: options.io,
    gitEnv: options.gitEnv,
  });
  _assertNotAborted(options.signal);
  return _publishAndVerifyDecision({
    scope: options.scope,
    current,
    validated: options.validated,
    signal: options.signal,
    lock: options.lock,
    io: options.io,
  });
}

/** Reads an unlocked plan from disk and confirms it matches `expected`. */
async function _readAndMatchUnlockedPlan(
  options: Readonly<{
    scope: WorkspaceScope;
    expected: Readonly<SavedPlan>;
    io: EffectivePlanStoreIo;
  }>,
): Promise<SavedPlan> {
  const current = await readPlanWithIo({
    scope: options.scope,
    id: options.expected.runId,
    expectedPlansIdentity: toFileIdentity(
      options.expected.directories.plansDirectoryIdentity,
    ),
    expectedRunIdentity: toFileIdentity(
      options.expected.directories.runDirectoryIdentity,
    ),
    allowLock: false,
    io: options.io,
  });
  assertMatchesExpectedPlan({ current, expected: options.expected });
  return current;
}

/**
 * Revalidates a saved planning run's on-disk integrity, workspace cwd, live
 * retained tree digest, draft file targets (when drafted), and optional pinned
 * historical M5 baseline.
 *
 * Fails closed with a new-run remedy on any drift, tampering, or lost history.
 */
export async function revalidatePlan(
  options: Readonly<RevalidatePlanOptions>,
): Promise<void> {
  const io = makeEffectivePlanStoreIo(options.io);
  const current = await _readAndMatchUnlockedPlan({
    scope: options.scope,
    expected: options.plan,
    io,
  });
  await revalidateWorkspaceAndBaseline({
    scope: options.scope,
    runId: current.runId,
    tree: current.progress.tree,
    declarations: current.progress.declarations,
    baseline: current.progress.baseline,
    targetFiles:
      current.draft === undefined
        ? undefined
        : collectDraftTargetFiles(current.draft),
    io,
    gitEnv: options.gitEnv,
  });
  await _readAndMatchUnlockedPlan({
    scope: options.scope,
    expected: options.plan,
    io,
  });
}

/**
 * Serializes a single digest-bound approval or decline decision under the
 * per-run exclusive lock.
 *
 * Reopens the reviewed draft identity and bytes, checks cancellation, rescans
 * the retained workspace, targets, and optional baseline immediately before
 * exclusive `decision.json` publication, and returns the read-back `SavedPlan`.
 */
export async function decidePlan(
  options: Readonly<DecidePlanOptions>,
): Promise<SavedPlan> {
  const validated = _validateDecideInputs(options);
  const io = makeEffectivePlanStoreIo(options.io);
  const saved = await withPlanRunLock({
    scope: options.scope,
    runId: options.expected.runId,
    expectedPlansIdentity: toFileIdentity(
      options.expected.directories.plansDirectoryIdentity,
    ),
    expectedRunIdentity: toFileIdentity(
      options.expected.directories.runDirectoryIdentity,
    ),
    io,
    operation: (lock) => {
      return _decideUnderLock({
        scope: options.scope,
        expected: options.expected,
        validated,
        signal: options.signal,
        lock,
        io,
        gitEnv: options.gitEnv,
      });
    },
  });
  if (options.signal?.aborted) {
    await _reconcileAndThrowPostCommitInterrupt({
      scope: options.scope,
      saved,
      signal: options.signal,
      io,
    });
  }
  return saved;
}
