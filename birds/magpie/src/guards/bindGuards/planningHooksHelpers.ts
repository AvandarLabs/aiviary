import { createPinnedPlanningReadTool } from "../../planning/pinnedReadTool/createPinnedPlanningReadTool.ts";
import {
  MAGPIE_PLAN_STATUS_KEY,
  formatPlanningStatusText,
} from "../../planning/readPolicy/readPolicyStatusHelpers.ts";
import type { PlanningGuardRuntime } from "./bindGuards.types.ts";
import type { GuardController } from "./guardContextHelpers.ts";
import type { PinnedMode } from "./pinnedMode/pinnedMode.types.ts";

/** Describes read-only planning to the hooks that guarded children share. */
export function createPlanningPinnedMode(
  planning: PlanningGuardRuntime,
): PinnedMode {
  return {
    label: "planning",
    fix: "Start a new planning invocation with `magpie --magpie-plan`.",
    launchCwd: planning.launchCwd,
    verifyLaunchFlags: planning.verifyLaunchFlags,
    readiness: planning,
    emitReady: ({ ctx, workspace }) => {
      const statusText = formatPlanningStatusText({
        version: 1,
        phase: "ready",
        runId: planning.runId,
        correlation: planning.correlation,
        cwd: workspace.cwd,
        promptOrdinal: 0,
      });
      ctx.ui.setStatus(MAGPIE_PLAN_STATUS_KEY, statusText);
    },
  };
}

/** Registers the handle-pinned stock `read` override in planning mode. */
export function registerPlanningReadTool(controller: GuardController): void {
  const planning = controller.toolContext.planning;
  if (planning === undefined) {
    return;
  }
  const { pi } = controller.options;
  if (typeof pi.registerTool !== "function") {
    throw new Error(
      "Planning mode requires pi.registerTool to bind pinned read operations.",
    );
  }
  pi.registerTool(
    createPinnedPlanningReadTool({
      toolContext: controller.toolContext,
      fallbackCwd: planning.launchCwd,
    }),
  );
}
