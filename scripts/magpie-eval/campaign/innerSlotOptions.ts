import { join } from "node:path";
import type { RunInnerOptions } from "../inner/inner.ts";
import { getErrorCode } from "../shared/fsNoFollow.ts";
import type {
  ActiveSlotTeardown,
  InnerSlotExecContext,
} from "./campaignTypes.ts";
import type { ProvisionedInnerContainer } from "./innerContainer.ts";

/** Returns true if `error` or its cause chain indicates TCP `EADDRINUSE`. */
export function isAddrInUseError(error: unknown, depth = 0): boolean {
  if (depth > 4 || typeof error !== "object" || error === null) {
    return false;
  }
  if (getErrorCode(error) === "EADDRINUSE") {
    return true;
  }
  if (error instanceof Error && error.message.includes("EADDRINUSE")) {
    return true;
  }
  if ("cause" in error) {
    return isAddrInUseError((error as { cause?: unknown }).cause, depth + 1);
  }
  return false;
}

/** Builds `RunInnerOptions.slotOptions` from a provisioned inner stack. */
function _buildDefaultInnerSlotOptions(
  context: Readonly<InnerSlotExecContext>,
  provisioned: Readonly<ProvisionedInnerContainer>,
  onRelayTeardown: (teardown: ActiveSlotTeardown) => void,
): NonNullable<RunInnerOptions["slotOptions"]> {
  return {
    campaignLock: context.campaignLock,
    upstream: context.upstream,
    ollamaClient: context.ollamaClient,
    expectedModelDigest: context.campaign.digests.model,
    expectedActiveContext: context.campaign.configuredContext,
    previouslyWarm: context.previouslyWarm,
    expectedImageDigest: context.campaign.digests.innerImage,
    signal: context.signal,
    relayListenHost: "0.0.0.0",
    relayListenPort: provisioned.relayPort,
    relayAuthToken: provisioned.relayAuthToken,
    isolationProfile: "inner",
    onRelayReady: (relay) => {
      onRelayTeardown(() => {
        return relay.close();
      });
    },
  };
}

/** Builds `RunInnerOptions` from a provisioned inner stack and slot context. */
export function buildDefaultRunInnerOptions(
  context: Readonly<InnerSlotExecContext>,
  provisioned: Readonly<ProvisionedInnerContainer>,
  onNativeTeardown: (teardown: ActiveSlotTeardown) => void | Promise<void>,
  onRelayTeardown?: (teardown: ActiveSlotTeardown) => void,
): RunInnerOptions {
  const relayRegister =
    onRelayTeardown ??
    ((teardown: ActiveSlotTeardown) => {
      void onNativeTeardown(teardown);
    });
  return {
    slot: context.slot,
    runs: context.runsDir,
    campaignId: context.campaignId,
    configId: context.configId,
    attemptGroup: context.attemptGroup,
    actualOrder: context.actualOrder,
    repoRoot: context.repoRoot,
    uvCacheDir: context.uvCacheDir,
    uvPythonInstallDir: context.uvPythonInstallDir,
    dockerHost: context.dockerHost,
    toolPath: context.toolPath,
    graderImageDigest: context.campaign.digests.innerImage,
    stagedNode: join(context.stagedCacheDir, "runtime", "bin"),
    containerId: provisioned.containerId,
    containerWorkDir: provisioned.containerWorkDir,
    syncFixtureToContainer: provisioned.syncFixtureToContainer,
    signal: context.signal,
    onTeardownRegistered: onNativeTeardown,
    slotOptions: _buildDefaultInnerSlotOptions(
      context,
      provisioned,
      relayRegister,
    ),
    autoRecoverMissingGrade: true,
  };
}
