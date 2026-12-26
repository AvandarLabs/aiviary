import type { EvidenceRun } from "../../evidence/ledger/ledgerHelpers.ts";
import type { Pass } from "../../evidence/runChecks/runChecks.ts";
import type { LoadedChecksBinding, Run } from "../bindGuards.types.ts";
import {
  didTimeoutChangeFiles,
  findNotReproducedReason,
} from "../buildHooksHelpers.ts";
import { abortContextSafely } from "../createRun/runTimerHelpers.ts";
import {
  checkLiveRunGate,
  isRunOwnedActive,
} from "../evidenceEligibilityHelpers.ts";
import {
  isSessionActiveAndUnblocked,
  type GuardController,
} from "../guardContextHelpers.ts";
import {
  recheckBaselineGate,
  type OpenLedgerBaselineOptions,
  openRunLedger,
  prepareBaselineEvidenceRun,
} from "./baselineLedgerHelpers.ts";
import {
  ensureChecksLoaded,
  makePassOptionsFromContext,
} from "./checksLoadingHelpers.ts";
import {
  abortRunForBaselineFailure,
  abortRunForStartupFailure,
} from "./baselineAbortHelpers.ts";

type ApplyBaselinePassResultOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  evidenceRun: EvidenceRun;
  pass: Pass;
};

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
    const gatePassed = await recheckBaselineGate({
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
  const ledger = await openRunLedger({ controller, run, evidenceRun });
  if (ledger === undefined) {
    return;
  }
  const gateOk = await recheckBaselineGate({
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
  if (!(await recheckBaselineGate({ controller, run, binding }))) {
    return;
  }
  const evidenceRun = await prepareBaselineEvidenceRun({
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
