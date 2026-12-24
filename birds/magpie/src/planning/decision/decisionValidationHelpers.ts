import { join } from "node:path";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import { PLANNING_RECORD_VERSION } from "../records/recordsPathHelpers.ts";
import { createFileIdentityFromDecimalIdentity } from "../sharedHelpers/fileIdentityHelpers.ts";
import type {
  EffectivePlanStoreIo,
  PlanDecisionRecord,
  SavedPlan,
} from "../store/store.types.ts";
import {
  DECISION_FILENAME,
  DRAFT_FILENAME,
  MAX_DECISION_BYTES,
  NEW_RUN_REMEDY,
  PROGRESS_FILENAME,
} from "../store/store.constants.ts";
import {
  assertPlanFileAbsent,
  assertPrivatePlanFileOnDisk,
} from "../store/storeDirectoryHelpers.ts";
import {
  arePinnedFileRefsEqual,
  getPlanTimestamp,
  createPinnedFileRefFromPublication,
} from "../store/storePrimitivesHelpers.ts";
import { readPlanWithIo } from "../store/readPlanWithIo.ts";
import {
  DECISION_KIND_SCHEMA,
  DECISION_SOURCE_SCHEMA,
  PLAN_DECISION_RECORD_SCHEMA,
  SHA256_HEX_SCHEMA,
} from "../store/storeSchemaHelpers.ts";
import { createDecisionWorkspaceFromTree } from "../store/storeDraftDecisionSemanticsHelpers.ts";
import {
  assertMatchesExpectedPlan,
  assertScopeMatchesPlanCwd,
} from "../store/storeSemanticsHelpers.ts";
import type {
  DecidePlanOptions,
  DecideUnderLockOptions,
  ValidatedDecideInputs,
} from "./decision.types.ts";

/** Throws a clear cancellation error when `signal` has aborted. */
export function assertDecisionNotAborted(
  signal: AbortSignal | undefined,
): void {
  if (signal?.aborted) {
    throw new Error("Planning decision cancelled before publication.", {
      cause: signal.reason,
    });
  }
}

/** Verifies `expected` is a pending draft matching `digest`. */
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
      `Decision already recorded for planning run ${expected.runId}. ${NEW_RUN_REMEDY}`,
    );
  }
  if (
    expected.draft === undefined ||
    expected.files.draft === undefined ||
    expected.progress.draftPin === undefined
  ) {
    throw new Error(
      `Pending planning run ${expected.runId} is missing its pinned draft. ${NEW_RUN_REMEDY}`,
    );
  }
  if (
    digest !== expected.files.draft.sha256 ||
    digest !== expected.progress.draftPin.sha256
  ) {
    throw new Error(
      `Supplied draft digest does not match reviewed draft for run ${expected.runId}. ${NEW_RUN_REMEDY}`,
    );
  }
}

/** Validates decision inputs, cwd binding, and pending-draft expectations. */
export function validateDecideInputs(
  options: Readonly<DecidePlanOptions>,
): ValidatedDecideInputs {
  assertDecisionNotAborted(options.signal);
  const decision = DECISION_KIND_SCHEMA.parse(options.decision);
  const source = DECISION_SOURCE_SCHEMA.parse(options.source);
  const digestResult = SHA256_HEX_SCHEMA.safeParse(options.digest);
  if (!digestResult.success) {
    throw new Error(
      `Invalid draft digest: expected a 64-character lowercase SHA-256 hex digest. ${NEW_RUN_REMEDY}`,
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
    decidedAt: getPlanTimestamp(options.now),
  };
}

/** Builds and encodes the strict version-1 `decision.json` payload. */
export function encodeDecisionRecord(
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

/** Rereads disk state under lock and confirms pending draft ref+digest. */
export async function loadVerifiedPendingUnderLock(
  options: Readonly<DecideUnderLockOptions>,
): Promise<SavedPlan & { draft: NonNullable<SavedPlan["draft"]> }> {
  const { scope, expected, validated, signal, lock, io } = options;
  assertDecisionNotAborted(signal);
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
      `Planning run ${current.runId} is no longer a pending draft. ${NEW_RUN_REMEDY}`,
    );
  }
  if (current.files.draft.sha256 !== validated.digest) {
    throw new Error(
      `Reopened draft digest no longer matches reviewed digest. ${NEW_RUN_REMEDY}`,
    );
  }
  return { ...current, draft: current.draft };
}

/** Rechecks abort, reviewed progress+draft identities, and absent decision. */
export async function assertReviewedFilesBeforeLink(
  options: Readonly<{
    current: Readonly<SavedPlan>;
    signal: AbortSignal | undefined;
    runDirectory: string;
    io: EffectivePlanStoreIo;
  }>,
): Promise<void> {
  assertDecisionNotAborted(options.signal);
  const draftFileRef = options.current.files.draft;
  if (draftFileRef === undefined) {
    throw new Error(
      `Pending planning run ${options.current.runId} lacks a pinned draft. ${NEW_RUN_REMEDY}`,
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
export function assertDecisionReadBackMatches(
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
    !arePinnedFileRefsEqual({
      left: saved.files.progress,
      right: current.files.progress,
    }) ||
    !arePinnedFileRefsEqual({
      left: saved.files.draft,
      right: current.files.draft,
    }) ||
    !arePinnedFileRefsEqual({
      left: saved.files.decision,
      right: createPinnedFileRefFromPublication(published),
    })
  ) {
    throw new Error(
      `Read-back decision or reviewed draft identity failed verification. ${NEW_RUN_REMEDY}`,
    );
  }
}

/** Reads an unlocked plan from disk and confirms it matches `expected`. */
export async function readAndMatchUnlockedPlan(
  options: Readonly<{
    scope: WorkspaceScope;
    expected: Readonly<SavedPlan>;
    io: EffectivePlanStoreIo;
  }>,
): Promise<SavedPlan> {
  const current = await readPlanWithIo({
    scope: options.scope,
    id: options.expected.runId,
    expectedPlansIdentity: createFileIdentityFromDecimalIdentity(
      options.expected.directories.plansDirectoryIdentity,
    ),
    expectedRunIdentity: createFileIdentityFromDecimalIdentity(
      options.expected.directories.runDirectoryIdentity,
    ),
    allowLock: false,
    io: options.io,
  });
  assertMatchesExpectedPlan({ current, expected: options.expected });
  return current;
}
