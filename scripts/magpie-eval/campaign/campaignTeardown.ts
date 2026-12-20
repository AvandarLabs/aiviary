import { basename } from "node:path";
import { buildReport } from "../report/report.ts";
import {
  cleanupScratchConfirmingOwnership,
  settleInFlightAsFault,
} from "./campaignState/campaignState.ts";
import {
  drainInFlightEvidenceWrites,
  persistPairMarkers,
} from "./campaignState/evidencePersistenceHelpers.ts";
import type { ExecutionState } from "./campaignTypes.ts";
import { assertMachineLockClearOrOwned } from "./recovery.ts";

/** Drains all registered teardown callbacks (including newly arrived ones). */
async function _drainAllActiveTeardowns(
  state: ExecutionState,
): Promise<boolean> {
  const teardowns = [...state.activeTeardowns];
  if (teardowns.length === 0) {
    return true;
  }
  const results = await Promise.allSettled(
    teardowns.map(async (teardown) => {
      await teardown();
      state.activeTeardowns.delete(teardown);
    }),
  );
  const allConfirmed = results.every((entry) => {
    return entry.status === "fulfilled";
  });
  if (!allConfirmed) {
    return false;
  }
  if (state.activeTeardowns.size > 0) {
    return _drainAllActiveTeardowns(state);
  }
  return true;
}

/** Marks active uncertain ownership records failed and persists them. */
async function _retainUncertainOwnershipFaults(
  state: ExecutionState,
): Promise<void> {
  state.ownershipRecords.forEach((record, id) => {
    if (record.teardownUncertain) {
      state.ownershipRecords.set(id, {
        ...record,
        status: "cleanup_failed",
        faultCode: "stop_unconfirmed",
      });
    }
  });
  await persistPairMarkers(state).catch(() => {});
}

/** Cleans remaining unfailed scratch dirs, removing records on confirmation. */
async function _cleanupRemainingActiveScratchDirs(
  state: ExecutionState,
): Promise<void> {
  const candidates = [...state.activeScratchDirs].filter((dir) => {
    return !state.failedScratchDirs.has(dir);
  });
  await Promise.all(
    candidates.map(async (scratchDir) => {
      const scratchOwnerId = `scratch-${basename(scratchDir)}`;
      await cleanupScratchConfirmingOwnership({
        state,
        scratchDir,
        scratchOwnerId,
        suppressThrow: true,
      });
    }),
  );
}

/** Publishes and caches the settled interruption summary inside the lock. */
async function _publishSignalSettledSummary(
  state: ExecutionState,
  teardownConfirmed: boolean,
): Promise<void> {
  if (
    state.signalSettledSummary !== undefined ||
    state.signalSettlementError !== undefined ||
    state.lockReleased
  ) {
    return;
  }
  try {
    const faultSummary = await settleInFlightAsFault({
      state,
      faultCode: teardownConfirmed ? "interrupted" : "stop_unconfirmed",
      additionalFaultCodes: teardownConfirmed ? undefined : ["interrupted"],
      allowDuringSignal: true,
    });
    if (faultSummary !== undefined) {
      state.signalSettledSummary = faultSummary;
      return;
    }
    const summary = buildReport({
      campaign: state.campaign,
      resources: state.resources,
      attempts: state.attempts,
      root: state.repoRoot,
    });
    await state.saveEvidence({
      out: state.canonicalOut,
      kind: "summary",
      value: summary,
    });
    state.signalSettledSummary = summary;
  } catch (error: unknown) {
    state.signalSettlementError = error;
  }
}

/** Stops active children, settles aborts, cleans scratch, releases lock. */
export async function runActiveTeardownsAndRelease(
  state: ExecutionState,
): Promise<void> {
  const allConfirmed = await _drainAllActiveTeardowns(state);
  const teardownConfirmed = allConfirmed && !state.teardownFailed;
  if (!teardownConfirmed) {
    state.teardownFailed = true;
    await _retainUncertainOwnershipFaults(state);
  }
  await drainInFlightEvidenceWrites(state);
  if (state.signalHandlingStarted) {
    await _publishSignalSettledSummary(state, teardownConfirmed);
  }
  if (!teardownConfirmed) {
    await state.pairMarkersWriteQueue;
    return;
  }
  state.ownershipRecords.forEach((record, id) => {
    if (record.teardownUncertain) {
      state.ownershipRecords.delete(id);
    }
  });
  await _cleanupRemainingActiveScratchDirs(state);
  await state.pairMarkersWriteQueue;
  if (state.lockReleased) {
    return;
  }
  try {
    await assertMachineLockClearOrOwned(state.lockPath, state.lock);
    await state.lock.release();
    state.lockReleased = true;
  } catch {
    // Do not unlink a lock file whose ownership was lost.
  }
}

/** Registers re-entrancy-latched signal handlers for ordered teardown. */
export function registerSignalCleanup(
  state: ExecutionState,
  onSignalExit?: (signal: NodeJS.Signals) => void,
): () => void {
  const signals: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const unregisterAll = (): void => {
    signals.forEach((signalName) => {
      process.off(signalName, onSignal);
    });
  };
  const onSignal = (signal: NodeJS.Signals): void => {
    if (state.signalHandlingStarted) {
      return;
    }
    state.signalHandlingStarted = true;
    state.halted = true;
    unregisterAll();
    state.abortController.abort(new Error(`Interrupted by ${signal}.`));
    const exitHandler =
      onSignalExit ??
      ((signalName: NodeJS.Signals) => {
        process.kill(process.pid, signalName);
      });
    state.signalCleanupPromise = runActiveTeardownsAndRelease(state).finally(
      () => {
        exitHandler(signal);
      },
    );
  };
  signals.forEach((signalName) => {
    process.on(signalName, onSignal);
  });
  return unregisterAll;
}

/** Awaits signal teardown if active, stops leftovers, and releases lock. */
export async function teardownExecutionState(
  state: ExecutionState,
): Promise<void> {
  if (state.signalCleanupPromise !== undefined) {
    await state.signalCleanupPromise;
    await state.pairMarkersWriteQueue;
    return;
  }
  if (state.teardownFailed || state.lockReleased) {
    await state.pairMarkersWriteQueue;
    return;
  }
  await runActiveTeardownsAndRelease(state);
}
