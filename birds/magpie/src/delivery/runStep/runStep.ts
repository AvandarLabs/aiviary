import { makeDeclarationDigestFromChecks } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import { sanitizeReasonText } from "../../guards/evidence/completion/completionHelpers.ts";
import { writeStepFile } from "../buildChild/stepFileHelpers.ts";
import type { SettledBuildStatus } from "../conversation/buildConversation.types.ts";
import {
  readStepEvidence,
  type StepEvidence,
} from "../evidence/readStepEvidence.ts";
import { readStepSnapshotFiles } from "../evidence/readStepSnapshotFiles.ts";
import { findGitDrift, readGitPins } from "../gitState/gitStateHelpers.ts";
import type {
  BuildRecord,
  StepOutcome,
  StepRecord,
  TreeChange,
  TreeState,
} from "../records/delivery.types.ts";
import {
  captureTreeState,
  diffTreeStates,
} from "../treeState/treeStateHelpers.ts";
import { buildStepFix } from "./buildStepFix.ts";
import { BuildStopError } from "./buildStopError.ts";
import type { RunStepOptions, StepResult } from "./runStep.types.ts";
import {
  describeUnfinishedCheck,
  findEvidenceProblem,
  findSnapshotProblem,
  findStatusProblem,
  formatChanges,
} from "./stepProblemHelpers.ts";

/** One step while it runs. Its last six fields fill up on the way. */
type StepRun = {
  readonly request: Readonly<RunStepOptions>;
  readonly stepNumber: number;
  readonly startedAt: string;
  /** The files as the build last left them, if it knows them. */
  readonly lastFiles: TreeState | undefined;
  /**
   * Files to save after a stop instead of the current ones.
   *
   * Set when files changed outside of a step. A resume then still finds those
   * changes and shows them, because a person may have made them.
   */
  keptFiles: TreeState | undefined;
  /** Run whose snapshot the child has named, even if it is lost later. */
  snapshotRunId: string | undefined;
  before: TreeState | undefined;
  status: SettledBuildStatus | undefined;
  after: TreeState | undefined;
  evidence: StepEvidence | undefined;
};

/**
 * Says who can have changed files outside of a step.
 *
 * A command that the model left running outlives its step, so such a change is
 * not proof of a hand edit.
 */
const _UNKNOWN_WRITER =
  "A person, or a process that this build left running, may have written them.";

/**
 * Returns the files that the build left behind, or `undefined` if unknown.
 *
 * After a crash or an unreadable stop, any difference can be its own work.
 */
function _getLastFiles(record: Readonly<BuildRecord>): TreeState | undefined {
  const { steps, isTreeSaved, savedTree, startTree } = record;
  return isTreeSaved || steps.length === 0
    ? (savedTree ?? startTree)
    : undefined;
}

/** Marks the saved files as out of date and numbers the step. */
async function _startStep(request: Readonly<RunStepOptions>): Promise<StepRun> {
  const { context } = request;
  const { record: lastRecord } = context.getBuild();
  const lastStep = lastRecord.steps.at(-1);
  const startedAt = new Date().toISOString();
  await context.save((record) => {
    return { ...record, isTreeSaved: false };
  });
  return {
    request,
    stepNumber: (lastStep?.stepNumber ?? 0) + 1,
    startedAt,
    lastFiles: _getLastFiles(lastRecord),
    keptFiles: undefined,
    snapshotRunId: undefined,
    before: undefined,
    status: undefined,
    after: undefined,
    evidence: undefined,
  };
}

/** Closes the child and waits for its exit, however it ends. */
async function _closeChild(run: StepRun): Promise<void> {
  await run.request.conversation.close().catch(() => {
    return undefined;
  });
}

