import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Attempt } from "../../evidence/schemas.ts";
import {
  memoizeTeardown,
  setInFlightPhase,
} from "../campaignState/campaignState.ts";
import { persistPairMarkers } from "../campaignState/evidencePersistenceHelpers.ts";
import type {
  ActiveSlotTeardown,
  ExecutePairsOptions,
  ExecutionState,
  InnerSlotExecContext,
  TrackedInnerStack,
} from "../campaignTypes.ts";
import { provisionInnerContainer } from "../innerContainer.ts";
import type { ProvisionedInnerContainer } from "../innerContainer.ts";
import { isAddrInUseError } from "../innerSlotOptions.ts";
import {
  createInnerTeardownRegistrars,
  finalizeTrackedInnerStack,
  invokeInnerCapturingPrimary,
  markComposeOwnershipFailed,
} from "./innerNativeOwnershipHelpers.ts";
import type { RegisteredInnerTeardown } from "./innerNativeOwnershipHelpers.ts";

const MAX_INNER_PORT_RETRY_ATTEMPTS = 3;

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
    await persistPairMarkers(state).catch(() => {});
  } catch {
    await markComposeOwnershipFailed(state, composeOwnerId);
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
  await persistPairMarkers(options.state);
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
  await persistPairMarkers(state);
  return {
    provisioned,
    cleanupOnce,
    composeOwnerId,
    unregisterStack: finalUnregister,
  };
}

/** Executes one provisioned inner slot, retaining ownership on fault. */
async function _runProvisionedInnerAttempt(
  state: ExecutionState,
  context: Readonly<InnerSlotExecContext>,
  execOptions: Readonly<ExecutePairsOptions>,
  workRoot: string,
): Promise<Attempt> {
  const tracked = await _provisionTrackedInnerStack(
    state,
    context,
    execOptions,
    workRoot,
  );
  const scratchName = basename(dirname(context.containerWorkRoot));
  const nativeOwnerId = `inner-native-g${context.attemptGroup}-o${context.actualOrder}`;
  const innerTeardowns: RegisteredInnerTeardown[] = [];
  const registrars = createInnerTeardownRegistrars({
    state,
    context,
    nativeOwnerId,
    scratchName,
    innerTeardowns,
  });
  setInFlightPhase(state, "dispatching");
  const outcome = await invokeInnerCapturingPrimary({
    context,
    execOptions,
    provisioned: tracked.provisioned,
    onNativeTeardown: registrars.onNativeTeardown,
    onRelayTeardown: registrars.onRelayTeardown,
  });
  await finalizeTrackedInnerStack({
    state,
    context,
    tracked,
    nativeOwnerId,
    scratchName,
    innerTeardowns,
    hasPrimaryError: outcome.hasPrimaryError,
    primaryError: outcome.primaryError,
  });
  return outcome.result!;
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
