import type { Attempt } from "../../evidence/schemas.ts";
import { runInner } from "../../inner/inner.ts";
import { createBoundaryFaultError } from "../../supervisor/cgroup.ts";
import { memoizeTeardown } from "../campaignState/campaignState.ts";
import { persistPairMarkers } from "../campaignState/evidencePersistenceHelpers.ts";
import type {
  ActiveSlotTeardown,
  ExecutePairsOptions,
  ExecutionState,
  InnerSlotExecContext,
  TrackedInnerStack,
} from "../campaignTypes.ts";
import type { ProvisionedInnerContainer } from "../innerContainer.ts";
import { buildDefaultRunInnerOptions } from "../innerSlotOptions.ts";

/** One registered inner teardown callback paired with its unregister fn. */
export type RegisteredInnerTeardown = {
  teardown: ActiveSlotTeardown;
  unregister: () => void;
};

type SettleInnerNativeTeardownsOptions = {
  state: ExecutionState;
  context: Readonly<InnerSlotExecContext>;
  nativeOwnerId: string;
  scratchName: string;
  innerTeardowns: readonly RegisteredInnerTeardown[];
};

type CreateInnerTeardownRegistrarsOptions = {
  state: ExecutionState;
  context: Readonly<InnerSlotExecContext>;
  nativeOwnerId: string;
  scratchName: string;
  innerTeardowns: RegisteredInnerTeardown[];
};

type InvokeInnerCapturingPrimaryOptions = {
  context: Readonly<InnerSlotExecContext>;
  execOptions: Readonly<ExecutePairsOptions>;
  provisioned: Readonly<ProvisionedInnerContainer>;
  onNativeTeardown: (teardown: ActiveSlotTeardown) => Promise<void>;
  onRelayTeardown: (teardown: ActiveSlotTeardown) => void;
};

type FinalizeTrackedInnerStackOptions = {
  state: ExecutionState;
  context: Readonly<InnerSlotExecContext>;
  tracked: Readonly<TrackedInnerStack>;
  nativeOwnerId: string;
  scratchName: string;
  innerTeardowns: readonly RegisteredInnerTeardown[];
  hasPrimaryError: boolean;
  primaryError: unknown;
};

/** Marks a Compose ownership record failed and halts dispatch. */
export async function markComposeOwnershipFailed(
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
  await persistPairMarkers(state).catch(() => {});
}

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
  await persistPairMarkers(state).catch(() => {});
}

/** Confirms inner native/relay teardowns independently before unregistering. */
async function _settleInnerNativeTeardowns(
  options: Readonly<SettleInnerNativeTeardownsOptions>,
): Promise<boolean> {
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
    await persistPairMarkers(options.state).catch(() => {});
  }
  return true;
}

/**
 * Confirms Compose and inner native teardowns independently, retaining failed
 * ownership records and throwing on primary or teardown failure. Called by
 * `defaultRunInnerSlot`.
 *
 * @param options Execution state, tracked stack, native teardown list, error.
 */
export async function finalizeTrackedInnerStack(
  options: Readonly<FinalizeTrackedInnerStackOptions>,
): Promise<void> {
  const { state, tracked, hasPrimaryError, primaryError } = options;
  let composeFailed = false;
  try {
    await tracked.cleanupOnce();
    tracked.unregisterStack();
    state.ownershipRecords.delete(tracked.composeOwnerId);
    await persistPairMarkers(state).catch(() => {});
  } catch {
    composeFailed = true;
    await markComposeOwnershipFailed(state, tracked.composeOwnerId);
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

/**
 * Creates native and relay teardown registration callbacks for an inner slot
 * attempt. Called by `defaultRunInnerSlot`.
 *
 * @param options Execution state, inner context, owner ID, and teardown sink.
 * @returns Callbacks wiring relay and native teardowns with ownership markers.
 */
export function createInnerTeardownRegistrars(
  options: Readonly<CreateInnerTeardownRegistrarsOptions>,
): {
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
    await persistPairMarkers(state);
  };
  return { onNativeTeardown, onRelayTeardown };
}

/**
 * Invokes `runInner` and captures any primary rejection so stack and native
 * teardowns always settle before rethrowing. Called by `defaultRunInnerSlot`.
 *
 * @param options Inner context, exec options, provisioned stack, and hooks.
 * @returns Captured `Attempt` or primary error metadata.
 */
export async function invokeInnerCapturingPrimary(
  options: Readonly<InvokeInnerCapturingPrimaryOptions>,
): Promise<{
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
