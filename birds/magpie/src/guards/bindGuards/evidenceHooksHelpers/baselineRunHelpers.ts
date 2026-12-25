import type {
  EvidenceRun,
  Ledger,
} from "../../evidence/ledger/ledgerHelpers.ts";
import type { Pass } from "../../evidence/runChecks/runChecks.ts";
import type { Workspace } from "../../safety/safety.types.ts";
import type { LoadedChecksBinding, Run } from "../bindGuards.types.ts";
import {
  didTimeoutChangeFiles,
  findNotReproducedReason,
} from "../buildHooksHelpers.ts";
import { abortContextSafely } from "../createRun/runTimerHelpers.ts";
import {
  ALIEN_CWD_REASON,
  checkLiveRunGate,
  isRunLiveForEvidence,
  isRunOwnedActive,
} from "../evidenceEligibilityHelpers.ts";
import {
  isSessionActiveAndUnblocked,
  type GuardController,
} from "../guardContextHelpers.ts";
import {
  abortRunForBaselineFailure,
  abortRunForStartupFailure,
  ensureChecksLoaded,
  makePassOptionsFromContext,
  type DeclaredSelection,
} from "./checksLoadingHelpers.ts";

type BaselineGateOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  expectedWorkspaceCwd?: string;
};

type DeclaredBaselineStepOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  selection: DeclaredSelection;
};

type OpenLedgerBaselineOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  evidenceRun: EvidenceRun;
};

type CaptureBaselineCheckpointOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  workspace: Workspace;
};

type ApplyBaselinePassResultOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  evidenceRun: EvidenceRun;
  pass: Pass;
};

/** Rechecks ownership, liveness, budget, and live canonical `ctx.cwd`. */
async function _recheckBaselineGate(
  options: Readonly<BaselineGateOptions>,
): Promise<boolean> {
  const { controller, run, binding, expectedWorkspaceCwd } = options;
  const gate = await checkLiveRunGate({
    controller,
    run,
    binding,
    expectedWorkspaceCwd,
    stopOnWallExpiry: true,
  });
  if (gate.ok) {
    return true;
  }
  if (gate.kind === "cwd-drift") {
    run.evidence.cwdDriftFailure = gate.reason;
    abortRunForStartupFailure({
      controller,
      run,
      reason: gate.reason,
      isInvalidDeclaration: false,
    });
  }
  return false;
}

/** Verifies the run workspace against canonical `launchCwd`. */
async function _ensureBaselineWorkspace(
  options: Readonly<BaselineGateOptions>,
): Promise<Workspace | undefined> {
  const { controller, run, binding } = options;
  const packageDir = controller.toolContext.packageDir;
  if (packageDir === undefined || packageDir === "") {
    abortRunForBaselineFailure({
      controller,
      run,
      reason: "Magpie isolated launch layout is unavailable for checks.",
      results: [],
    });
    return undefined;
  }
  const workspaceResult = await run.ensureWorkspace({
    packageDir,
    createWorkspaceFn: controller.toolContext.createWorkspaceFn,
  });
  if (!isRunLiveForEvidence({ controller, run, stopOnWallExpiry: true })) {
    return undefined;
  }
  if (!workspaceResult.ok) {
    abortRunForBaselineFailure({
      controller,
      run,
      reason: workspaceResult.reason,
      results: [],
    });
    return undefined;
  }
  if (workspaceResult.workspace.cwd !== binding.canonicalLaunchCwd) {
    run.evidence.cwdDriftFailure = ALIEN_CWD_REASON;
    abortRunForStartupFailure({
      controller,
      run,
      reason: ALIEN_CWD_REASON,
      isInvalidDeclaration: false,
    });
    return undefined;
  }
  return workspaceResult.workspace;
}