/** Reads the ledger of a step with checks. */
async function _readEvidence(
  run: Readonly<StepRun>,
): Promise<StepEvidence | undefined> {
  const { request, status } = run;
  const { guardRunId, ledgerSha256 } = status ?? {};
  if (
    request.checks.length === 0 ||
    guardRunId === undefined ||
    ledgerSha256 === undefined
  ) {
    return undefined;
  }
  const evidence = readStepEvidence({
    scope: request.context.scope,
    checks: request.checks,
    guardRunId,
    ledgerSha256,
  });
  // A stopped step proves nothing, so its ledger is only shown if it is intact.
  return status?.outcome === "stopped"
    ? evidence.catch(() => {
        return undefined;
      })
    : evidence;
}

/** Lists the files that changed during the step, as far as it is known. */
function _getChanges(
  run: Readonly<Pick<StepRun, "before" | "after">>,
): TreeChange[] {
  const { before, after } = run;
  return before === undefined || after === undefined
    ? []
    : diffTreeStates({ before, after });
}

/** Reads the files before the step, which must be as the build left them. */
async function _captureBeforeStep(run: StepRun): Promise<TreeState> {
  const { request, lastFiles } = run;
  const { context, label } = request;
  const { savedTree, startTree } = context.getBuild().record;
  const before = await captureTreeState({
    scope: context.scope,
    retained: savedTree ?? startTree,
  });
  const edits =
    lastFiles === undefined
      ? []
      : diffTreeStates({ before: lastFiles, after: before });
  if (edits.length > 0) {
    run.keptFiles = lastFiles;
    throw new Error(
      `Files changed before ${label} started${formatChanges(edits)} ${_UNKNOWN_WRITER}`,
    );
  }
  return before;
}

/** Writes `step.json`, runs the step, and reads what it left behind. */
async function _executeStep(run: StepRun): Promise<SettledBuildStatus> {
  const { request, stepNumber } = run;
  const { context, conversation, kind, checks, requiresFailing } = request;
  const { scope } = context;
  const { record } = context.getBuild();
  await writeStepFile({
    scope,
    step: {
      version: 1,
      buildId: record.buildId,
      nonce: conversation.nonce,
      stepNumber,
      kind,
      checks: [...checks],
      declarationDigest: makeDeclarationDigestFromChecks(checks),
      requiresFailing,
    },
  });
  const before = await _captureBeforeStep(run);
  run.before = before;
  const status = await conversation.sendStep({
    stepNumber,
    message: request.message,
    onSnapshot: (guardRunId) => {
      run.snapshotRunId = guardRunId;
    },
  });
  run.status = status;
  if (status.outcome === "stopped" || request.completeRecord !== undefined) {
    await _closeChild(run);
  }
  run.after = await captureTreeState({ scope, retained: before });
  return status;
}

/** Compares a step without checks with its snapshot and the parent's scans. */
async function _findUncheckedProblem(
  options: Readonly<{ run: Readonly<StepRun>; status: SettledBuildStatus }>,
): Promise<string | undefined> {
  const { run, status } = options;
  const { request, before } = run;
  const { scope, signal } = request.context;
  if (signal.aborted || before === undefined) {
    return `The run was aborted during ${request.label}.`;
  }
  const { guardRunId } = status;
  return findSnapshotProblem({
    request,
    before,
    changes: _getChanges(run),
    snapshotFiles:
      guardRunId === undefined
        ? undefined
        : await readStepSnapshotFiles({ scope, guardRunId }),
  });
}

/**
 * Finds an edit between the parent's scan and the checks of a measurement.
 *
 * The checks changed nothing if their record is in order, and a measurement
 * without checks runs nothing. A change then came from somewhere else.
 */
function _findLateEditProblem(
  options: Readonly<{ run: StepRun; recordProblem: string | undefined }>,
): string | undefined {
  const { run, recordProblem } = options;
  const { label, kind, checks } = run.request;
  const changes = _getChanges(run);
  const isLateEdit =
    kind === "measurement" &&
    changes.length > 0 &&
    (checks.length === 0 || recordProblem === undefined);
  if (!isLateEdit) {
    return recordProblem;
  }
  run.keptFiles = run.before;
  const problem =
    recordProblem ??
    `Files changed before the checks of ${label} ran${formatChanges(changes)}`;
  return `${problem} ${_UNKNOWN_WRITER}`;
}

