import type { Workspace } from "../../safety/safety.types.ts";
import type { PinnedReadiness } from "./pinnedMode.types.ts";

/**
 * Creates the readiness state of one guarded RPC child.
 *
 * The first failure wins and is permanent, so a refused child never becomes
 * ready again.
 */
export function createPinnedReadiness(): PinnedReadiness {
  const state: {
    sessionStartAttempted: boolean;
    activeWorkspace: Workspace | undefined;
    failureReason: string | undefined;
  } = {
    sessionStartAttempted: false,
    activeWorkspace: undefined,
    failureReason: undefined,
  };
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
