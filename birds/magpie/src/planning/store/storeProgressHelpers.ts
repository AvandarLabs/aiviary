import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { Resolution } from "../applyAnswers/applyAnswers.ts";
import { PLANNING_RECORD_VERSION } from "../records/recordsPathHelpers.ts";
import { createFileIdentityFromDecimalIdentity } from "../sharedHelpers/fileIdentityHelpers.ts";
import type {
  EffectivePlanStoreIo,
  HeldPlanLock,
  ParsedPlanProgressInput,
  PlanProgressRecord,
  SavedPlan,
} from "./store.types.ts";
import { MAX_PROGRESS_BYTES, NEW_RUN_REMEDY } from "./store.constants.ts";
import {
  cleanupEmptyCreatedRunDirectory,
  createNewRunDirectory,
} from "./storeDirectoryHelpers.ts";
import { withPlanRunLock } from "./storeLockHelpers.ts";
import {
  arePinnedFileRefsEqual,
  createPinnedFileRefFromPublication,
} from "./storePrimitivesHelpers.ts";
import { replaceProgressAtomically } from "./storePublishHelpers.ts";
import { readPlanWithIo } from "./readPlanWithIo.ts";
import { revalidateWorkspaceAndBaseline } from "./revalidateWorkspaceAndBaseline.ts";
import { PLAN_PROGRESS_RECORD_SCHEMA } from "./storeSchemaHelpers.ts";
import {
  assertMatchesExpectedPlan,
  assertProgressSemantics,
  assertScopeMatchesPlanCwd,
} from "./storeSemanticsHelpers.ts";

/** Options for updating an existing planning run's progress under lock. */
export type ProgressLockUpdateOptions = {
  scope: WorkspaceScope;
  expected: Readonly<SavedPlan>;
  nextRecord: PlanProgressRecord;
  payload: Buffer;
  io: EffectivePlanStoreIo;
  gitEnv?: Record<string, string>;
};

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

/** Verifies an answer update keeps immutable fields and advances answers. */
export function assertProgressUpdateValid(
  options: Readonly<{
    current: Readonly<PlanProgressRecord>;
    next: Readonly<PlanProgressRecord>;
  }>,
): void {
  const { current, next: updatedProgress } = options;
  if (current.draftPin !== undefined) {
    throw new Error(
      `Cannot update progress after draft publication. ${NEW_RUN_REMEDY}`,
    );
  }
  if (
    _serializeImmutableProgressFields(current) !==
    _serializeImmutableProgressFields(updatedProgress)
  ) {
    throw new Error(
      "Progress updates may only advance resolutions, not alter pinned inputs or context.",
    );
  }
  const nextById = new Map<string, Resolution>();
  updatedProgress.resolutions.forEach((resolution) => {
    nextById.set(resolution.questionId, resolution);
  });
  const preservesPrior = current.resolutions.every((prior) => {
    return (
      JSON.stringify(nextById.get(prior.questionId)) === JSON.stringify(prior)
    );
  });
  if (
    !preservesPrior ||
    updatedProgress.resolutions.length <= current.resolutions.length
  ) {
    throw new Error(
      "Progress update must preserve existing answers and resolve at least one new question.",
    );
  }
}

/** Serializes a validated `PlanProgressRecord` and checks its 16 MiB cap. */
export function encodeProgressRecord(
  record: Readonly<PlanProgressRecord>,
): Buffer {
  const validated = PLAN_PROGRESS_RECORD_SCHEMA.parse(record);
  const payload = Buffer.from(`${JSON.stringify(validated)}\n`, "utf8");
  if (payload.byteLength > MAX_PROGRESS_BYTES) {
    throw new Error("Planning progress record exceeds 16 MiB byte cap.");
  }
  return payload;
}

/** Publishes `progress.json`, rereads from disk, and verifies state+ref. */
async function _publishAndReadBackProgress(
  options: Readonly<{
    scope: WorkspaceScope;
    runId: string;
    lock: HeldPlanLock;
    payload: Buffer;
    io: EffectivePlanStoreIo;
  }>,
): Promise<SavedPlan> {
  const published = await replaceProgressAtomically(options);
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
    !arePinnedFileRefsEqual({
      left: saved.files.progress,
      right: createPinnedFileRefFromPublication(published),
    })
  ) {
    throw new Error("Read-back progress state, identity, or SHA-256 mismatch.");
  }
  return saved;
}

/** Creates a brand-new planning run directory and publishes progress. */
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
  const directories = await createNewRunDirectory({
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
    await cleanupEmptyCreatedRunDirectory({ directories, io: options.io });
    throw error;
  }
}

/** Creates a validated `PlanProgressRecord` from parsed input and clocks. */
export function createProgressRecordFromInput(
  options: Readonly<{
    parsedInput: Readonly<ParsedPlanProgressInput>;
    createdAt: string;
    updatedAt: string;
  }>,
): PlanProgressRecord {
  const { parsedInput, createdAt, updatedAt } = options;
  return PLAN_PROGRESS_RECORD_SCHEMA.parse({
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
  assertProgressUpdateValid({ current: current.progress, next: nextRecord });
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
export async function updateExistingProgress(
  options: Readonly<ProgressLockUpdateOptions>,
): Promise<SavedPlan> {
  return withPlanRunLock({
    scope: options.scope,
    runId: options.expected.runId,
    expectedPlansIdentity: createFileIdentityFromDecimalIdentity(
      options.expected.directories.plansDirectoryIdentity,
    ),
    expectedRunIdentity: createFileIdentityFromDecimalIdentity(
      options.expected.directories.runDirectoryIdentity,
    ),
    io: options.io,
    operation: (lock) => {
      return _runProgressUpdateUnderLock({ ...options, lock });
    },
  });
}

/** Validates and creates a brand-new planning run from initial progress. */
export async function saveInitialProgress(
  options: Readonly<{
    scope: WorkspaceScope;
    parsedInput: Readonly<ParsedPlanProgressInput>;
    timestamp: string;
    io: EffectivePlanStoreIo;
    gitEnv?: Record<string, string>;
  }>,
): Promise<SavedPlan> {
  const record = createProgressRecordFromInput({
    parsedInput: options.parsedInput,
    createdAt: options.parsedInput.createdAt ?? options.timestamp,
    updatedAt: options.timestamp,
  });
  assertProgressSemantics({ progress: record, expectedRunId: record.runId });
  assertScopeMatchesPlanCwd({ scope: options.scope, tree: record.tree });
  return _createNewPlanRun({
    scope: options.scope,
    record,
    payload: encodeProgressRecord(record),
    io: options.io,
    gitEnv: options.gitEnv,
  });
}
