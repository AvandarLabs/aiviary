import { basename, dirname, join } from "node:path";
import type { Attempt } from "../evidence/schemas.ts";
import { runOuter } from "../outer/outer.ts";
import type { OuterTeardownMetadata, RunOuterOptions } from "../outer/outer.ts";
import {
  buildPairMarkersFromState,
  memoizeTeardown,
  setInFlightPhase,
} from "./campaignState.ts";
import type {
  ActiveSlotTeardown,
  ExecutePairsOptions,
  ExecutionState,
  OuterSlotExecContext,
} from "./campaignTypes.ts";
import { writePairMarkersAtomic } from "./recovery.ts";

type RegisteredTeardownEntry = {
  teardown: ActiveSlotTeardown;
  unregister: () => void;
};

/** Builds outer `slotOptions` with relay teardown registration. */
function _buildOuterSlotOptions(
  context: Readonly<OuterSlotExecContext>,
  onTeardown: (
    teardown: ActiveSlotTeardown,
    metadata?: Readonly<OuterTeardownMetadata>,
  ) => void | Promise<void>,
): NonNullable<RunOuterOptions["slotOptions"]> {
  return {
    campaignLock: context.campaignLock,
    upstream: context.upstream,
    ollamaClient: context.ollamaClient,
    expectedModelDigest: context.campaign.digests.model,
    expectedActiveContext: context.campaign.configuredContext,
    previouslyWarm: context.previouslyWarm,
    signal: context.signal,
    onRelayReady: (relay) => {
      void onTeardown(() => {
        return relay.close();
      });
    },
  };
}

/** Builds `RunOuterOptions` from an outer slot execution context. */
function _buildDefaultRunOuterOptions(
  context: Readonly<OuterSlotExecContext>,
  onTeardown: (
    teardown: ActiveSlotTeardown,
    metadata?: Readonly<OuterTeardownMetadata>,
  ) => void | Promise<void>,
): RunOuterOptions {
  if (context.slot.tier !== "outer") {
    throw new Error(`Expected outer slot, got ${context.slot.tier}.`);
  }
  return {
    slot: context.slot,
    taskDir: context.taskDir,
    jobs: context.jobsDir,
    campaignId: context.campaignId,
    configId: context.configId,
    attemptGroup: context.attemptGroup,
    actualOrder: context.actualOrder,
    repoRoot: context.repoRoot,
    uvCacheDir: context.uvCacheDir,
    uvPythonInstallDir: context.uvPythonInstallDir,
    dockerHost: context.dockerHost,
    toolPath: context.toolPath,
    taskImage: context.campaign.digests.outerImages[context.slot.task],
    supervisorImage: context.campaign.digests.supervisorImage,
    stagedRuntime: join(context.stagedCacheDir, "runtime", "workspace"),
    stagedNode: join(context.stagedCacheDir, "runtime", "bin"),
    verifierReplayBundleDir: context.verifierReplayBundleDir,
    signal: context.signal,
    onTeardownRegistered: onTeardown,
    slotOptions: _buildOuterSlotOptions(context, onTeardown),
  };
}

/** Records active outer native project ownership before Harbor spawn. */
async function _persistActiveOuterOwnership(options: {
  state: ExecutionState;
  context: Readonly<OuterSlotExecContext>;
  ownerId: string;
  outerProjectToken: string;
}): Promise<void> {
  const { state, context, ownerId, outerProjectToken } = options;
  state.ownershipRecords.set(ownerId, {
    id: ownerId,
    kind: "native_process",
    pairId: context.slot.pairId,
    arm: context.slot.arm,
    attemptGroup: context.attemptGroup,
    actualOrder: context.actualOrder,
    status: "active",
    scratchName: basename(dirname(context.jobsDir)),
    composeProject: outerProjectToken,
    teardownUncertain: true,
  });
  await writePairMarkersAtomic(
    state.runtimeDir,
    buildPairMarkersFromState(state),
  );
}

/** Retains durable outer ownership when teardown is unconfirmed. */
async function _persistOuterOwnershipFailed(
  state: ExecutionState,
  context: Readonly<OuterSlotExecContext>,
  ownerId: string,
): Promise<void> {
  state.teardownFailed = true;
  state.halted = true;
  const existing = state.ownershipRecords.get(ownerId);
  state.ownershipRecords.set(ownerId, {
    id: ownerId,
    kind: "native_process",
    pairId: context.slot.pairId,
    arm: context.slot.arm,
    attemptGroup: context.attemptGroup,
    actualOrder: context.actualOrder,
    status: "cleanup_failed",
    faultCode: "stop_unconfirmed",
    scratchName: existing?.scratchName ?? basename(dirname(context.jobsDir)),
    composeProject: existing?.composeProject,
    containerId: existing?.containerId,
    teardownUncertain: true,
  });
  await writePairMarkersAtomic(
    state.runtimeDir,
    buildPairMarkersFromState(state),
  ).catch(() => {});
}

/** Confirms registered outer teardowns and settles durable outer ownership. */
async function _settleOuterSlotOwnership(options: {
  state: ExecutionState;
  context: Readonly<OuterSlotExecContext>;
  ownerId: string;
  registered: readonly RegisteredTeardownEntry[];
}): Promise<void> {
  const settled = await Promise.allSettled(
    options.registered.map(async (entry) => {
      await entry.teardown();
      entry.unregister();
    }),
  );
  const hasFailure = settled.some((item) => {
    return item.status === "rejected";
  });
  if (hasFailure) {
    await _persistOuterOwnershipFailed(
      options.state,
      options.context,
      options.ownerId,
    );
    return;
  }
  if (options.state.ownershipRecords.delete(options.ownerId)) {
    await writePairMarkersAtomic(
      options.state.runtimeDir,
      buildPairMarkersFromState(options.state),
    ).catch(() => {});
  }
}

/** Default outer slot executor wiring `runOuter` with lock and teardown. */
export async function defaultRunOuterSlot(
  state: ExecutionState,
  context: Readonly<OuterSlotExecContext>,
  execOptions: Readonly<ExecutePairsOptions>,
): Promise<Attempt> {
  const invokeOuter = execOptions.invokeRunOuter ?? runOuter;
  const outerOwnerId = `outer-g${context.attemptGroup}-o${context.actualOrder}`;
  const registered: RegisteredTeardownEntry[] = [];
  setInFlightPhase(state, "dispatching");
  try {
    return await invokeOuter(
      _buildDefaultRunOuterOptions(context, async (teardown, metadata) => {
        const memoized = memoizeTeardown(teardown);
        registered.push({
          teardown: memoized,
          unregister: context.registerTeardown(memoized),
        });
        if (metadata?.outerProjectToken !== undefined) {
          await _persistActiveOuterOwnership({
            state,
            context,
            ownerId: outerOwnerId,
            outerProjectToken: metadata.outerProjectToken,
          });
        }
      }),
    );
  } finally {
    await _settleOuterSlotOwnership({
      state,
      context,
      ownerId: outerOwnerId,
      registered,
    });
  }
}
