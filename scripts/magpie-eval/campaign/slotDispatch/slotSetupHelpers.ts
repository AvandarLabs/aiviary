import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createOwnedScratch } from "../../evidence/evidence.ts";
import type { Slot } from "../../schedule/schedule.ts";
import { cloneVerifiedUvCacheToScratch } from "../../stage/stagedCache.ts";
import { ensureModelResidency } from "../../supervisor/supervisor.ts";
import type {
  ModelResidencyResult,
  OllamaResidencyClient,
} from "../../supervisor/supervisor.ts";
import {
  reserveSlotDurably,
  trackActiveScratchOwnership,
} from "../campaignState/campaignState.ts";
import { isExecutionInterrupted } from "../campaignState/evidencePersistenceHelpers.ts";
import type { ActiveSlotTeardown, ExecutionState } from "../campaignTypes.ts";
import { assertMachineLockClearOrOwned } from "../recovery.ts";
import type { SlotReservation } from "../recovery.ts";

/** Scratch and reservation metadata returned by `prepareAndReserveSlot`. */
export type PreparedSlot = {
  scratchDir: string;
  scratchOwnerId: string;
  reservation: SlotReservation;
  previouslyReloaded: boolean;
};

/**
 * Keeps an in-flight setup step accounted for in `activeTeardowns` until lock
 * teardown drains. Used by `slotSetupHelpers` during residency and scratch
 * setup.
 *
 * @param state Live campaign execution state.
 * @param operation Async setup work that must finish before lock release.
 * @returns Resolved return value of `operation`.
 */
export async function runWhileLockHeld<T>(
  state: ExecutionState,
  operation: () => Promise<T>,
): Promise<T> {
  let resolveBarrier!: () => void;
  const settledBarrier = new Promise<void>((resolve) => {
    resolveBarrier = resolve;
  });
  const waitForSettle: ActiveSlotTeardown = () => {
    return settledBarrier;
  };
  state.activeTeardowns.add(waitForSettle);
  try {
    return await operation();
  } finally {
    resolveBarrier();
    if (!state.signalHandlingStarted) {
      state.activeTeardowns.delete(waitForSettle);
    }
  }
}

/**
 * Wraps `state.ollamaClient` so cancellation stops lookups and drains admitted
 * warm-ups before lock release. Used by `slotDispatch` and residency checks.
 *
 * @param state Live campaign execution state.
 * @param onWarmupAdmitted Optional hook notified when a warm-up starts.
 * @returns Abort-aware `OllamaResidencyClient`.
 */
export function createAbortCheckedOllamaClient(
  state: ExecutionState,
  onWarmupAdmitted?: (pending: Promise<void>) => void,
): OllamaResidencyClient {
  const runUnlessInterrupted = <T>(operation: () => Promise<T>): Promise<T> => {
    if (isExecutionInterrupted(state)) {
      return Promise.reject(
        new Error("Interrupted during model residency lookup."),
      );
    }
    return operation();
  };
  return {
    listTags: () => {
      return runUnlessInterrupted(() => {
        return state.ollamaClient.listTags();
      });
    },
    listRunning: () => {
      return runUnlessInterrupted(() => {
        return state.ollamaClient.listRunning();
      });
    },
    warmModel: (signal?: AbortSignal) => {
      return runUnlessInterrupted(() => {
        const effectiveSignal =
          signal === undefined || signal === state.abortController.signal
            ? state.abortController.signal
            : AbortSignal.any([state.abortController.signal, signal]);
        const pending = runWhileLockHeld(state, () => {
          return state.ollamaClient.warmModel(effectiveSignal);
        });
        onWarmupAdmitted?.(pending);
        return pending;
      });
    },
  };
}

