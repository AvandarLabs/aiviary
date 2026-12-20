import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Attempt } from "../evidence/schemas.ts";
import { runInner } from "../inner/inner.ts";
import { createBoundaryFaultError } from "../supervisor/cgroup.ts";
import {
  buildPairMarkersFromState,
  memoizeTeardown,
  releaseTeardownUnregisters,
  setInFlightPhase,
} from "./campaignState.ts";
import type {
  ActiveSlotTeardown,
  ExecutePairsOptions,
  ExecutionState,
  InnerSlotExecContext,
  TrackedInnerStack,
} from "./campaignTypes.ts";
import { provisionInnerContainer } from "./innerContainer.ts";
import type { ProvisionedInnerContainer } from "./innerContainer.ts";
import {
  buildDefaultRunInnerOptions,
  isAddrInUseError,
} from "./innerSlotOptions.ts";
import { writePairMarkersAtomic } from "./recovery.ts";

const MAX_INNER_PORT_RETRY_ATTEMPTS = 3;

/** Marks a Compose ownership record failed and halts dispatch. */
async function _markComposeOwnershipFailed(
  state: ExecutionState,
  composeOwnerId: string,
): Promise<void> {
  state.teardownFailed = true;
  state.halted = true;
  const existing = state.ownershipRecords.get(composeOwnerId);
  if (existing !== undefined) {
    state.ownershipRecords.set(composeOwnerId, {
      ...existing,
      status: "cleanup_failed",
      faultCode: "stop_unconfirmed",
      teardownUncertain: true,
    });
  }
  await writePairMarkersAtomic(
    state.runtimeDir,
    buildPairMarkersFromState(state),
  ).catch(() => {});
}

/** Handles failed `provisionInnerContainer` without dropping teardowns. */
async function _handleFailedInnerProvision(options: {
  state: ExecutionState;
  composeOwnerId: string;
  registeredStackTeardown?: ActiveSlotTeardown;
  unregisterStack?: () => void;
}): Promise<void> {
  const { state, composeOwnerId, registeredStackTeardown, unregisterStack } =
    options;
  if (registeredStackTeardown === undefined) {
    state.ownershipRecords.delete(composeOwnerId);
    return;
  }
  try {
    await registeredStackTeardown();
    unregisterStack?.();
    state.ownershipRecords.delete(composeOwnerId);
    await writePairMarkersAtomic(
      state.runtimeDir,
      buildPairMarkersFromState(state),
    ).catch(() => {});
  } catch {
    await _markComposeOwnershipFailed(state, composeOwnerId);
  }
}

/** Records active inner Compose ownership metadata in `ownershipRecords`. */
function _recordActiveComposeOwnership(options: {
  state: ExecutionState;
  composeOwnerId: string;
  context: Readonly<InnerSlotExecContext>;
  scratchName: string;
  composeProject?: string;
  containerId?: string;
}): void {
  options.state.ownershipRecords.set(options.composeOwnerId, {
    id: options.composeOwnerId,
    kind: "compose_stack",
    pairId: options.context.slot.pairId,
    arm: options.context.slot.arm,
    attemptGroup: options.context.attemptGroup,
    actualOrder: options.context.actualOrder,
    status: "active",
    scratchName: options.scratchName,
    composeProject: options.composeProject,
    containerId: options.containerId,
    teardownUncertain: true,
  });
}

type InvokeInnerProvisionOptions = {
  state: ExecutionState;
  context: Readonly<InnerSlotExecContext>;
  execOptions: Readonly<ExecutePairsOptions>;
  workRoot: string;
  scratchName: string;
  composeOwnerId: string;
};

type InnerProvisionResult = {
  provisioned: ProvisionedInnerContainer;
  registeredStackTeardown?: ActiveSlotTeardown;
  unregisterStack?: () => void;
};

/** Persists active inner Compose ownership and returns its unregister fn. */
async function _registerActiveInnerStackTeardown(options: {
  state: ExecutionState;
  context: Readonly<InnerSlotExecContext>;
  composeOwnerId: string;
  scratchName: string;
  teardown: ActiveSlotTeardown;
  projectName?: string;
}): Promise<{ memoized: ActiveSlotTeardown; unregister: () => void }> {
  const memoized = memoizeTeardown(options.teardown);
  const unregister = options.context.registerTeardown(memoized);
  _recordActiveComposeOwnership({
    state: options.state,
    composeOwnerId: options.composeOwnerId,
    context: options.context,
    scratchName: options.scratchName,
    composeProject: options.projectName,
  });
  await writePairMarkersAtomic(
    options.state.runtimeDir,
    buildPairMarkersFromState(options.state),
  );
  return { memoized, unregister };
}

/** Invokes `provisionInnerContainer` while registering Compose ownership. */
async function _invokeInnerProvisionWithTracking(
  options: Readonly<InvokeInnerProvisionOptions>,
): Promise<InnerProvisionResult> {
  const { state, context, execOptions, workRoot, scratchName, composeOwnerId } =
    options;
  const provision =
    execOptions.provisionInnerContainer ?? provisionInnerContainer;
  let registeredStackTeardown: ActiveSlotTeardown | undefined;
  let unregisterStack: (() => void) | undefined;
  setInFlightPhase(state, "provisioning");
  try {
    const provisioned = await provision({
      slot: context.slot,
      campaign: context.campaign,
      stagedCacheDir: context.stagedCacheDir,
      repoRoot: context.repoRoot,
      workRoot,
      upstream: context.upstream,
      dockerHost: context.dockerHost,
      toolPath: context.toolPath,
      signal: context.signal,
      onTeardownRegistered: async (teardown, metadata) => {
        const registration = await _registerActiveInnerStackTeardown({
          state,
          context,
          composeOwnerId,
          scratchName,
          teardown,
          projectName: metadata?.projectName,
        });
        registeredStackTeardown = registration.memoized;
        unregisterStack = registration.unregister;
      },
    });
    return { provisioned, registeredStackTeardown, unregisterStack };
  } catch (error: unknown) {
    await _handleFailedInnerProvision({
      state,
      composeOwnerId,
      registeredStackTeardown,
      unregisterStack,
    });
    throw error;
  }
}

