import { open } from "node:fs/promises";
import type {
  AdmittedPlanningRead,
  PlanningGuardRuntime,
  Run,
} from "../../guards/bindGuards/bindGuards.types.ts";
import { enumerateDetailed } from "../../guards/checkpoint/enumerateWorkspaceHelpers/enumerateWorkspaceHelpers.ts";
import {
  areIdentitiesEqual,
  isPathWithin,
} from "../../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { Workspace } from "../../guards/safety/safety.types.ts";
import { makeWorkspacePathFromInput } from "../../guards/safety/workspacePathHelpers/workspacePathHelpers.ts";
import { PLAN_RUN_ID_PATTERN } from "../records/recordsPathHelpers.ts";
import type { CreatePlanningGuardRuntimeOptions } from "./readPolicy.types.ts";
import { PLAN_CORRELATION_PATTERN } from "./readPolicyArgvHelpers.ts";

type PlanningRuntimeState = {
  sessionStartAttempted: boolean;
  activeWorkspace: Workspace | undefined;
  failureReason: string | undefined;
  nextPromptOrdinal: number;
  readonly runOrdinals: WeakMap<Run, number>;
  readonly emittedRuns: WeakSet<Run>;
  readonly admittedReads: WeakMap<Run, Map<string, AdmittedPlanningRead>>;
  readonly seenReadCallIds: WeakMap<Run, Set<string>>;
};

/** Checks whether `birdHome` overlaps any protected root path or identity. */
function _hasHomeBoundaryOverlap(
  options: Readonly<{
    workspace: Workspace;
    protectedRoots: readonly string[];
  }>,
): boolean {
  const { workspace, protectedRoots } = options;
  const isCaseInsensitive = workspace.isCaseInsensitive;
  const overlapsPath = protectedRoots.some((rootPath) => {
    return (
      isPathWithin({
        parent: rootPath,
        child: workspace.birdHome,
        isCaseInsensitive,
      }) ||
      isPathWithin({
        parent: workspace.birdHome,
        child: rootPath,
        isCaseInsensitive,
      })
    );
  });
  const collidesIdentity =
    areIdentitiesEqual({
      left: workspace.birdHomeIdentity,
      right: workspace.cwdIdentity,
    }) ||
    workspace.gitIdentities.some((gitIdentity) => {
      return areIdentitiesEqual({
        left: workspace.birdHomeIdentity,
        right: gitIdentity,
      });
    });
  return overlapsPath || collidesIdentity;
}

/**
 * Validates that a `createWorkspace()` snapshot is safe for read-only planning
 * (valid Git discovery, cwd outside Git admin dirs, and non-overlapping home).
 */
export function validatePlanningWorkspaceBoundary(
  workspace: Readonly<Workspace>,
): string | undefined {
  if (workspace.git.status === "error") {
    return workspace.git.reason;
  }
  const isCaseInsensitive = workspace.isCaseInsensitive;
  const protectedRoots = [workspace.cwd, workspace.lexicalCwd];
  if (workspace.git.status === "repo") {
    const { topLevel, gitDir, gitCommonDir } = workspace.git;
    if (
      isPathWithin({
        parent: gitDir,
        child: workspace.cwd,
        isCaseInsensitive,
      }) ||
      isPathWithin({
        parent: gitCommonDir,
        child: workspace.cwd,
        isCaseInsensitive,
      })
    ) {
      return "Planning workspace cwd must not reside inside a Git admin directory.";
    }
    if (
      !isPathWithin({
        parent: topLevel,
        child: workspace.cwd,
        isCaseInsensitive,
      })
    ) {
      return "Planning workspace cwd lies outside its Git top-level.";
    }
    protectedRoots.push(topLevel, gitDir, gitCommonDir);
  }
  return _hasHomeBoundaryOverlap({ workspace, protectedRoots })
    ? "Bird home must not overlap workspace cwd, repository, or Git admin roots."
    : undefined;
}

/** Builds readiness and workspace-activation methods for planning runtime. */
function _createPlanningStateMethods(
  state: PlanningRuntimeState,
): Pick<
  PlanningGuardRuntime,
  | "isReady"
  | "getWorkspace"
  | "markSessionStartAttempted"
  | "activateReady"
  | "markFailed"
  | "getFailureReason"
> {
  return {
    isReady: () => {
      return (
        state.failureReason === undefined && state.activeWorkspace !== undefined
      );
    },
    getWorkspace: () => {
      return state.activeWorkspace;
    },
    markSessionStartAttempted: () => {
      if (state.sessionStartAttempted) {
        return false;
      }
      state.sessionStartAttempted = true;
      return true;
    },
    activateReady: (workspace) => {
      if (state.failureReason === undefined) {
        state.activeWorkspace = workspace;
      }
    },
    markFailed: (reason) => {
      state.failureReason ??= reason;
      state.activeWorkspace = undefined;
    },
    getFailureReason: () => {
      return state.failureReason;
    },
  };
}

/** Builds per-prompt ordinal registration and single-emission methods. */
function _createPlanningOrdinalMethods(
  state: PlanningRuntimeState,
): Pick<
  PlanningGuardRuntime,
  "registerRunPrompt" | "getRunPromptOrdinal" | "claimSettlementEmission"
> {
  return {
    registerRunPrompt: (run) => {
      if (
        state.failureReason !== undefined ||
        state.activeWorkspace === undefined
      ) {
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
    state.failureReason !== undefined ||
    state.activeWorkspace === undefined ||
    state.activeWorkspace !== admission.workspace ||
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
        state.failureReason !== undefined ||
        state.activeWorkspace === undefined ||
        state.runOrdinals.get(run) === undefined
      ) {
        return undefined;
      }
      const pending = state.admittedReads.get(run);
      const entry = pending?.get(toolCallId);
      pending?.delete(toolCallId);
      return entry !== undefined && entry.workspace === state.activeWorkspace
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
  const state: PlanningRuntimeState = {
    sessionStartAttempted: false,
    activeWorkspace: undefined,
    failureReason: undefined,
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
    ..._createPlanningStateMethods(state),
    ..._createPlanningOrdinalMethods(state),
    ..._createPlanningAdmissionMethods(state),
  };
}
