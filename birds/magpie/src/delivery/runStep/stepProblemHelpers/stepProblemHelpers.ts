import { isDeepStrictEqual } from "node:util";
import { isReproducingExitCode } from "../../../guards/bindGuards/buildHooksHelpers.ts";
import type { EvidenceVerdict } from "../../../guards/evidence/recordsHelpers/recordsHelpers.ts";
import type { SettledBuildStatus } from "../../conversation/buildConversation.types.ts";
import type { StepEvidence } from "../../evidence/readStepEvidence.ts";
import type {
  StepOutcome,
  TreeChange,
  TreeFile,
  TreeState,
} from "../../records/delivery.types.ts";
import {
  createFilesByPath,
  listPaths,
} from "../../treeState/treeStateHelpers.ts";
import type { RunStepOptions } from "../runStep.types.ts";

type StepRequest = Pick<
  RunStepOptions,
  "label" | "kind" | "checks" | "requiresFailing"
>;

/** What the ledger's End must say for each outcome of a step with checks. */
const _EXPECTED_VERDICTS: Readonly<
  Partial<Record<StepOutcome, EvidenceVerdict>>
> = {
  verified: "verified",
  failed: "failed",
  unverified: "unverified",
  measured: "unverified",
  "not-reproduced": "unverified",
};

/** Joins changed paths to the end of a sentence. */
export function formatChanges(changes: readonly TreeChange[]): string {
  const paths = listPaths(changes);
  return paths.length === 0 ? "." : `: ${paths.join(", ")}.`;
}

/** Names the check of the last pass that has no exit code, if there is one. */
export function describeUnfinishedCheck(
  evidence: Readonly<StepEvidence>,
): string | undefined {
  const row = evidence.rows.find((candidate) => {
    return candidate.failureKind !== undefined;
  });
  return row === undefined
    ? undefined
    : `Check ${row.id} did not finish (${row.failureKind}).`;
}

/**
 * Finds a claim that does not fit the step the parent wrote.
 *
 * Only a step without checks can be `omitted`. A stopped step claims nothing.
 */
export function findStatusProblem(
  options: Readonly<{ request: StepRequest; status: SettledBuildStatus }>,
): string | undefined {
  const { request, status } = options;
  const { label, kind, checks, requiresFailing } = request;
  const { outcome, guardRunId, ledgerSha256 } = status;
  if (outcome === "stopped") {
    return undefined;
  }
  const hasChecks = checks.length > 0;
  const doesOutcomeFit =
    kind === "measurement"
      ? outcome === "measured"
      : outcome !== "measured" &&
        (outcome === "omitted") !== hasChecks &&
        (outcome !== "not-reproduced" || requiresFailing !== undefined);
  if (!doesOutcomeFit) {
    return `The build child said that ${label} ended as ${outcome}, which does not fit the step.`;
  }
  return hasChecks && (guardRunId === undefined || ledgerSha256 === undefined)
    ? `The build child named no ledger for the checks of ${label}.`
    : undefined;
}

/** Finds a fix that started, or did not, against what its check showed. */
function _findReproductionProblem(
  options: Readonly<{
    request: StepRequest;
    outcome: StepOutcome;
    evidence: StepEvidence;
    hasCompletionPass: boolean;
  }>,
): string | undefined {
  const { request, outcome, evidence, hasCompletionPass } = options;
  const { requiresFailing } = request;
  if (requiresFailing === undefined) {
    return undefined;
  }
  const exitCode = evidence.startRows.find((row) => {
    return row.id === requiresFailing;
  })?.exitCode;
  // Higher exit codes mean that the command could not run or was ended.
  const didFail = isReproducingExitCode(exitCode);
  if (hasCompletionPass && !didFail) {
    return `Check ${requiresFailing} did not fail before the fix, but the model worked on it.`;
  }
  return outcome === "not-reproduced" && (didFail || hasCompletionPass)
    ? `Check ${requiresFailing} failed before the fix, but the build child said that it did not.`
    : undefined;
}