/** Finds a branch, commit, or index that moved since the build started. */
async function _findGitProblem(
  run: Readonly<StepRun>,
): Promise<string | undefined> {
  const { context, label } = run.request;
  const { startGit } = context.getBuild().record;
  if (startGit === undefined) {
    return undefined;
  }
  const currentGit = await readGitPins({ scope: context.scope });
  const drift =
    currentGit && findGitDrift({ before: startGit, after: currentGit });
  return drift === undefined
    ? undefined
    : `Git ${drift} changed during ${label}.`;
}

/** Finds the first reason not to accept what the child said. */
async function _findStepProblem(
  options: Readonly<{ run: StepRun; status: SettledBuildStatus }>,
): Promise<string | undefined> {
  const { run, status } = options;
  const { request } = run;
  const { outcome } = status;
  const statusProblem = findStatusProblem({ request, status });
  if (statusProblem !== undefined) {
    return statusProblem;
  }
  const evidence = await _readEvidence(run);
  run.evidence = evidence;
  if (outcome === "stopped") {
    return _findGitProblem(run);
  }
  const recordProblem =
    evidence === undefined
      ? await _findUncheckedProblem({ run, status })
      : findEvidenceProblem({
          request,
          outcome,
          evidence,
          changes: _getChanges(run),
        });
  return (
    _findLateEditProblem({ run, recordProblem }) ?? (await _findGitProblem(run))
  );
}

/** Returns the run of the step, whose snapshot has the files from before it. */
function _getGuardRunId(run: Readonly<StepRun>): string | undefined {
  return run.status?.guardRunId ?? run.snapshotRunId;
}

/** Creates the record of a step from what it has proved so far. */
function _createStepRecord(
  options: Readonly<{ run: Readonly<StepRun>; outcome: StepOutcome }>,
): StepRecord {
  const { run, outcome } = options;
  const { request, evidence } = run;
  return {
    stepNumber: run.stepNumber,
    kind: request.kind,
    label: request.label,
    outcome,
    guardRunId: _getGuardRunId(run),
    startRows: evidence?.startRows ?? [],
    rows: evidence?.rows ?? [],
    repairs: evidence?.repairs ?? 0,
    changes: _getChanges(run),
    startedAt: run.startedAt,
    endedAt: new Date().toISOString(),
  };
}

/**
 * Saves the step's record, and the files after it unless they are unknown.
 *
 * Kept files stay marked as out of date, because nobody knows who changed the
 * current ones. The caller of a step that ended by itself can add to the save.
 */
async function _saveStep(
  options: Readonly<{ run: StepRun; step: StepRecord; result?: StepResult }>,
): Promise<void> {
  const { run, step, result } = options;
  const { request, before, after, keptFiles } = run;
  const { context, completeRecord } = request;
  await context.save((currentRecord) => {
    const record: BuildRecord = {
      ...currentRecord,
      steps: [...currentRecord.steps, step],
      ...(after === undefined
        ? {}
        : { savedTree: after, isTreeSaved: keptFiles === undefined }),
    };
    return result === undefined || before === undefined || after === undefined
      ? record
      : (completeRecord?.({ record, result, before, after }) ?? record);
  });
}

/**
 * Reads the files after a stop, or returns `undefined` if they are unknown.
 *
 * If the files before the step could not be read, a new scan could miss a path
 * that they knew. The last saved files then stay, marked as out of date.
 */
async function _captureAfterStop(
  run: Readonly<StepRun>,
): Promise<TreeState | undefined> {
  const { request, before } = run;
  if (before === undefined) {
    return undefined;
  }
  return captureTreeState({
    scope: request.context.scope,
    retained: before,
  }).catch(() => {
    return undefined;
  });
}

