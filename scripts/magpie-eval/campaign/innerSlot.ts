import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { Attempt } from "../evidence/schemas.ts";
import { runInner } from "../inner/inner.ts";
import { createBoundaryFaultError } from "../supervisor/cgroup.ts";
import {
  buildPairMarkersFromState,
  memoizeTeardown,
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

type RegisteredInnerTeardown = {
  teardown: ActiveSlotTeardown;
  unregister: () => void;
};

/** Records active inner native process ownership in `ownershipRecords`. */
function _recordActiveInnerNativeOwnership(options: {
  state: ExecutionState;
  nativeOwnerId: string;
  context: Readonly<InnerSlotExecContext>;
  scratchName: string;
}): void {
  options.state.ownershipRecords.set(options.nativeOwnerId, {
    id: options.nativeOwnerId,
    kind: "native_process",
    pairId: options.context.slot.pairId,
    arm: options.context.slot.arm,
    attemptGroup: options.context.attemptGroup,
    actualOrder: options.context.actualOrder,
    status: "active",
    scratchName: options.scratchName,
    teardownUncertain: true,
  });
}

/** Marks an inner native process ownership record failed and halts. */
async function _markInnerNativeOwnershipFailed(options: {
  state: ExecutionState;
  nativeOwnerId: string;
  context: Readonly<InnerSlotExecContext>;
  scratchName: string;
}): Promise<void> {
  const { state, nativeOwnerId, context, scratchName } = options;
  state.teardownFailed = true;
  state.halted = true;
  const existing = state.ownershipRecords.get(nativeOwnerId);
  state.ownershipRecords.set(nativeOwnerId, {
    id: nativeOwnerId,
    kind: "native_process",
    pairId: context.slot.pairId,
    arm: context.slot.arm,
    attemptGroup: context.attemptGroup,
    actualOrder: context.actualOrder,
    status: "cleanup_failed",
    faultCode: "stop_unconfirmed",
    scratchName: existing?.scratchName ?? scratchName,
    teardownUncertain: true,
  });
  await writePairMarkersAtomic(
    state.runtimeDir,
    buildPairMarkersFromState(state),
  ).catch(() => {});
}

/** Confirms inner native/relay teardowns independently before unregistering. */
async function _settleInnerNativeTeardowns(options: {
  state: ExecutionState;
  context: Readonly<InnerSlotExecContext>;
  nativeOwnerId: string;
  scratchName: string;
  innerTeardowns: readonly RegisteredInnerTeardown[];
}): Promise<boolean> {
  const settled = await Promise.allSettled(
    options.innerTeardowns.map(async (entry) => {
      await entry.teardown();
      entry.unregister();
    }),
  );
  const failed = settled.some((entry) => {
    return entry.status === "rejected";
  });
  if (failed) {
    await _markInnerNativeOwnershipFailed(options);
    return false;
  }
  if (options.state.ownershipRecords.delete(options.nativeOwnerId)) {
    await writePairMarkersAtomic(
      options.state.runtimeDir,
      buildPairMarkersFromState(options.state),
    ).catch(() => {});
  }
  return true;
}

/** Confirms Compose and inner teardowns independently, keeping failed ones. */
async function _finalizeTrackedInnerStack(options: {
  state: ExecutionState;
  context: Readonly<InnerSlotExecContext>;
  tracked: Readonly<TrackedInnerStack>;
  nativeOwnerId: string;
  scratchName: string;
  innerTeardowns: readonly RegisteredInnerTeardown[];
  hasPrimaryError: boolean;
  primaryError: unknown;
}): Promise<void> {
  const { state, tracked, hasPrimaryError, primaryError } = options;
  let composeFailed = false;
  try {
    await tracked.cleanupOnce();
    tracked.unregisterStack();
    state.ownershipRecords.delete(tracked.composeOwnerId);
    await writePairMarkersAtomic(
      state.runtimeDir,
      buildPairMarkersFromState(state),
    ).catch(() => {});
  } catch {
    composeFailed = true;
    await _markComposeOwnershipFailed(state, tracked.composeOwnerId);
  }
  const innerConfirmed = await _settleInnerNativeTeardowns({
    state,
    context: options.context,
    nativeOwnerId: options.nativeOwnerId,
    scratchName: options.scratchName,
    innerTeardowns: options.innerTeardowns,
  });
  if (hasPrimaryError) {
    throw primaryError;
  }
  if (composeFailed || !innerConfirmed) {
    throw createBoundaryFaultError({
      faultCode: "stop_unconfirmed",
      resourceId: composeFailed ? "inner-compose:down" : "inner-native:cleanup",
      retryHint:
        "Confirm inner container and native cleanup and clear the machine lock before retrying.",
    });
  }
}

/** Creates native + relay teardown registration callbacks for an inner slot. */
function _createInnerTeardownRegistrars(options: {
  state: ExecutionState;
  context: Readonly<InnerSlotExecContext>;
  nativeOwnerId: string;
  scratchName: string;
  innerTeardowns: RegisteredInnerTeardown[];
}): {
  onNativeTeardown: (teardown: ActiveSlotTeardown) => Promise<void>;
  onRelayTeardown: (teardown: ActiveSlotTeardown) => void;
} {
  const { state, context, nativeOwnerId, scratchName, innerTeardowns } =
    options;
  const onRelayTeardown = (teardown: ActiveSlotTeardown): void => {
    const memoized = memoizeTeardown(teardown);
    innerTeardowns.push({
      teardown: memoized,
      unregister: context.registerTeardown(memoized),
    });
  };
  const onNativeTeardown = async (
    teardown: ActiveSlotTeardown,
  ): Promise<void> => {
    onRelayTeardown(teardown);
    if (state.ownershipRecords.has(nativeOwnerId)) {
      return;
    }
    _recordActiveInnerNativeOwnership({
      state,
      nativeOwnerId,
      context,
      scratchName,
    });
    await writePairMarkersAtomic(
      state.runtimeDir,
      buildPairMarkersFromState(state),
    );
  };
  return { onNativeTeardown, onRelayTeardown };
}

/** Invokes `runInner` and captures any primary rejection without throwing. */
async function _invokeInnerCapturingPrimary(options: {
  context: Readonly<InnerSlotExecContext>;
  execOptions: Readonly<ExecutePairsOptions>;
  provisioned: Readonly<ProvisionedInnerContainer>;
  onNativeTeardown: (teardown: ActiveSlotTeardown) => Promise<void>;
  onRelayTeardown: (teardown: ActiveSlotTeardown) => void;
}): Promise<{
  result?: Attempt;
  hasPrimaryError: boolean;
  primaryError?: unknown;
}> {
  const invokeInner = options.execOptions.invokeRunInner ?? runInner;
  const runOpts = buildDefaultRunInnerOptions(
    options.context,
    options.provisioned,
    options.onNativeTeardown,
    options.onRelayTeardown,
  );
  try {
    return { result: await invokeInner(runOpts), hasPrimaryError: false };
  } catch (error: unknown) {
    return { hasPrimaryError: true, primaryError: error };
  }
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
  const registrars = _createInnerTeardownRegistrars({
    state,
    context,
    nativeOwnerId,
    scratchName,
    innerTeardowns,
  });
  setInFlightPhase(state, "dispatching");
  const outcome = await _invokeInnerCapturingPrimary({
    context,
    execOptions,
    provisioned: tracked.provisioned,
    onNativeTeardown: registrars.onNativeTeardown,
    onRelayTeardown: registrars.onRelayTeardown,
  });
  await _finalizeTrackedInnerStack({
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
