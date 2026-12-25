import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RpcChildHooks } from "../../../rpcChild/rpcChild.types.ts";
import type { Workspace } from "../../safety/safety.types.ts";

/** Confirms that pi parsed the same flags that the launch was pinned to. */
export type VerifyLaunchFlags = () =>
  | { ok: true }
  | { ok: false; reason: string };

/** Readiness of a guarded RPC child, which starts at most one session. */
export type PinnedReadiness = {
  isReady: () => boolean;
  getWorkspace: () => Workspace | undefined;
  markSessionStartAttempted: () => boolean;
  activateReady: (workspace: Readonly<Workspace>) => void;
  markFailed: (reason: string) => void;
  getFailureReason: () => string | undefined;
};

/**
 * One guarded RPC mode, planning or build, as its shared hooks see it.
 *
 * `emitReady` sends the mode's own `ready` status and may throw.
 */
export type PinnedMode = {
  label: RpcChildHooks["label"];
  fix: string;
  launchCwd: string | undefined;
  verifyLaunchFlags: VerifyLaunchFlags | undefined;
  readiness: PinnedReadiness;
  emitReady: (
    options: Readonly<{ ctx: ExtensionContext; workspace: Workspace }>,
  ) => void;
};
