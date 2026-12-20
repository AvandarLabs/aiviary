import { join } from "node:path";
import type { Attempt, ReasonCode } from "../../evidence/schemas.ts";
import type { Slot } from "../../schedule/schedule.ts";
import {
  cleanupScratchConfirmingOwnership,
  setInFlightPhase,
  settleInFlightAsFault,
  settleSlotWithAttempt,
} from "../campaignState/campaignState.ts";
import { isExecutionInterrupted } from "../campaignState/evidencePersistenceHelpers.ts";
import type {
  BuildSharedSlotContextOptions,
  DispatchTierSlotOptions,
  ExecuteOneSlotOptions,
  ExecutePairsOptions,
  ExecutionState,
  InnerSlotExecContext,
  OuterSlotExecContext,
  SharedSlotExecContext,
} from "../campaignTypes.ts";
import { defaultRunInnerSlot } from "../innerSlot/innerSlot.ts";
import { defaultRunOuterSlot } from "../outerSlot.ts";
import type { SlotReservation } from "../recovery.ts";
import { runInnerNativeReport } from "./runInnerNativeReport.ts";
import {
  createAbortCheckedOllamaClient,
  prepareAndReserveSlot,
  prepareInnerScratchDirs,
  prepareScratchSubdirsAndCache,
} from "./slotSetupHelpers.ts";

/** Builds shared inner/outer slot execution context from current state. */
function _buildSharedSlotContext(
  options: Readonly<BuildSharedSlotContextOptions>,
): SharedSlotExecContext {
  const { state, slot, attemptGroup, actualOrder } = options;
  return {
    slot,
    campaignId: state.campaign.runId,
    configId: state.armConfigIds[slot.arm],
    attemptGroup,
    actualOrder,
    campaign: state.campaign,
    stagedCacheDir: state.stagedCacheDir,
    repoRoot: state.repoRoot,
    campaignLock: state.lock,
    upstream: state.upstream,
    ollamaClient: createAbortCheckedOllamaClient(state),
    previouslyWarm: state.previouslyWarm,
    dockerHost: state.dockerHost,
    uvPythonInstallDir: state.uvPythonInstallDir,
    toolPath: state.toolPath,
    signal: state.abortController.signal,
    registerTeardown: (teardown) => {
      state.activeTeardowns.add(teardown);
      return () => {
        if (!state.signalHandlingStarted) {
          state.activeTeardowns.delete(teardown);
        }
      };
    },
  };
}

/** Dispatches one inner slot using a scratch copy of smevals cache. */
async function _dispatchInnerTierSlot(
  options: Readonly<DispatchTierSlotOptions>,
  shared: Readonly<SharedSlotExecContext>,
): Promise<Attempt | undefined> {
  const { state, slot, scratchDir, execOptions } = options;
  if (isExecutionInterrupted(state)) {
    return undefined;
  }
  const { runsDir, containerWorkRoot, uvCacheDir } =
    await prepareInnerScratchDirs({ state, scratchDir });
  if (isExecutionInterrupted(state)) {
    return undefined;
  }
  const innerContext: InnerSlotExecContext = {
    ...shared,
    runsDir,
    containerWorkRoot,
    uvCacheDir,
  };
  let attempt: Attempt;
  if (execOptions.runInnerSlot !== undefined) {
    setInFlightPhase(state, "dispatching");
    attempt = await execOptions.runInnerSlot(innerContext);
  } else {
    attempt = await defaultRunInnerSlot(state, innerContext, execOptions);
  }
  if (isExecutionInterrupted(state)) {
    return undefined;
  }
  setInFlightPhase(state, "reporting");
  return runInnerNativeReport({
    state,
    slot,
    runsDir,
    uvCacheDir,
    attempt,
    execOptions,
  });
}

