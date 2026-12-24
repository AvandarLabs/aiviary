import { chmod, lstat, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  createCheckpointTempFixture,
  initCheckpointGitRepo,
  runCheckpointGit,
} from "../../../guards/checkpoint/__tests__/checkpointTestHelpers.ts";
import { capture } from "../../../guards/checkpoint/capture.ts";
import { parseChecks } from "../../../guards/evidence/declarations/declarationsHelpers.ts";
import {
  RUN_ENDED_AT,
  RUN_STARTED_AT,
  declareChecks,
  makeOrdinaryResult,
  writeCraftedLedger,
} from "../../../guards/evidence/ledger/__tests__/ledgerTestHelpers.ts";
import { makeExpectedRunRecordFromRun } from "../../../guards/evidence/ledger/ledgerReadHelpers.ts";
import {
  LEDGER_RECORD_VERSION,
  encodeLedgerRecordLine,
  type EndRecord,
  type LedgerRecord,
} from "../../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import type { WorkspaceScope } from "../../../guards/safety/safety.types.ts";
import { createWorkspace } from "../../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import {
  applyAnswers,
  type Resolution,
} from "../../applyAnswers/applyAnswers.ts";
import { loadBaseline, type Baseline } from "../../baseline/loadBaseline.ts";
import type { Draft, PlanningDepth } from "../../records/records.types.ts";
import {
  createPlanningScope,
  scanPlanTree,
} from "../../workspace/workspaceHelpers.ts";
import type {
  PlanDeclarations,
  PlanProgressInput,
  SavedPlan,
} from "../store.types.ts";
import { DRAFT_FILENAME, PROGRESS_FILENAME } from "../store.constants.ts";
import {
  allocatePlanRunId,
  publishDraft,
  saveProgress,
} from "../storeHelpers.ts";
import {
  DATES_CHECK,
  DATES_DECLARATIONS,
  FIXED_NOW,
  PLAN_GOAL,
  makeDraftFixture,
  makeExplorationFixture,
  writeDatesFile,
} from "./storeFixtureHelpers.ts";

/** Creates a disposable project and validated planning scope. */
export async function createPlanHarness(
  options: Readonly<{ git?: boolean }> = {},
): Promise<{
  root: string;
  cwd: string;
  home: string;
  datePath: string;
  scope: WorkspaceScope;
}> {
  const fixture = await createCheckpointTempFixture();
  if (options.git === true) {
    await initCheckpointGitRepo(fixture.cwd);
  }
  const datePath = await writeDatesFile(fixture.cwd);
  if (options.git === true) {
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["add", "src/date.ts"],
    });
    await runCheckpointGit({
      repositoryDirectory: fixture.cwd,
      args: ["commit", "-m", "add dates file"],
    });
  }
  const home = join(fixture.root, "magpie-home");
  const scope = await createPlanningScope({
    cwd: fixture.cwd,
    home,
    create: true,
  });
  return { root: fixture.root, cwd: fixture.cwd, home, datePath, scope };
}

/** Builds a valid initial `PlanProgressInput` pinned to `scope`. */
export async function createInitialProgress(
  options: Readonly<{
    scope: WorkspaceScope;
    depth?: PlanningDepth;
    declarations?: PlanDeclarations;
    baseline?: Baseline;
    resolutions?: Resolution[];
  }>,
): Promise<PlanProgressInput> {
  const depth = options.depth ?? "full";
  const declarations = options.declarations ?? DATES_DECLARATIONS;
  const runId = allocatePlanRunId();
  const tree = await scanPlanTree({
    scope: options.scope,
    runId,
    declarationDigest: declarations.declarationDigest,
  });
  const exploration = makeExplorationFixture(depth);
  return {
    runId,
    inputs: { goal: PLAN_GOAL, depth },
    tree,
    declarations,
    ...(options.baseline !== undefined ? { baseline: options.baseline } : {}),
    findings: exploration.findings,
    questions: exploration.questions,
    resolutions: options.resolutions ?? [],
  };
}

