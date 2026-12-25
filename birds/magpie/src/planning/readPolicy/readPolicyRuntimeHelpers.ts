import { open } from "node:fs/promises";
import type {
  AdmittedPlanningRead,
  PlanningGuardRuntime,
  Run,
} from "../../guards/bindGuards/bindGuards.types.ts";
import { createPinnedReadiness } from "../../guards/bindGuards/pinnedMode/createPinnedReadiness.ts";
import type { PinnedReadiness } from "../../guards/bindGuards/pinnedMode/pinnedMode.types.ts";
import { enumerateDetailed } from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import { makeWorkspacePathFromInput } from "../../guards/safety/workspacePathHelpers/workspacePathHelpers.ts";
import { PLAN_RUN_ID_PATTERN } from "../records/recordsPathHelpers.ts";
import type { CreatePlanningGuardRuntimeOptions } from "./readPolicy.types.ts";
import { PLAN_CORRELATION_PATTERN } from "./readPolicyArgvHelpers.ts";

type PlanningRuntimeState = {
  readonly readiness: PinnedReadiness;
  nextPromptOrdinal: number;
  readonly runOrdinals: WeakMap<Run, number>;
  readonly emittedRuns: WeakSet<Run>;
  readonly admittedReads: WeakMap<Run, Map<string, AdmittedPlanningRead>>;
  readonly seenReadCallIds: WeakMap<Run, Set<string>>;
};

/** Builds per-prompt ordinal registration and single-emission methods. */
function _createPlanningOrdinalMethods(
  state: PlanningRuntimeState,
): Pick<
  PlanningGuardRuntime,
  "registerRunPrompt" | "getRunPromptOrdinal" | "claimSettlementEmission"
> {
  return {
    registerRunPrompt: (run) => {
      if (!state.readiness.isReady()) {
        return undefined;
      }
      state.nextPromptOrdinal += 1;
      state.runOrdinals.set(run, state.nextPromptOrdinal);
      return state.nextPromptOrdinal;
    },
    getRunPromptOrdinal: (run) => {
      return state.runOrdinals.get(run);
    },
    claimSettlementEmission: (run) => {
      const ordinal = state.runOrdinals.get(run);
      state.admittedReads.delete(run);
      if (ordinal === undefined || state.emittedRuns.has(run)) {
        return undefined;
      }
      state.emittedRuns.add(run);
      return ordinal;
    },
  };
}

/** Records one unique per-run read admission ticket in `state`. */
function _recordRunAdmittedRead(
  options: Readonly<{
    state: PlanningRuntimeState;
    run: Run;
    toolCallId: string;
    admission: Readonly<AdmittedPlanningRead>;
  }>,
): boolean {
  const { state, run, toolCallId, admission } = options;
  if (
    !state.readiness.isReady() ||
    state.readiness.getWorkspace() !== admission.workspace ||
    state.runOrdinals.get(run) === undefined ||
    toolCallId.trim() === ""
  ) {
    return false;
  }
  const seen = state.seenReadCallIds.get(run) ?? new Set<string>();
  state.seenReadCallIds.set(run, seen);
  const pending =
    state.admittedReads.get(run) ?? new Map<string, AdmittedPlanningRead>();
  if (seen.has(toolCallId)) {
    pending.delete(toolCallId);
    return false;
  }
  seen.add(toolCallId);
  state.admittedReads.set(run, pending);
  pending.set(toolCallId, { ...admission, segments: [...admission.segments] });
  return true;
}

/** Builds per-run one-shot read admission ticket storage methods. */
function _createPlanningAdmissionMethods(
  state: PlanningRuntimeState,
): Pick<PlanningGuardRuntime, "recordAdmittedRead" | "consumeAdmittedRead"> {
  return {
    recordAdmittedRead: ({ run, toolCallId, admission }) => {
      return _recordRunAdmittedRead({ state, run, toolCallId, admission });
    },
    consumeAdmittedRead: ({ run, toolCallId }) => {
      if (
        !state.readiness.isReady() ||
        state.runOrdinals.get(run) === undefined
      ) {
        return undefined;
      }
      const pending = state.admittedReads.get(run);
      const entry = pending?.get(toolCallId);
      pending?.delete(toolCallId);
      return entry !== undefined &&
        entry.workspace === state.readiness.getWorkspace()
        ? entry
        : undefined;
    },
  };
}

/** Creates the per-session mutable `PlanningGuardRuntime` for `bindGuards`. */
export function createPlanningGuardRuntime(
  options: Readonly<CreatePlanningGuardRuntimeOptions>,
): PlanningGuardRuntime {
  const { binding, resolveRealCwdFn } = options;
  if (!PLAN_RUN_ID_PATTERN.test(binding.runId)) {
    throw new Error("Planning guard binding requires a 32-hex runId.");
  }
  if (!PLAN_CORRELATION_PATTERN.test(binding.correlation)) {
    throw new Error("Planning guard binding requires a valid correlation.");
  }
  const readiness = createPinnedReadiness();
  const state: PlanningRuntimeState = {
    readiness,
    nextPromptOrdinal: 0,
    runOrdinals: new WeakMap(),
    emittedRuns: new WeakSet(),
    admittedReads: new WeakMap(),
    seenReadCallIds: new WeakMap(),
  };
  return {
    runId: binding.runId,
    correlation: binding.correlation,
    launchCwd: binding.launchCwd,
    verifyLaunchFlags: binding.verifyLaunchFlags,
    gitEnv: binding.gitEnv,
    enumerateDetailedFn: binding.enumerateDetailedFn ?? enumerateDetailed,
    makeWorkspacePathFromInputFn:
      binding.makeWorkspacePathFromInputFn ?? makeWorkspacePathFromInput,
    openReadFileFn: binding.openReadFileFn ?? open,
    resolveRealCwdFn,
    ...readiness,
    ..._createPlanningOrdinalMethods(state),
    ..._createPlanningAdmissionMethods(state),
  };
}