/** Finds files that changed while the last checks ran, or after them. */
function _findFileProblem(
  options: Readonly<{
    request: StepRequest;
    evidence: StepEvidence;
    changes: readonly TreeChange[];
  }>,
): string | undefined {
  const { request, evidence, changes } = options;
  const { label, kind } = request;
  const { isTreeStable, isCurrent } = evidence;
  if (isTreeStable && isCurrent !== false) {
    return undefined;
  }
  // Only a step without a model shows which files its checks changed.
  const paths = kind === "measurement" ? formatChanges(changes) : ".";
  const problem = isTreeStable
    ? `Files changed after the last check scan of ${label}${paths}`
    : `Files changed while the checks of ${label} ran${paths}`;
  const unfinishedCheck = describeUnfinishedCheck(evidence);
  return unfinishedCheck === undefined
    ? problem
    : `${unfinishedCheck} ${problem}`;
}

/**
 * Finds where the ledger or the files contradict what the child said.
 *
 * A model step can end before its checks run again, after the first pass or
 * after a repair. It is then only `unverified`, and its files may differ from
 * the last scan. The files of a fix that did not pass may change at any time,
 * because all of them are put back anyway.
 */
export function findEvidenceProblem(
  options: Readonly<{
    request: StepRequest;
    outcome: StepOutcome;
    evidence: StepEvidence;
    changes: readonly TreeChange[];
  }>,
): string | undefined {
  const { request, outcome, evidence } = options;
  const { label, kind } = request;
  if (evidence.verdict !== _EXPECTED_VERDICTS[outcome]) {
    return `The ledger of ${label} says ${evidence.verdict}, but the build child said ${outcome}.`;
  }
  const hasCompletionPass = evidence.results.some((result) => {
    return result.phase === "completion";
  });
  const reproductionProblem = _findReproductionProblem({
    ...options,
    hasCompletionPass,
  });
  if (reproductionProblem !== undefined) {
    return reproductionProblem;
  }
  const isConclusive = outcome === "verified" || outcome === "failed";
  if (kind === "model" && !hasCompletionPass && outcome !== "not-reproduced") {
    return isConclusive
      ? `The ledger of ${label} has no checks after the model's work.`
      : undefined;
  }
  const isUnverified = outcome === "unverified";
  const isRejectedFix =
    request.requiresFailing !== undefined &&
    (isUnverified || (outcome === "failed" && evidence.isComplete));
  const lastAttempt = evidence.results.at(-1)?.attempt;
  if (isRejectedFix || (isUnverified && lastAttempt === evidence.repairs)) {
    return undefined;
  }
  const fileProblem = _findFileProblem(options);
  if (fileProblem !== undefined) {
    return fileProblem;
  }
  return isConclusive && !(evidence.isComplete && evidence.isCurrent === true)
    ? `The checks of ${label} are not complete, but the build child said ${outcome}.`
    : undefined;
}

/**
 * Checks a step without checks against the parent's own scans.
 *
 * Its child must have started from the files that the parent saw. Without a
 * snapshot nothing may have changed, and a measurement may never change files.
 */
export function findSnapshotProblem(
  options: Readonly<{
    request: StepRequest;
    before: TreeState;
    changes: readonly TreeChange[];
    snapshotFiles: readonly TreeFile[] | undefined;
  }>,
): string | undefined {
  const { request, before, changes, snapshotFiles } = options;
  const { label, kind } = request;
  if (
    changes.length > 0 &&
    (kind === "measurement" || snapshotFiles === undefined)
  ) {
    return `Files changed during ${label} without a record${formatChanges(changes)}`;
  }
  if (snapshotFiles === undefined) {
    return kind === "measurement"
      ? `The build child took no snapshot for ${label}.`
      : undefined;
  }
  const beforeByPath = createFilesByPath(before.files);
  return snapshotFiles.every((file) => {
    return isDeepStrictEqual(file, beforeByPath.get(file.path));
  })
    ? undefined
    : `The build child started ${label} from other files than Magpie saw.`;
}
