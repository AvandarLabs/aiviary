import type { SettledBuildStatus } from "../conversation/buildConversation.types.ts";
import {
  type StepEvidence,
  readStepEvidence,
} from "../evidence/readStepEvidence.ts";
import { readStepSnapshotFiles } from "../evidence/readStepSnapshotFiles.ts";
import {
  readGitPins,
  findGitDrift,
} from "../gitState/gitStateHelpers/gitStateHelpers.ts";
import {
  findSnapshotProblem,
  formatChanges,
  findStatusProblem,
  findEvidenceProblem,
} from "./stepProblemHelpers/stepProblemHelpers.ts";
import {
  type StepRun,
  getStepChanges,
  UNKNOWN_WRITER,
} from "./stepRunHelpers.ts";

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
    changes: getStepChanges(run),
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
  const changes = getStepChanges(run);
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
  return `${problem} ${UNKNOWN_WRITER}`;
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
export async function findStepProblem(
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
          changes: getStepChanges(run),
        });
  return (
    _findLateEditProblem({ run, recordProblem }) ?? (await _findGitProblem(run))
  );
}