/** Captures the baseline checkpoint and verifies live cwd around it. */
async function _captureBaselineCheckpoint(
  options: Readonly<CaptureBaselineCheckpointOptions>,
): Promise<EvidenceRun["checkpoint"] | undefined> {
  const { controller, run, binding, workspace } = options;
  const checkpointResult = await run.ensureCheckpoint({
    workspace,
    captureFn: controller.toolContext.captureFn,
  });
  if (!isRunLiveForEvidence({ controller, run, stopOnWallExpiry: true })) {
    return undefined;
  }
  if (!checkpointResult.ok) {
    abortRunForBaselineFailure({
      controller,
      run,
      reason: checkpointResult.reason,
      results: [],
    });
    return undefined;
  }
  const gateOk = await _recheckBaselineGate({
    controller,
    run,
    binding,
    expectedWorkspaceCwd: workspace.cwd,
  });
  return gateOk ? checkpointResult.checkpoint : undefined;
}

/** Captures the shared baseline checkpoint and builds `EvidenceRun`. */
async function _prepareBaselineEvidenceRun(
  options: Readonly<DeclaredBaselineStepOptions>,
): Promise<EvidenceRun | undefined> {
  const { controller, run, binding, selection } = options;
  const workspace = await _ensureBaselineWorkspace({
    controller,
    run,
    binding,
  });
  if (
    workspace === undefined ||
    !(await _recheckBaselineGate({
      controller,
      run,
      binding,
      expectedWorkspaceCwd: workspace.cwd,
    }))
  ) {
    return undefined;
  }
  const checkpoint = await _captureBaselineCheckpoint({
    controller,
    run,
    binding,
    workspace,
  });
  return checkpoint === undefined
    ? undefined
    : {
        selection,
        workspace,
        checkpoint,
        startedAt: run.getStartedAt(),
      };
}

/** Opens the private run ledger and closes it immediately if run died. */
async function _openRunLedger(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    evidenceRun: EvidenceRun;
  }>,
): Promise<Ledger | undefined> {
  const { controller, run, evidenceRun } = options;
  const openedLedger = await (async () => {
    try {
      return await controller.openLedgerFn(evidenceRun);
    } catch {
      abortRunForBaselineFailure({
        controller,
        run,
        reason:
          "Failed to open private evidence ledger before baseline checks.",
        results: [],
      });
      return undefined;
    }
  })();
  if (openedLedger === undefined) {
    return undefined;
  }
  run.evidence.ledger = openedLedger;
  if (
    !isRunOwnedActive({ controller, run }) ||
    !isSessionActiveAndUnblocked(controller)
  ) {
    await run.closeLedgerOnce();
    return undefined;
  }
  run.evidence.evidenceRun = evidenceRun;
  return isRunLiveForEvidence({ controller, run, stopOnWallExpiry: true })
    ? openedLedger
    : undefined;
}

/**
 * Accepts a complete baseline, or records why the model must not start: the
 * pass is incomplete, or a fix has nothing to reproduce.
 */
function _recordBaselinePass(
  options: Readonly<
    ApplyBaselinePassResultOptions & { didFilesChange: boolean }
  >,
): void {
  const { controller, run, pass, didFilesChange } = options;
  const { build } = controller.toolContext;
  const notReproducedReason =
    build === undefined
      ? undefined
      : findNotReproducedReason({ build, run, pass, didFilesChange });
  if (notReproducedReason !== undefined) {
    build?.markNotReproduced(run);
  }
  const reason =
    notReproducedReason ?? (pass.complete ? undefined : pass.reason);
  if (reason === undefined) {
    run.evidence.completion.baselineComplete = true;
    return;
  }
  abortRunForBaselineFailure({
    controller,
    run,
    reason,
    results: pass.results,
  });
}

/** Validates live gate before accepting baseline or recording its failure. */
async function _applyBaselinePassResult(
  options: Readonly<ApplyBaselinePassResultOptions>,
): Promise<void> {
  const { controller, run, binding, evidenceRun, pass } = options;
  if (!isRunOwnedActive({ controller, run })) {
    return;
  }
  if (pass.complete) {
    const gatePassed = await _recheckBaselineGate({
      controller,
      run,
      binding,
      expectedWorkspaceCwd: evidenceRun.workspace.cwd,
    });
    if (!gatePassed) {
      return;
    }
    _recordBaselinePass({ ...options, didFilesChange: false });
    return;
  }
  const { build } = controller.toolContext;
  const didFilesChange =
    build !== undefined &&
    (await didTimeoutChangeFiles({ build, run, pass, evidenceRun }));
  _recordBaselinePass({ ...options, didFilesChange });
}