/** Provisions an inner stack while recording Compose ownership first. */
async function _provisionTrackedInnerStack(
  state: ExecutionState,
  context: Readonly<InnerSlotExecContext>,
  execOptions: Readonly<ExecutePairsOptions>,
  workRoot: string,
): Promise<TrackedInnerStack> {
  const scratchName = basename(dirname(context.containerWorkRoot));
  const composeOwnerId = `compose-g${context.attemptGroup}-o${context.actualOrder}`;
  const { provisioned, registeredStackTeardown, unregisterStack } =
    await _invokeInnerProvisionWithTracking({
      state,
      context,
      execOptions,
      workRoot,
      scratchName,
      composeOwnerId,
    });
  const cleanupOnce =
    registeredStackTeardown ?? memoizeTeardown(provisioned.cleanup);
  const finalUnregister =
    unregisterStack ?? context.registerTeardown(cleanupOnce);
  _recordActiveComposeOwnership({
    state,
    composeOwnerId,
    context,
    scratchName,
    composeProject: provisioned.projectName,
    containerId: provisioned.containerId,
  });
  await writePairMarkersAtomic(
    state.runtimeDir,
    buildPairMarkersFromState(state),
  );
  return {
    provisioned,
    cleanupOnce,
    composeOwnerId,
    unregisterStack: finalUnregister,
  };
}

/** Runs inner Compose teardown, removing ownership only after confirmation. */
async function _finalizeTrackedInnerStack(options: {
  state: ExecutionState;
  tracked: Readonly<TrackedInnerStack>;
  innerUnregisters: ReadonlyArray<() => void>;
  hasPrimaryError: boolean;
  primaryError: unknown;
}): Promise<void> {
  const { state, tracked, innerUnregisters, hasPrimaryError, primaryError } =
    options;
  try {
    await tracked.cleanupOnce();
    tracked.unregisterStack();
    releaseTeardownUnregisters(innerUnregisters);
    state.ownershipRecords.delete(tracked.composeOwnerId);
    await writePairMarkersAtomic(
      state.runtimeDir,
      buildPairMarkersFromState(state),
    ).catch(() => {});
  } catch {
    await _markComposeOwnershipFailed(state, tracked.composeOwnerId);
    if (hasPrimaryError) {
      throw primaryError;
    }
    throw createBoundaryFaultError({
      faultCode: "stop_unconfirmed",
      resourceId: "inner-compose:down",
      retryHint:
        "Confirm Compose container teardown and clear the machine lock before retrying.",
    });
  }
  if (hasPrimaryError) {
    throw primaryError;
  }
}

/** Executes one provisioned inner slot, retaining ownership on fault. */
async function _runProvisionedInnerAttempt(
  state: ExecutionState,
  context: Readonly<InnerSlotExecContext>,
  execOptions: Readonly<ExecutePairsOptions>,
  workRoot: string,
): Promise<Attempt> {
  const invokeInner = execOptions.invokeRunInner ?? runInner;
  const tracked = await _provisionTrackedInnerStack(
    state,
    context,
    execOptions,
    workRoot,
  );
  const innerUnregisters: Array<() => void> = [];
  let primaryError: unknown;
  let hasPrimaryError = false;
  let result: Attempt | undefined;
  setInFlightPhase(state, "dispatching");
  try {
    result = await invokeInner(
      buildDefaultRunInnerOptions(context, tracked.provisioned, (teardown) => {
        innerUnregisters.push(
          context.registerTeardown(memoizeTeardown(teardown)),
        );
      }),
    );
  } catch (error: unknown) {
    primaryError = error;
    hasPrimaryError = true;
  }
  await _finalizeTrackedInnerStack({
    state,
    tracked,
    innerUnregisters,
    hasPrimaryError,
    primaryError,
  });
  return result!;
}

/** Default inner slot executor: provisions stack, retries `EADDRINUSE`. */
export async function defaultRunInnerSlot(
  state: ExecutionState,
  context: Readonly<InnerSlotExecContext>,
  execOptions: Readonly<ExecutePairsOptions>,
  attempt = 1,
): Promise<Attempt> {
  const workRoot =
    attempt === 1
      ? context.containerWorkRoot
      : join(context.containerWorkRoot, `port-retry-${attempt}`);
  if (attempt > 1) {
    await mkdir(workRoot, { recursive: true, mode: 0o700 });
  }
  try {
    return await _runProvisionedInnerAttempt(
      state,
      context,
      execOptions,
      workRoot,
    );
  } catch (error: unknown) {
    if (
      !context.signal.aborted &&
      !state.teardownFailed &&
      isAddrInUseError(error) &&
      attempt < MAX_INNER_PORT_RETRY_ATTEMPTS
    ) {
      return defaultRunInnerSlot(state, context, execOptions, attempt + 1);
    }
    throw error;
  }
}