/** Advances a fresh `full` run all the way to a pending frozen draft. */
export async function createPendingPlan(
  options: Readonly<{
    scope: WorkspaceScope;
    declarations?: PlanDeclarations;
    baseline?: Baseline;
    draft?: Draft;
  }>,
): Promise<SavedPlan> {
  const initial = await createInitialProgress({
    scope: options.scope,
    depth: "full",
    declarations: options.declarations,
    baseline: options.baseline,
  });
  const created = await saveProgress({
    scope: options.scope,
    progress: initial,
    now: () => {
      return FIXED_NOW;
    },
  });
  const resolved = applyAnswers({
    questions: created.progress.questions,
    resolutions: created.progress.resolutions,
    answers: JSON.stringify({ Q1: "dismiss", Q2: "A" }),
  });
  const answered = await saveProgress({
    scope: options.scope,
    expected: created,
    progress: { ...created.progress, resolutions: resolved },
    now: () => {
      return FIXED_NOW;
    },
  });
  return publishDraft({
    scope: options.scope,
    expected: answered,
    draft: options.draft ?? makeDraftFixture(),
    now: () => {
      return FIXED_NOW;
    },
  });
}

function _createHistoricalResultRecords(
  baselineDigest: string,
): LedgerRecord[] {
  const resultRecord = {
    version: LEDGER_RECORD_VERSION,
    type: "result" as const,
    ...makeOrdinaryResult({
      phase: "baseline",
      attempt: 0,
      id: "dates",
      digest: baselineDigest,
      exitCode: 1,
    }),
  };
  const endRecord: EndRecord = {
    version: LEDGER_RECORD_VERSION,
    type: "end",
    verdict: "unverified",
    reason: "Baseline captured before planning.",
    finalAttempt: 0,
    repairs: 0,
    finalDigest: "unknown",
    endedAt: RUN_ENDED_AT,
  };
  return [resultRecord, endRecord];
}

/** Creates a valid private historical evidence baseline run under birdHome. */
export async function createRealBaselineRun(
  options: Readonly<{
    cwd: string;
    packageDir: string;
    scope: WorkspaceScope;
  }>,
): Promise<{ baseline: Baseline; runDirectory: string }> {
  const workspace = await createWorkspace({
    cwd: options.cwd,
    packageDir: options.packageDir,
  });
  const checkpoint = await capture(workspace);
  const selection = declareChecks(DATES_CHECK);
  const baselineDigest = await checkpoint.tree.scan(
    selection.declarationDigest,
  );
  const runRecord = makeExpectedRunRecordFromRun({
    selection,
    workspace,
    checkpoint,
    startedAt: RUN_STARTED_AT,
  });
  const records = [
    runRecord,
    ..._createHistoricalResultRecords(baselineDigest),
  ];
  await writeCraftedLedger({
    selection,
    workspace,
    checkpoint,
    content: Buffer.concat(records.map(encodeLedgerRecordLine)),
  });
  const parsedSelection = parseChecks(JSON.stringify(DATES_CHECK));
  const sourceId = basename(checkpoint.directory).slice("run-".length);
  const baseline = await loadBaseline({
    scope: options.scope,
    selection: parsedSelection,
    sourceId,
  });
  if (baseline === undefined) {
    throw new Error("Expected loaded historical baseline.");
  }
  return { baseline, runDirectory: checkpoint.directory };
}

/** Swaps `draft.json` to an identical-byte inode and updates progress. */
export async function swapDraftToIdenticalReplacementInode(
  options: Readonly<{
    root: string;
    runDir: string;
    pending: Readonly<SavedPlan>;
    tag: string;
  }>,
): Promise<void> {
  const draftPath = join(options.runDir, DRAFT_FILENAME);
  const progressPath = join(options.runDir, PROGRESS_FILENAME);
  const originalDraftBytes = await readFile(draftPath);
  const cloneDraftPath = join(options.root, `clone-draft-${options.tag}.json`);
  await writeFile(cloneDraftPath, originalDraftBytes, { mode: 0o600 });
  await chmod(cloneDraftPath, 0o600);
  await rename(cloneDraftPath, draftPath);
  const newDraftStats = await lstat(draftPath, { bigint: true });
  const updatedProgress = {
    ...options.pending.progress,
    draftPin: {
      identity: {
        dev: newDraftStats.dev.toString(10),
        ino: newDraftStats.ino.toString(10),
      },
      sha256: options.pending.draftSha256,
    },
  };
  const cloneProgressPath = join(
    options.root,
    `clone-progress-${options.tag}.json`,
  );
  await writeFile(cloneProgressPath, `${JSON.stringify(updatedProgress)}\n`, {
    mode: 0o600,
  });
  await chmod(cloneProgressPath, 0o600);
  await rename(cloneProgressPath, progressPath);
}
