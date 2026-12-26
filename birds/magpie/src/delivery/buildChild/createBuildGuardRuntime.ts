import type { Run } from "../../guards/bindGuards/bindGuards.types.ts";
import { createPinnedReadiness } from "../../guards/bindGuards/pinnedMode/createPinnedReadiness.ts";
import type { PinnedReadiness } from "../../guards/bindGuards/pinnedMode/pinnedMode.types.ts";
import { RECORD_ID_PATTERN } from "../../privateRecords/privateRecords.constants.ts";
import type {
  BegunStep,
  BuildGuardBinding,
  BuildGuardRuntime,
  BuildStep,
} from "./buildChild.types.ts";
import { BUILD_NONCE_PATTERN } from "./buildChildArgvHelpers/buildChildArgvHelpers.ts";
import {
  assertExpectedStep,
  parseBuildStep,
} from "./stepFileHelpers/stepFileHelpers.ts";

type BuildRuntimeState = {
  latestRun: Run | undefined;
  previousStepNumber: number | undefined;
  readonly begunSteps: WeakMap<Run, BegunStep>;
  readonly measurementRuns: WeakSet<Run>;
  readonly notReproducedRuns: WeakSet<Run>;
  readonly settledRuns: WeakSet<Run>;
};

/** Creates the state of a session without any run. */
function _createBuildRuntimeState(): BuildRuntimeState {
  return {
    latestRun: undefined,
    previousStepNumber: undefined,
    begunSteps: new WeakMap(),
    measurementRuns: new WeakSet(),
    notReproducedRuns: new WeakSet(),
    settledRuns: new WeakSet(),
  };
}

/**
 * Reads and accepts the step of a new run.
 *
 * A read that finishes after a newer run began changes nothing, so it cannot
 * use up the number of the newer run's step.
 */
async function _beginStep(
  options: Readonly<{
    binding: BuildGuardBinding;
    readiness: PinnedReadiness;
    state: BuildRuntimeState;
    run: Run;
  }>,
): Promise<BuildStep> {
  const { binding, readiness, state, run } = options;
  const workspace = readiness.getWorkspace();
  if (workspace === undefined) {
    throw new Error("The build child is not ready to run a step.");
  }
  state.latestRun = run;
  const step = parseBuildStep(await binding.readStep(workspace));
  if (state.latestRun !== run || !readiness.isReady()) {
    throw new Error("The run ended before its build step was read.");
  }
  assertExpectedStep({
    step,
    buildId: binding.buildId,
    nonce: binding.nonce,
    expectedKind: state.measurementRuns.has(run) ? "measurement" : "model",
    previousStepNumber: state.previousStepNumber,
  });
  state.previousStepNumber = step.stepNumber;
  state.begunSteps.set(run, { step, cwd: workspace.cwd });
  return step;
}

/** Creates the per-session build state that `bindGuards` uses. */
export function createBuildGuardRuntime(
  binding: Readonly<BuildGuardBinding>,
): BuildGuardRuntime {
  const { buildId, nonce, launchCwd, verifyLaunchFlags } = binding;
  if (!RECORD_ID_PATTERN.test(buildId) || !BUILD_NONCE_PATTERN.test(nonce)) {
    throw new Error("Build guard binding requires a valid build ID and nonce.");
  }
  const readiness = createPinnedReadiness();
  const state = _createBuildRuntimeState();
  return {
    buildId,
    nonce,
    launchCwd,
    verifyLaunchFlags,
    ...readiness,
    beginStep: (run) => {
      return _beginStep({ binding, readiness, state, run });
    },
    getStep: (run) => {
      return state.begunSteps.get(run)?.step;
    },
    markMeasurement: (run) => {
      state.measurementRuns.add(run);
    },
    isMeasurement: (run) => {
      return state.measurementRuns.has(run);
    },
    markNotReproduced: (run) => {
      state.notReproducedRuns.add(run);
    },
    isNotReproduced: (run) => {
      return state.notReproducedRuns.has(run);
    },
    claimSettlement: (run) => {
      if (state.settledRuns.has(run)) {
        return undefined;
      }
      state.settledRuns.add(run);
      return state.begunSteps.get(run);
    },
  };
}
