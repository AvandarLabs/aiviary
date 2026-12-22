import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { EvidenceRun } from "../../evidence/ledger/ledgerHelpers.ts";
import type { CheckResult } from "../../evidence/recordsHelpers/recordsHelpers.ts";
import type { Pass } from "../../evidence/runChecks/runChecks.ts";
import type { LoadedChecksBinding, Run } from "../bindGuards.types.ts";
import { checkLiveRunGate } from "../evidenceEligibilityHelpers.ts";
import type { GuardController } from "../guardContextHelpers.ts";
import { makePassOptionsFromContext } from "./checksLoadingHelpers.ts";

type BlockedCompletionPassOptions = {
  attempt: number;
  failureKind: "denied" | "aborted" | "timeout" | "execution-error";
  reason: string;
  results?: readonly CheckResult[];
};

type CheckCompletionGateOptions = {
  controller: GuardController;
  run: Run;
  binding: Readonly<LoadedChecksBinding>;
  evidenceRun: EvidenceRun;
  ctx: ExtensionContext;
  attempt: number;
  phaseLabel: "before" | "during";
  results?: readonly CheckResult[];
};

/** Options for running one completion check pass for a live declared run. */
export type RunCompletionPassOptions = {
  controller: GuardController;
  run: Run;
  ctx: ExtensionContext;
  attempt: number;
};

/** Builds an incomplete completion pass without executing checks. */
function _makeBlockedCompletionPass(
  options: Readonly<BlockedCompletionPassOptions>,
): Pass {
  return {
    complete: false,
    phase: "completion",
    attempt: options.attempt,
    failureKind: options.failureKind,
    reason: options.reason,
    results: [...(options.results ?? [])],
  };
}

/** Evaluates live gate around completion `runChecks`, blocking on failure. */
async function _checkCompletionGateOrBlock(
  options: Readonly<CheckCompletionGateOptions>,
): Promise<Pass | undefined> {
  const { controller, run, binding, evidenceRun, ctx, attempt } = options;
  const gate = await checkLiveRunGate({
    controller,
    run,
    binding,
    expectedWorkspaceCwd: evidenceRun.workspace.cwd,
    ctx,
    stopOnWallExpiry: true,
  });
  if (gate.ok) {
    return undefined;
  }
  if (gate.kind === "cwd-drift") {
    run.evidence.cwdDriftFailure = gate.reason;
    return _makeBlockedCompletionPass({
      attempt,
      failureKind: "denied",
      reason: gate.reason,
      results: options.results,
    });
  }
  return _makeBlockedCompletionPass({
    attempt,
    failureKind: run.remainingMs() <= 0 ? "timeout" : "aborted",
    reason: `Run became ineligible ${options.phaseLabel} completion checks.`,
    results: options.results,
  });
}

/**
 * Runs one completion pass for `attempt` with pre- and post-wait cwd gates.
 *
 * Called by `onBeforeSettleChecks` when evaluating declared completion checks.
 */
export async function runCompletionCheckPass(
  options: Readonly<RunCompletionPassOptions>,
): Promise<Pass> {
  const { controller, run, ctx, attempt } = options;
  const binding = controller.checksBinding;
  const { evidenceRun, ledger } = run.evidence;
  if (
    binding?.selection.kind !== "declared" ||
    evidenceRun === undefined ||
    ledger === undefined
  ) {
    return _makeBlockedCompletionPass({
      attempt,
      failureKind: "execution-error",
      reason: "Declared check evidence state is unavailable.",
    });
  }
  const shared = { controller, run, binding, evidenceRun, ctx, attempt };
  const preBlock = await _checkCompletionGateOrBlock({
    ...shared,
    phaseLabel: "before",
  });
  if (preBlock !== undefined) {
    return preBlock;
  }
  const pass = await controller.runChecksFn(
    makePassOptionsFromContext({ ...shared, ledger, phase: "completion" }),
  );
  if (pass.results.length > 0) {
    run.evidence.lastRecordedCompletionAttempt = attempt;
  }
  if (!pass.complete) {
    return pass;
  }
  return (
    (await _checkCompletionGateOrBlock({
      ...shared,
      phaseLabel: "during",
      results: pass.results,
    })) ?? pass
  );
}