/** Creates a cancelable promise that resolves when `signal` aborts. */
function _createAbortWaiter(signal: AbortSignal): {
  promise: Promise<undefined>;
  cleanup: () => void;
} {
  let onAbort: (() => void) | undefined;
  const promise = new Promise<undefined>((resolveAbort) => {
    if (signal.aborted) {
      resolveAbort(undefined);
      return;
    }
    onAbort = () => {
      resolveAbort(undefined);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return {
    promise,
    cleanup: () => {
      if (onAbort !== undefined) {
        signal.removeEventListener("abort", onAbort);
      }
    },
  };
}

/** Runs model residency lookup, draining any admitted warm-up on abort. */
async function _awaitResidencyOrAbort(
  state: ExecutionState,
): Promise<ModelResidencyResult | undefined> {
  if (isExecutionInterrupted(state)) {
    return undefined;
  }
  let activeWarmup: Promise<void> | undefined;
  const residencyPromise = ensureModelResidency({
    client: createAbortCheckedOllamaClient(state, (pending) => {
      activeWarmup = pending;
    }),
    previouslyWarm: state.previouslyWarm,
    expectedModelDigest: state.campaign.digests.model,
    expectedActiveContext: state.campaign.configuredContext,
  });
  residencyPromise.catch(() => {});
  const abortWaiter = _createAbortWaiter(state.abortController.signal);
  try {
    const result = await Promise.race([residencyPromise, abortWaiter.promise]);
    if (isExecutionInterrupted(state)) {
      await activeWarmup?.catch(() => {});
      return undefined;
    }
    return result;
  } catch (error: unknown) {
    if (isExecutionInterrupted(state)) {
      await activeWarmup?.catch(() => {});
      return undefined;
    }
    throw error;
  } finally {
    abortWaiter.cleanup();
  }
}

/**
 * Creates scratch subdirectories and clones the verified offline uv cache
 * while keeping teardown barriers active. Called by `slotDispatch`.
 *
 * @param options Execution state, scratch root, subdirs, and cache name.
 * @returns Path to the cloned per-slot uv cache directory.
 */
export async function prepareScratchSubdirsAndCache(options: {
  state: ExecutionState;
  scratchDir: string;
  subdirs: readonly string[];
  cacheName: "smevals-cache" | "harbor-cache";
}): Promise<string> {
  return runWhileLockHeld(options.state, async () => {
    const dirOperations = options.subdirs.map(async (subdir) => {
      await mkdir(subdir, { mode: 0o700 });
    });
    const cacheOperation = (async () => {
      return cloneVerifiedUvCacheToScratch({
        stagedCacheDir: options.state.stagedCacheDir,
        cacheName: options.cacheName,
        scratchDir: options.scratchDir,
      });
    })();
    const [dirResults, cacheResult] = await Promise.all([
      Promise.allSettled(dirOperations),
      cacheOperation.then(
        (value) => {
          return { status: "fulfilled" as const, value };
        },
        (reason: unknown) => {
          return { status: "rejected" as const, reason };
        },
      ),
    ]);
    const firstDirFailure = dirResults.find((entry) => {
      return entry.status === "rejected";
    });
    if (firstDirFailure !== undefined) {
      throw firstDirFailure.reason;
    }
    if (cacheResult.status === "rejected") {
      throw cacheResult.reason;
    }
    return cacheResult.value;
  });
}

/**
 * Prepares inner scratch subdirs (`runs`, `container`) and clones the
 * `smevals-cache` directory under the lock. Called by `slotDispatch`.
 *
 * @param options Execution state and allocated per-slot scratch directory.
 * @returns Paths for `runsDir`, `containerWorkRoot`, and `uvCacheDir`.
 */
export async function prepareInnerScratchDirs(
  options: Readonly<{ state: ExecutionState; scratchDir: string }>,
): Promise<{ runsDir: string; containerWorkRoot: string; uvCacheDir: string }> {
  const runsDir = join(options.scratchDir, "runs");
  const containerWorkRoot = join(options.scratchDir, "container");
  const uvCacheDir = await prepareScratchSubdirsAndCache({
    state: options.state,
    scratchDir: options.scratchDir,
    subdirs: [runsDir, containerWorkRoot],
    cacheName: "smevals-cache",
  });
  return { runsDir, containerWorkRoot, uvCacheDir };
}

/** Allocates a scratch dir and records its active ownership under lock. */
function _createTrackedSlotScratch(
  options: Readonly<{
    state: ExecutionState;
    slot: Readonly<Slot>;
    attemptGroup: number;
  }>,
): Promise<{ scratchDir: string; scratchOwnerId: string }> {
  const { state, slot, attemptGroup } = options;
  return runWhileLockHeld(state, async () => {
    const scratchDir = await createOwnedScratch({
      parentDir: join(state.runtimeDir, "scratch"),
      runId: state.campaign.runId,
      out: state.canonicalOut,
    });
    const scratchOwnerId = trackActiveScratchOwnership({
      state,
      scratchDir,
      slot,
      attemptGroup,
      actualOrder: state.nextActualOrder,
    });
    return { scratchDir, scratchOwnerId };
  });
}

/**
 * Verifies lock ownership and model residency, allocates tracked scratch, and
 * durably reserves the slot before dispatch. Called by `executeOneSlot`.
 *
 * @param options Execution state, scheduled slot, and pair attempt group.
 * @returns Prepared scratch/reservation data, or `undefined` if interrupted.
 */
export async function prepareAndReserveSlot(
  options: Readonly<{
    state: ExecutionState;
    slot: Readonly<Slot>;
    attemptGroup: number;
  }>,
): Promise<PreparedSlot | undefined> {
  const { state, slot, attemptGroup } = options;
  if (isExecutionInterrupted(state)) {
    return undefined;
  }
  try {
    await assertMachineLockClearOrOwned(state.lockPath, state.lock);
  } catch (error: unknown) {
    if (isExecutionInterrupted(state)) {
      return undefined;
    }
    throw error;
  }
  const preResidency = await _awaitResidencyOrAbort(state);
  if (preResidency === undefined || isExecutionInterrupted(state)) {
    return undefined;
  }
  state.previouslyWarm = true;
  const created = await _createTrackedSlotScratch({
    state,
    slot,
    attemptGroup,
  });
  if (isExecutionInterrupted(state)) {
    return undefined;
  }
  const reservation = await runWhileLockHeld(state, () => {
    return reserveSlotDurably(state, slot, attemptGroup, {
      warmState: preResidency.warmState,
      reloaded: preResidency.reloaded,
    });
  });
  if (reservation === undefined || isExecutionInterrupted(state)) {
    return undefined;
  }
  return {
    scratchDir: created.scratchDir,
    scratchOwnerId: created.scratchOwnerId,
    reservation,
    previouslyReloaded: preResidency.reloaded,
  };
}