/**
 * Keeps the older files if a stopped measurement left other ones behind.
 *
 * A measurement may not change files, so a person may have written them while
 * its checks ran. A resume then still finds them and shows them.
 */
function _keepFilesOfMeasurement(run: StepRun): void {
  if (run.request.kind === "measurement" && _getChanges(run).length > 0) {
    run.keptFiles = run.before;
    run.after = run.before;
  }
}

/**
 * Keeps the older files if a fix ended but its files could not be read.
 *
 * Nobody could judge or undo that fix. A resume then lists its files instead of
 * taking them for work that the build wants to keep.
 */
function _keepFilesOfUnreadFix(run: StepRun): void {
  const { request, status, after } = run;
  if (
    request.completeRecord !== undefined &&
    status !== undefined &&
    after === undefined
  ) {
    run.keptFiles = run.before;
  }
}

/** Says why a step did not pass, and names the check that did not finish. */
function _createReason(
  options: Readonly<{
    status: SettledBuildStatus;
    evidence: StepEvidence | undefined;
  }>,
): string | undefined {
  const { status, evidence } = options;
  const parts = [
    evidence && describeUnfinishedCheck(evidence),
    status.reason,
  ].filter((part) => {
    return part !== undefined;
  });
  return parts.length === 0 ? undefined : parts.join(" ");
}

/**
 * Closes the child, saves the step as stopped, and creates the build's stop.
 *
 * The files are read after the child's exit, so that the partial work of a
 * model step is never taken for a hand edit later.
 */
async function _createStop(
  options: Readonly<{ run: StepRun; cause: unknown }>,
): Promise<BuildStopError> {
  const { run, cause } = options;
  const { context, label } = run.request;
  await _closeChild(run);
  _keepFilesOfUnreadFix(run);
  run.after = run.keptFiles ?? (await _captureAfterStop(run));
  _keepFilesOfMeasurement(run);
  const step = _createStepRecord({ run, outcome: "stopped" });
  const saveProblem = await _saveStep({ run, step }).then(
    () => {
      return "";
    },
    () => {
      return " Magpie could not save the result of this step.";
    },
  );
  const rawReason = cause instanceof Error ? cause.message : String(cause);
  return new BuildStopError({
    stop: {
      stage: label,
      reason: `${sanitizeReasonText({ rawReason, fallback: "Unknown error." })}${saveProblem}`,
      fix: buildStepFix({
        record: context.getBuild().record,
        evidence: run.evidence,
      }),
      failingIds: (run.evidence?.rows ?? []).flatMap((row) => {
        return row.exitCode === 0 ? [] : [row.id];
      }),
    },
    guardRunId: _getGuardRunId(run),
    cause,
  });
}

/**
 * Runs one step in an open build child and saves what it proved.
 *
 * Only the ledger, the parent's own scans, and Git decide the outcome. A step
 * that did not pass is returned with its real outcome, for example `failed` or
 * `stopped`. If the child is lost or its records do not add up, the step is
 * saved as `stopped` and a `BuildStopError` is thrown.
 */
export async function runStep(
  options: Readonly<RunStepOptions>,
): Promise<StepResult> {
  const run = await _startStep(options);
  const status = await (async () => {
    try {
      const settledStatus = await _executeStep(run);
      const problem = await _findStepProblem({ run, status: settledStatus });
      if (problem !== undefined) {
        throw new Error(problem);
      }
      return settledStatus;
    } catch (error: unknown) {
      throw await _createStop({ run, cause: error });
    }
  })();
  const { evidence } = run;
  if (status.outcome === "stopped") {
    _keepFilesOfMeasurement(run);
  }
  const result: StepResult = {
    step: _createStepRecord({ run, outcome: status.outcome }),
    evidence,
    reason: _createReason({ status, evidence }),
    guardStop: status.guardStop,
  };
  await _saveStep({ run, step: result.step, result });
  return result;
}
