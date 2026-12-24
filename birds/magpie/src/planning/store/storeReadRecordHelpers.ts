import { join } from "node:path";
import {
  makeEffectiveLedgerIo,
  readBoundedPrivateFile,
} from "../../guards/evidence/ledgerIoHelpers/ledgerIoHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import { deriveCoverage } from "../records/recordsHelpers.ts";
import { PLANNING_RECORD_VERSION } from "../records/recordsPathHelpers.ts";
import {
  createDecimalIdentityFromFileIdentity,
  createFileIdentityFromDecimalIdentity,
} from "../sharedHelpers/fileIdentityHelpers.ts";
import { decodeStrictJsonObject } from "../sharedHelpers/jsonObjectHelpers.ts";
import type {
  EffectivePlanStoreIo,
  PinnedFileRef,
  PlanProgressRecord,
  VerifiedDecisionRead,
  VerifiedDraftRead,
} from "./store.types.ts";
import {
  DECISION_FILENAME,
  DRAFT_FILENAME,
  MAX_DECISION_BYTES,
  MAX_DRAFT_BYTES,
  MAX_PROGRESS_BYTES,
  NEW_RUN_REMEDY,
  PROGRESS_FILENAME,
} from "./store.constants.ts";
import {
  assertPlanFileAbsent,
  doesPlanFileExist,
} from "./storeDirectoryHelpers.ts";
import {
  assertDecisionMatchesPlan,
  assertFrozenDraftMatchesProgress,
} from "./storeDraftDecisionSemanticsHelpers.ts";
import { createPinnedFileRefFromPublication } from "./storePrimitivesHelpers.ts";
import {
  FROZEN_DRAFT_RECORD_SCHEMA,
  PLAN_DECISION_RECORD_SCHEMA,
  PLAN_PROGRESS_RECORD_SCHEMA,
} from "./storeSchemaHelpers.ts";
import {
  assertProgressSemantics,
  assertScopeMatchesPlanCwd,
} from "./storeSemanticsHelpers.ts";

/** Decodes, validates, and derives coverage from verified draft bytes. */
function _decodeAndVerifyDraftBytes(
  options: Readonly<{
    rawBytes: Buffer;
    sha256: string;
    identity: FileIdentity;
    progress: Readonly<PlanProgressRecord>;
  }>,
): VerifiedDraftRead {
  const rawObject = decodeStrictJsonObject({
    rawBytes: options.rawBytes,
    label: "planning draft",
    maxBytes: MAX_DRAFT_BYTES,
    rejectForbiddenKeys: true,
  });
  const draft = FROZEN_DRAFT_RECORD_SCHEMA.parse(rawObject);
  assertFrozenDraftMatchesProgress({ progress: options.progress, draft });
  const coverage = deriveCoverage({
    version: PLANNING_RECORD_VERSION,
    spec: draft.spec,
    plan: draft.plan,
  });
  return {
    draft,
    fileRef: {
      identity: createDecimalIdentityFromFileIdentity(options.identity),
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
    expectedIdentity: createFileIdentityFromDecimalIdentity(
      options.progress.draftPin.identity,
    ),
    io: makeEffectiveLedgerIo(options.io),
  });
  if (sha256 !== options.progress.draftPin.sha256) {
    throw new Error(
      `Planning draft SHA-256 mismatch against pinned progress. ${NEW_RUN_REMEDY}`,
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
  if (!(await doesPlanFileExist({ filePath: decisionPath, io: options.io }))) {
    return undefined;
  }
  const { rawBytes, sha256, identity } = await readBoundedPrivateFile({
    filePath: decisionPath,
    label: "planning decision",
    maxBytes: MAX_DECISION_BYTES,
    io: makeEffectiveLedgerIo(options.io),
  });
  const rawObject = decodeStrictJsonObject({
    rawBytes,
    label: "planning decision",
    maxBytes: MAX_DECISION_BYTES,
    rejectForbiddenKeys: true,
  });
  const decision = PLAN_DECISION_RECORD_SCHEMA.parse(rawObject);
  assertDecisionMatchesPlan({
    progress: options.progress,
    draftPin: options.draftPin,
    decision,
  });
  return {
    decision,
    fileRef: createPinnedFileRefFromPublication({ identity, sha256 }),
    byteLength: BigInt(rawBytes.byteLength),
  };
}

/** Reads, decodes, and semantically validates `progress.json` for `runId`. */
export async function readValidatedProgressFile(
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
  const rawProgress = decodeStrictJsonObject({
    rawBytes: progressRead.rawBytes,
    label: "planning progress",
    maxBytes: MAX_PROGRESS_BYTES,
    rejectForbiddenKeys: true,
  });
  const progress = PLAN_PROGRESS_RECORD_SCHEMA.parse(rawProgress);
  assertProgressSemantics({ progress, expectedRunId: options.runId });
  assertScopeMatchesPlanCwd({ scope: options.scope, tree: progress.tree });
  return {
    progress,
    progressRef: {
      identity: createDecimalIdentityFromFileIdentity(progressRead.identity),
      sha256: progressRead.sha256,
    },
    progressBytes: BigInt(progressRead.rawBytes.byteLength),
  };
}

/** Reads optional `draft.json` and `decision.json` files for `progress`. */
export async function readOptionalDraftAndDecision(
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