/** Runs baseline attempt 0 on an opened ledger and updates run state. */
async function _openLedgerAndRunBaseline(
  options: Readonly<OpenLedgerBaselineOptions>,
): Promise<void> {
  const { controller, run, binding, evidenceRun } = options;
  const ledger = await _openRunLedger({ controller, run, evidenceRun });
  if (ledger === undefined) {
    return;
  }
  const gateOk = await _recheckBaselineGate({
    controller,
    run,
    binding,
    expectedWorkspaceCwd: evidenceRun.workspace.cwd,
  });
  if (!gateOk) {
    return;
  }
  const ctx = run.getContext();
  if (ctx === undefined) {
    abortRunForBaselineFailure({
      controller,
      run,
      reason: "Execution context became unavailable before baseline checks.",
      results: [],
    });
    return;
  }
  const pass = await controller.runChecksFn(
    makePassOptionsFromContext({
      ...options,
      ledger,
      phase: "baseline",
      attempt: 0,
      ctx,
    }),
  );
  await _applyBaselinePassResult({ ...options, pass });
}

/**
 * Runs the one-time startup validation and baseline pass for `run`.
 *
 * Called once per run by `startChecks` before the first model request.
 */
export async function runStartupBaseline(
  options: Readonly<{ controller: GuardController; run: Run }>,
): Promise<void> {
  const { controller, run } = options;
  const binding = await ensureChecksLoaded(controller);
  if (
    !isRunOwnedActive({ controller, run }) ||
    !isSessionActiveAndUnblocked(controller)
  ) {
    return;
  }
  run.evidence.selection = binding.selection;
  run.evidence.launchCwd = binding.canonicalLaunchCwd ?? binding.launchCwd;
  if (binding.selection.kind === "omitted") {
    return;
  }
  if (binding.selection.kind === "invalid") {
    abortRunForStartupFailure({
      controller,
      run,
      reason: binding.selection.reason,
      fix: binding.selection.fix,
      isInvalidDeclaration: controller.toolContext.build === undefined,
    });
    return;
  }
  if (!(await _recheckBaselineGate({ controller, run, binding }))) {
    return;
  }
  const evidenceRun = await _prepareBaselineEvidenceRun({
    controller,
    run,
    binding,
    selection: binding.selection,
  });
  if (evidenceRun !== undefined) {
    await _openLedgerAndRunBaseline({ controller, run, binding, evidenceRun });
  }
}

/** Rechecks prior failures and live cwd before handing control back to pi. */
export async function recheckStartAfterBaseline(
  options: Readonly<{
    controller: GuardController;
    run: Run;
    isInitialStart: boolean;
  }>,
): Promise<void> {
  const { controller, run, isInitialStart } = options;
  if (
    !isRunOwnedActive({ controller, run }) ||
    !isSessionActiveAndUnblocked(controller)
  ) {
    return;
  }
  if (
    run.evidence.startupFailure !== undefined ||
    run.evidence.baselineFailure !== undefined ||
    run.evidence.cwdDriftFailure !== undefined
  ) {
    if (!isInitialStart) {
      abortContextSafely(run.getContext());
    }
    return;
  }
  const binding = controller.checksBinding;
  if (binding === undefined || binding.selection.kind !== "declared") {
    return;
  }
  const gate = await checkLiveRunGate({
    controller,
    run,
    binding,
    expectedWorkspaceCwd: run.evidence.evidenceRun?.workspace.cwd,
    stopOnWallExpiry: true,
  });
  if (gate.ok || gate.kind !== "cwd-drift") {
    return;
  }
  run.evidence.cwdDriftFailure = gate.reason;
  run.evidence.completion.baselineComplete = false;
  run.evidence.completion.candidate = undefined;
  abortContextSafely(run.getContext());
}
