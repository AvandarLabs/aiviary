import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { initCheckpointGitRepo } from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import type { Checkpoint } from "../../../guards/checkpoint/checkpoint.types.ts";
import { capture } from "../../../guards/checkpoint/capture.ts";
import {
  MAX_LEDGER_CHECKS,
  createSelectionFromChecks,
  type Check,
} from "../../../guards/evidence/declarations/declarationsHelpers.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  makeOrdinaryResult,
  writeCraftedLedger,
} from "../../../guards/evidence/ledger/__tests__/ledgerTestHelpers.ts";
import { makeExpectedRunRecordFromRun } from "../../../guards/evidence/ledger/ledgerReadHelpers.ts";
import type {
  DeclaredSelection,
  EndRecord,
  LedgerRecord,
  ResultRecord,
  RunRecord,
} from "../../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import type {
  Workspace,
  WorkspaceScope,
} from "../../../guards/safety/safety.types.ts";
import { createWorkspace } from "../../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import {
  createBaselineHarness,
  encodeRecords,
  makeUnverifiedBaselineEnd,
  toResultRecord,
} from "../../../planning/__tests__/planningBaselineTestHelpers.ts";
import { createPlanningScope } from "../../../planning/workspace/workspaceHelpers.ts";
import { readStepEvidence } from "../readStepEvidence.ts";
import { saveSeenPaths } from "../seenPathsHelpers.ts";

/** First check of the test step. */
export const DATES_CHECK = { id: "dates", command: "pnpm test dates" };

type StepProject = {
  cwd: string;
  datePath: string;
  workspace: Workspace;
  checkpoint: Checkpoint;
  scope: WorkspaceScope;
};

/** A disposable project whose step evidence can be read. */
export type StepHarness = Pick<
  StepProject,
  "cwd" | "datePath" | "checkpoint"
> & {
  run: RunRecord;
  scanDigest: () => Promise<string>;
  writeLedger: (records: readonly LedgerRecord[]) => Promise<string>;
  saveSeenPaths: () => ReturnType<typeof saveSeenPaths>;
  /** Reads with the hash of the ledger as it is now, unless one is given. */
  read: (
    overrides?: Readonly<{ checks?: readonly Check[]; ledgerSha256?: string }>,
  ) => ReturnType<typeof readStepEvidence>;
};

/** Hashes a file as it is now. */
export async function hashFile(path: string): Promise<string> {
  return createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
}

/** Creates a project with a snapshot, in a Git repository if asked. */
async function _createStepProject(useGit: boolean): Promise<StepProject> {
  const { fixture, datePath, ...plain } = await createBaselineHarness();
  const { cwd, packageDir, birdHome } = fixture;
  if (!useGit) {
    return { cwd, datePath, ...plain };
  }
  await initCheckpointGitRepo(cwd);
  const workspace = await createWorkspace({ cwd, packageDir });
  return {
    cwd,
    datePath,
    workspace,
    checkpoint: await capture(workspace),
    scope: await createPlanningScope({ cwd, home: birdHome, create: false }),
  };
}

/** Hashes a ledger as it is now. A missing one has a hash that fits nothing. */
async function _hashLedger(ledgerPath: string): Promise<string> {
  return hashFile(ledgerPath).catch(() => {
    return "0".repeat(64);
  });
}

/** Creates the selection of checks that a step's ledger names. */
function _createSelection(checks: readonly Check[]): DeclaredSelection {
  const selection = createSelectionFromChecks({
    checks,
    maxChecks: MAX_LEDGER_CHECKS,
  });
  if (selection.kind !== "declared") {
    throw new Error(`The test checks are not valid: ${selection.kind}.`);
  }
  return selection;
}

/** Captures a disposable project the way the child does before its checks. */
export async function createStepHarness(
  options: Readonly<{ checks?: readonly Check[]; useGit?: boolean }> = {},
): Promise<StepHarness> {
  const {
    checks = [DATES_CHECK, { id: "types", command: "pnpm type-check" }],
    useGit = false,
  } = options;
  const { cwd, datePath, workspace, checkpoint, scope } =
    await _createStepProject(useGit);
  const selection = _createSelection(checks);
  const run = makeExpectedRunRecordFromRun({
    selection,
    workspace,
    checkpoint,
    startedAt: RUN_STARTED_AT,
  });
  const ledgerPath = join(checkpoint.directory, "ledger.jsonl");
  return {
    cwd,
    run,
    datePath,
    checkpoint,
    scanDigest: () => {
      return checkpoint.tree.scan(selection.declarationDigest);
    },
    writeLedger: async (records: readonly LedgerRecord[]) => {
      const content = encodeRecords(records);
      await writeCraftedLedger({ selection, workspace, checkpoint, content });
      return ledgerPath;
    },
    saveSeenPaths: () => {
      return saveSeenPaths(checkpoint);
    },
    read: async (overrides = {}) => {
      return readStepEvidence({
        scope,
        checks,
        guardRunId: checkpoint.tree.runId,
        ledgerSha256: await _hashLedger(ledgerPath),
        ...overrides,
      });
    },
  };
}

/** Builds one row with an exit code. Attempt zero is the baseline. */
export function createResultRow(
  options: Readonly<{
    id: string;
    digest: string;
    exitCode: number;
    attempt?: number;
    afterDigest?: string;
    tail?: string;
    spill?: ResultRecord["spill"];
  }>,
): ResultRecord {
  const { attempt = 0 } = options;
  return toResultRecord(
    makeOrdinaryResult({
      ...options,
      phase: attempt === 0 ? "baseline" : "completion",
      attempt,
    }),
  );
}

/** Builds an End that follows completion passes. */
export function createEnd(overrides: Readonly<Partial<EndRecord>>): EndRecord {
  return {
    ...makeUnverifiedBaselineEnd(),
    endedAt: RUN_ENDED_AT,
    ...overrides,
  };
}

/** Writes a finished measurement of `dates` (exit 1) and `types` (exit 0). */
export async function writeMeasurement(
  harness: Readonly<StepHarness>,
): Promise<{ ledgerPath: string; records: LedgerRecord[] }> {
  const digest = await harness.scanDigest();
  const records = [
    harness.run,
    createResultRow({ id: "dates", digest, exitCode: 1, tail: "1 failed" }),
    createResultRow({ id: "types", digest, exitCode: 0 }),
    makeUnverifiedBaselineEnd(),
  ];
  return { ledgerPath: await harness.writeLedger(records), records };
}
