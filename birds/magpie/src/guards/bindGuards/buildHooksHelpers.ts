import type {
  AgentSettledEvent,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { BuildGuardRuntime } from "../../delivery/buildChild/buildChild.types.ts";
import {
  MAGPIE_BUILD_STATUS_KEY,
  formatBuildStatusText,
} from "../../delivery/buildChild/buildStatusHelpers/buildStatusHelpers.ts";
import { saveSeenPaths } from "../../delivery/evidence/seenPathsHelpers.ts";
import type { StepOutcome } from "../../delivery/records/delivery.types.ts";
import { sanitizeReasonText } from "../evidence/completion/completionHelpers.ts";
import type { EvidenceRun } from "../evidence/ledger/ledgerHelpers.ts";
import { getFinishedLedgerSha256 } from "../evidence/ledger/ledgerReadHelpers.ts";
import type { CheckResult } from "../evidence/recordsHelpers/recordsHelpers.ts";
import type { Pass } from "../evidence/runChecks/runChecks.ts";
import type {
  Run,
  RunSnapshot,
  StopReason,
  Verdict,
} from "./bindGuards.types.ts";
import { isRunAborted, isRunReportable } from "./evidenceEligibilityHelpers.ts";
import { isRunAbortedAtSettle } from "./evidenceSettleHelpers/evidenceSettleHelpers.ts";
import type { GuardController } from "./guardContextHelpers.ts";
import { formatStopReason } from "./makeHandBackFromRun.ts";
import type { PinnedMode } from "./pinnedMode/pinnedMode.types.ts";

/** How a build step ended, before it is sent to the parent. */
export type BuildStepResult = {
  outcome: StepOutcome;
  reason?: string;
  /** The guard that ended a `stopped` step, if one did. */
  guardStop?: StopReason;
};

type SettledStepOptions = {
  controller: GuardController;
  run: Run;
  event: AgentSettledEvent;
  verdict: Verdict;
  snapshot: RunSnapshot;
};

/** The first pass of a step, which may have to show a finding. */
type FindingPassOptions = {
  build: BuildGuardRuntime;
  run: Run;
  pass: Readonly<Pass>;
};

const _LOST_RUN_RESULT: BuildStepResult = {
  outcome: "stopped",
  reason: "Magpie lost the run before it could check the step.",
};

/** Builds the advice shown when a build stops. */
export function buildResumeFix(
  build: Readonly<Pick<BuildGuardRuntime, "buildId">>,
): string {
  return `Resume the build with \`magpie --magpie-build --resume ${build.buildId}\`.`;
}

/** Describes build mode to the hooks that guarded children share. */
export function createBuildPinnedMode(build: BuildGuardRuntime): PinnedMode {
  const { buildId, nonce } = build;
  return {
    label: "build",
    fix: buildResumeFix(build),
    launchCwd: build.launchCwd,
    verifyLaunchFlags: build.verifyLaunchFlags,
    readiness: build,
    emitReady: ({ ctx, workspace }) => {
      ctx.ui.setStatus(
        MAGPIE_BUILD_STATUS_KEY,
        formatBuildStatusText({
          phase: "ready",
          buildId,
          nonce,
          cwd: workspace.cwd,
        }),
      );
    },
  };
}

/** Finds the result of the check that must fail before a fix. */
function _findRequiredRow(
  options: Readonly<FindingPassOptions>,
): CheckResult | undefined {
  const { build, run, pass } = options;
  const requiredId = build.getStep(run)?.requiresFailing;
  return pass.results.find((row) => {
    return row.id === requiredId;
  });
}

/**
 * Checks whether files changed while the finding's check ran into its timeout.
 *
 * The evidence gate does not scan again after a timeout, so this does. Files
 * that cannot be scanned count as changed.
 */
export async function didTimeoutChangeFiles(
  options: Readonly<FindingPassOptions & { evidenceRun: EvidenceRun }>,
): Promise<boolean> {
  const { pass, evidenceRun } = options;
  const requiredRow = _findRequiredRow(options);
  if (pass.complete || requiredRow?.failureKind !== "timeout") {
    return false;
  }
  try {
    const { checkpoint, selection } = evidenceRun;
    const digest = await checkpoint.tree.scan(selection.declarationDigest);
    return digest !== requiredRow.beforeDigest;
  } catch {
    return true;
  }
}

/**
 * Checks for an ordinary failure, not a signal or a command that cannot run.
 */
export function isReproducingExitCode(exitCode: number | undefined): boolean {
  return exitCode !== undefined && exitCode >= 1 && exitCode <= 125;
}

/**
 * Finds why a fix must not start: the check that shows the finding did not
 * fail.
 *
 * Exit codes above 125 mean that the shell could not run the command or that
 * a signal ended it, so they do not show the finding either. The same goes for
 * a check that was refused or timed out. Any other incomplete pass says nothing
 * about the finding: an abort, an earlier check that ended the pass, a moved
 * working directory, a failed scan, or files that changed.
 */
export function findNotReproducedReason(
  options: Readonly<FindingPassOptions & { didFilesChange: boolean }>,
): string | undefined {
  const { build, run, pass, didFilesChange } = options;
  const requiredId = build.getStep(run)?.requiresFailing;
  if (requiredId === undefined) {
    return undefined;
  }
  const { exitCode, failureKind } = _findRequiredRow(options) ?? {};
  if (!pass.complete) {
    const wasRefusedOrTimedOut =
      failureKind === "denied" || failureKind === "timeout";
    return !wasRefusedOrTimedOut ||
      didFilesChange ||
      run.evidence.cwdDriftFailure !== undefined ||
      isRunAborted(run)
      ? undefined
      : `Check ${requiredId} did not finish before the fix, so the finding was not reproduced. ${pass.reason}`;
  }
  return isReproducingExitCode(exitCode)
    ? undefined
    : `Check ${requiredId} did not fail before the fix (exit ${exitCode ?? "unknown"}), so the finding was not reproduced.`;
}

/** Returns true when something outside the evidence gate aborted the run. */
function _wasAbortedFromOutside(
  options: Readonly<{ run: Run; event: AgentSettledEvent }>,
): boolean {
  const { startupFailure, baselineFailure, cwdDriftFailure } =
    options.run.evidence;
  const didGateAbort =
    startupFailure !== undefined ||
    baselineFailure?.wasAlreadyAborted === false ||
    cwdDriftFailure !== undefined;
  return !didGateAbort && isRunAbortedAtSettle(options);
}

/**
 * Decides how a measurement ended.
 *
 * It is `measured` once the parent can read its result: a ledger with an End,
 * or a snapshot when the step has no checks. The reason then says why a pass
 * is incomplete.
 */
function _createMeasurementResult(
  options: Readonly<{ run: Run; verdict: Verdict }>,
): BuildStepResult {
  const { run, verdict } = options;
  const { baselineFailure, startupFailure, cwdDriftFailure } = run.evidence;
  const reason =
    cwdDriftFailure ?? baselineFailure?.reason ?? startupFailure?.reason;
  const isReadable =
    cwdDriftFailure === undefined &&
    (verdict.kind === "omitted"
      ? run.getCheckpoint() !== undefined
      : run.evidence.persistedEndVerdict === "unverified");
  return isReadable
    ? { outcome: "measured", reason }
    : {
        outcome: "stopped",
        reason: reason ?? "The measurement could not be recorded.",
      };
}

/** Maps a verdict without a guard stop to a step outcome. */
function _createResultFromVerdict(
  options: Readonly<SettledStepOptions & { build: BuildGuardRuntime }>,
): BuildStepResult {
  const { build, run, event, verdict } = options;
  if (verdict.kind === "verified") {
    return { outcome: "verified" };
  }
  if (verdict.kind === "failed") {
    return { outcome: "failed", reason: verdict.reason };
  }
  if (_wasAbortedFromOutside({ run, event })) {
    return { outcome: "stopped", reason: "The run was aborted." };
  }
  if (verdict.kind === "suppressed") {
    return _LOST_RUN_RESULT;
  }
  if (build.isMeasurement(run)) {
    return _createMeasurementResult({ run, verdict });
  }
  if (verdict.kind === "omitted") {
    const { lastAssistantStopReason } = run.evidence.completion;
    return lastAssistantStopReason === "stop"
      ? { outcome: "omitted" }
      : {
          outcome: "stopped",
          reason: `The model's answer ended early (${lastAssistantStopReason ?? "no answer"}).`,
        };
  }
  if (run.evidence.persistedEndVerdict !== "unverified") {
    return { outcome: "stopped", reason: verdict.reason };
  }
  return {
    outcome: build.isNotReproduced(run) ? "not-reproduced" : "unverified",
    reason: verdict.reason,
  };
}

/**
 * Decides how a build step ended.
 *
 * Must run while the controller still owns the run. A guard stop, an abort, or
 * a ledger without a matching End is always `stopped`.
 */
export function createBuildStepResult(
  options: Readonly<SettledStepOptions>,
): BuildStepResult | undefined {
  const { controller, run, snapshot } = options;
  const { build } = controller.toolContext;
  if (build === undefined) {
    return undefined;
  }
  if (snapshot.stopReason !== undefined) {
    return {
      outcome: "stopped",
      reason: formatStopReason(snapshot),
      guardStop: snapshot.stopReason,
    };
  }
  return isRunReportable({ controller, run })
    ? _createResultFromVerdict({ ...options, build })
    : _LOST_RUN_RESULT;
}

/**
 * Saves the paths that a build step's scans saw, for the parent's own scan.
 *
 * Without the list the parent can only refuse more, so a failure is ignored.
 */
export async function saveBuildSeenPaths(
  options: Readonly<{ controller: GuardController; run: Run }>,
): Promise<void> {
  const { controller, run } = options;
  const checkpoint = run.getCheckpoint();
  if (
    controller.toolContext.build === undefined ||
    checkpoint === undefined ||
    run.evidence.ledger === undefined
  ) {
    return;
  }
  await saveSeenPaths(checkpoint).catch(() => {
    return undefined;
  });
}

/** Names the snapshot of a running step to the parent. */
function _emitStepSnapshot(
  options: Readonly<{ build: BuildGuardRuntime; run: Run; guardRunId: string }>,
): void {
  const { build, run, guardRunId } = options;
  const step = build.getStep(run);
  const cwd = run.getWorkspace()?.cwd;
  if (step === undefined || cwd === undefined || run.isSettling()) {
    return;
  }
  try {
    run.getContext()?.ui.setStatus(
      MAGPIE_BUILD_STATUS_KEY,
      formatBuildStatusText({
        phase: "snapshot",
        buildId: build.buildId,
        nonce: build.nonce,
        cwd,
        stepNumber: step.stepNumber,
        guardRunId,
      }),
    );
  } catch {
    // The settled status names the same run, if there still is one.
  }
}

/**
 * Wraps the function that takes a run's snapshot, so that a build child names
 * the snapshot as soon as it exists.
 *
 * The parent can then point to it even if the child is lost during the step.
 */
export function createBuildCapture(
  options: Readonly<{
    captureFn: GuardController["toolContext"]["captureFn"];
    getController: () => GuardController;
  }>,
): GuardController["toolContext"]["captureFn"] {
  return async (workspace) => {
    const run = options.getController().activeRun;
    const checkpoint = await options.captureFn(workspace);
    const { activeRun, isDisposed, toolContext } = options.getController();
    const { build } = toolContext;
    if (
      build !== undefined &&
      run !== undefined &&
      run === activeRun &&
      !isDisposed
    ) {
      _emitStepSnapshot({ build, run, guardRunId: checkpoint.tree.runId });
    }
    return checkpoint;
  };
}

/**
 * Sends the single `settled` status of a step that began.
 *
 * Called after the ledger is closed, so the parent can read it at once. A
 * refused step and a runtime failure send nothing, and the parent treats a
 * missing status as a failure.
 */
export function emitBuildStepSettled(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    ctx: ExtensionContext;
    result: BuildStepResult | undefined;
  }>,
): void {
  const { controller, run, ctx, result = _LOST_RUN_RESULT } = options;
  const { build } = controller.toolContext;
  const begunStep = build?.claimSettlement(run);
  if (
    build === undefined ||
    begunStep === undefined ||
    controller.isDisposed ||
    !controller.options.session.isCurrent()
  ) {
    return;
  }
  const tree = run.getCheckpoint()?.tree;
  try {
    const statusText = formatBuildStatusText({
      phase: "settled",
      buildId: build.buildId,
      nonce: build.nonce,
      cwd: begunStep.cwd,
      stepNumber: begunStep.step.stepNumber,
      outcome: result.outcome,
      guardStop: result.guardStop,
      guardRunId: tree?.runId,
      ledgerSha256: tree && getFinishedLedgerSha256(tree),
      reason:
        result.reason === undefined
          ? undefined
          : sanitizeReasonText({
              rawReason: result.reason,
              fallback: "Unknown reason.",
            }),
    });
    ctx.ui.setStatus(MAGPIE_BUILD_STATUS_KEY, statusText);
  } catch {
    // Ignore status errors on invalidated RPC contexts during teardown.
  }
}
