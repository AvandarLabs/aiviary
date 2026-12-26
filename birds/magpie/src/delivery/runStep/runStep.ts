import { makeDeclarationDigestFromChecks } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import { writeStepFile } from "../buildChild/stepFileHelpers/stepFileHelpers.ts";
import type { SettledBuildStatus } from "../conversation/buildConversation.types.ts";
import type { StepEvidence } from "../evidence/readStepEvidence.ts";
import type {
  BuildRecord,
  StepOutcome,
  StepRecord,
  TreeState,
} from "../records/delivery.types.ts";
import {
  closeConversation,
  errorToReason,
} from "../runDelivery/buildStopHelpers.ts";
import {
  captureTreeState,
  diffTreeStates,
} from "../treeState/treeStateHelpers.ts";
import { buildStepFix } from "./buildStepFix/buildStepFix.ts";
import { BuildStopError } from "./buildStopError.ts";
import { findStepProblem } from "./findStepProblem.ts";
import type { RunStepOptions, StepResult } from "./runStep.types.ts";
import {
  describeUnfinishedCheck,
  formatChanges,
} from "./stepProblemHelpers/stepProblemHelpers.ts";
import {
  type StepRun,
  UNKNOWN_WRITER,
  getStepChanges,
} from "./stepRunHelpers.ts";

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
      `Files changed before ${label} started${formatChanges(edits)} ${UNKNOWN_WRITER}`,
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
    await closeConversation(conversation);
  }
  run.after = await captureTreeState({ scope, retained: before });
  return status;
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
    changes: getStepChanges(run),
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
  if (run.request.kind === "measurement" && getStepChanges(run).length > 0) {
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
  const { context, conversation, label } = run.request;
  await closeConversation(conversation);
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
  return new BuildStopError({
    stop: {
      stage: label,
      reason: `${errorToReason(cause)}${saveProblem}`,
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
      const problem = await findStepProblem({ run, status: settledStatus });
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
