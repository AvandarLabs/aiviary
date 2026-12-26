import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { BuildGuardRuntime } from "../../delivery/buildChild/buildChild.types.ts";
import { MAGPIE_BUILD_MEASURE_COMMAND } from "../../delivery/buildChild/buildStatusHelpers/buildStatusHelpers.ts";
import type { Run } from "./bindGuards.types.ts";
import { isRunOwnedActive } from "./evidenceEligibilityHelpers.ts";
import { abortRunForBaselineFailure } from "./evidenceHooksHelpers/baselineAbortHelpers.ts";
import { startChecks } from "./evidenceHooksHelpers/evidenceHooksHelpers.ts";
import {
  isSessionActiveAndUnblocked,
  type GuardController,
} from "./guardContextHelpers.ts";
import { onRunStartHook } from "./runStartHelpers.ts";
import { onAgentSettledHook } from "./settlementHelpers.ts";

type MeasurementOptions = {
  controller: GuardController;
  build: BuildGuardRuntime;
  commandArgs: string;
  ctx: ExtensionCommandContext;
};

/** Refuses a measurement that could mix with other work in this child. */
function _assertCanMeasure(options: Readonly<MeasurementOptions>): void {
  const { controller, build, commandArgs, ctx } = options;
  if (commandArgs.trim() !== "") {
    throw new Error(`/${MAGPIE_BUILD_MEASURE_COMMAND} takes no arguments.`);
  }
  if (!isSessionActiveAndUnblocked(controller) || !build.isReady()) {
    throw new Error("The build child is not ready to measure a step.");
  }
  if (
    !ctx.isIdle() ||
    controller.activeRun !== undefined ||
    controller.settlingRuns.size > 0
  ) {
    throw new Error("The build child is busy with another step.");
  }
}

/** Takes the snapshot of a step that has no checks, and so no first pass. */
async function _captureUncheckedStep(
  options: Readonly<{ controller: GuardController; run: Run }>,
): Promise<void> {
  const { controller, run } = options;
  const {
    packageDir = "",
    createWorkspaceFn,
    captureFn,
  } = controller.toolContext;
  if (
    run.evidence.selection?.kind !== "omitted" ||
    !isRunOwnedActive({ controller, run })
  ) {
    return;
  }
  const workspaceResult = await run.trackInFlight(
    run.ensureWorkspace({ packageDir, createWorkspaceFn }),
  );
  const result = workspaceResult.ok
    ? await run.trackInFlight(
        run.ensureCheckpoint({
          workspace: workspaceResult.workspace,
          captureFn,
        }),
      )
    : workspaceResult;
  if (!result.ok) {
    abortRunForBaselineFailure({
      controller,
      run,
      reason: result.reason,
      results: [],
    });
  }
}

/**
 * Runs a measurement as a run of its own that never prompts the model.
 *
 * The checks are the pass that a model step runs before its first request. The
 * run then settles at once, so its ledger ends as `unverified`. A step that
 * was refused throws, which pi reports to the parent as an extension error.
 */
async function _measureStep(
  options: Readonly<MeasurementOptions>,
): Promise<void> {
  _assertCanMeasure(options);
  const { controller, build, ctx } = options;
  onRunStartHook({ controller, ctx });
  const run = controller.activeRun;
  if (run === undefined) {
    throw new Error("The build child could not start a measurement.");
  }
  build.markMeasurement(run);
  await startChecks(controller);
  await _captureUncheckedStep({ controller, run });
  const refusalReason = run.evidence.startupFailure?.reason;
  await onAgentSettledHook({
    controller,
    event: { type: "agent_settled", aborted: false },
    ctx,
  });
  if (build.getStep(run) === undefined) {
    throw new Error(refusalReason ?? "The build step was not started.");
  }
}

/**
 * Registers the command that measures a build step.
 *
 * Called by `bindGuards`. It does nothing outside a build child.
 */
export function registerMeasurementCommand(controller: GuardController): void {
  const { build } = controller.toolContext;
  if (build === undefined) {
    return;
  }
  controller.options.pi.registerCommand(MAGPIE_BUILD_MEASURE_COMMAND, {
    description: "Run the checks of this build step without the model",
    handler: (commandArgs, ctx) => {
      return _measureStep({ controller, build, commandArgs, ctx });
    },
  });
}