/** Dispatches one inner or outer slot inside an allocated scratch dir. */
async function _dispatchTierSlot(
  options: Readonly<DispatchTierSlotOptions>,
): Promise<Attempt | undefined> {
  const { state, slot, scratchDir, execOptions } = options;
  if (isExecutionInterrupted(state)) {
    return undefined;
  }
  const shared = _buildSharedSlotContext(options);
  if (slot.tier === "inner") {
    return _dispatchInnerTierSlot(options, shared);
  }
  const jobsDir = join(scratchDir, "jobs");
  const uvCacheDir = await prepareScratchSubdirsAndCache({
    state,
    scratchDir,
    subdirs: [jobsDir],
    cacheName: "harbor-cache",
  });
  if (isExecutionInterrupted(state)) {
    return undefined;
  }
  const outerContext: OuterSlotExecContext = {
    ...shared,
    jobsDir,
    taskDir: join(state.stagedCacheDir, "tasks", slot.task),
    verifierReplayBundleDir: join(state.stagedCacheDir, "verifier"),
    uvCacheDir,
  };
  if (execOptions.runOuterSlot !== undefined) {
    setInFlightPhase(state, "dispatching");
    return execOptions.runOuterSlot(outerContext);
  }
  return defaultRunOuterSlot(state, outerContext, execOptions);
}

/** Dispatches one reserved slot and settles it with a row or typed fault. */
async function _dispatchAndSettleReservedSlot(options: {
  state: ExecutionState;
  slot: Readonly<Slot>;
  scratchDir: string;
  attemptGroup: number;
  reservation: Readonly<SlotReservation>;
  previouslyReloaded: boolean;
  execOptions: Readonly<ExecutePairsOptions>;
}): Promise<Attempt | undefined> {
  const { state, slot, scratchDir, attemptGroup, reservation, execOptions } =
    options;
  try {
    const attempt = await _dispatchTierSlot({
      state,
      slot,
      scratchDir,
      attemptGroup,
      actualOrder: reservation.actualOrder,
      execOptions,
    });
    if (attempt === undefined || isExecutionInterrupted(state)) {
      return undefined;
    }
    const finalAttempt =
      options.previouslyReloaded && attempt.reloaded !== true
        ? { ...attempt, warmState: "reloaded" as const, reloaded: true }
        : attempt;
    await settleSlotWithAttempt(state, reservation, finalAttempt);
    return finalAttempt;
  } catch (error: unknown) {
    if (!isExecutionInterrupted(state)) {
      const faultCode: ReasonCode = state.teardownFailed
        ? "stop_unconfirmed"
        : "process_error";
      await settleInFlightAsFault({ state, faultCode });
    }
    throw error;
  }
}

/** Executes one reserved slot, settling and confirming scratch cleanup. */
export async function executeOneSlot(
  options: Readonly<ExecuteOneSlotOptions>,
): Promise<Attempt | undefined> {
  const { state, slot, attemptGroup, execOptions } = options;
  const prepared = await prepareAndReserveSlot({ state, slot, attemptGroup });
  if (prepared === undefined || isExecutionInterrupted(state)) {
    return undefined;
  }
  let primaryError: unknown;
  let hasPrimaryError = false;
  let settledAttempt: Attempt | undefined;
  try {
    settledAttempt = await _dispatchAndSettleReservedSlot({
      state,
      slot,
      scratchDir: prepared.scratchDir,
      attemptGroup,
      reservation: prepared.reservation,
      previouslyReloaded: prepared.previouslyReloaded,
      execOptions,
    });
  } catch (error: unknown) {
    primaryError = error;
    hasPrimaryError = true;
  }
  if (!state.teardownFailed && !isExecutionInterrupted(state)) {
    await cleanupScratchConfirmingOwnership({
      state,
      scratchDir: prepared.scratchDir,
      scratchOwnerId: prepared.scratchOwnerId,
      suppressThrow: hasPrimaryError,
    });
  }
  if (hasPrimaryError) {
    throw primaryError;
  }
  return settledAttempt;
}
