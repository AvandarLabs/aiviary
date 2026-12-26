import type {
  EvidenceRun,
  Ledger,
} from "../../evidence/ledger/ledger.types.ts";
import type { Workspace } from "../../safety/safety.types.ts";
import type { Run, LoadedChecksBinding } from "../bindGuards.types.ts";
import {
  checkLiveRunGate,
  isRunLiveForEvidence,
  ALIEN_CWD_REASON,
  isRunOwnedActive,
} from "../evidenceEligibilityHelpers.ts";
import {
  type GuardController,
  isSessionActiveAndUnblocked,
} from "../guardContextHelpers.ts";
import {
  abortRunForStartupFailure,
  abortRunForBaselineFailure,
} from "./baselineAbortHelpers.ts";
import type { DeclaredSelection } from "./checksLoadingHelpers.ts";

type BaselineGateOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  expectedWorkspaceCwd?: string;
};

/** Options for a baseline step that needs the declared checks. */
export type DeclaredBaselineStepOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  selection: DeclaredSelection;
};

/** Options for a baseline step that already has its evidence run. */
export type OpenLedgerBaselineOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  evidenceRun: EvidenceRun;
};

/** Rechecks ownership, liveness, budget, and live canonical `ctx.cwd`. */
export async function recheckBaselineGate(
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
  options: Readonly<{
    controller: GuardController;
    run: Run;
    binding: LoadedChecksBinding;
    workspace: Workspace;
  }>,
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
  const gateOk = await recheckBaselineGate({
    controller,
    run,
    binding,
    expectedWorkspaceCwd: workspace.cwd,
  });
  return gateOk ? checkpointResult.checkpoint : undefined;
}

/** Captures the shared baseline checkpoint and builds `EvidenceRun`. */
export async function prepareBaselineEvidenceRun(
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
    !(await recheckBaselineGate({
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
export async function openRunLedger(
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
