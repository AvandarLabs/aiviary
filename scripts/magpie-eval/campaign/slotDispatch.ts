import { mkdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { createOwnedScratch } from "../evidence/evidence.ts";
import type { Attempt, ReasonCode } from "../evidence/schemas.ts";
import { runNativeSmevalsReport } from "../inner/inner.ts";
import type { Slot } from "../schedule/schedule.ts";
import { cloneVerifiedUvCacheToScratch } from "../stage/stagedCache.ts";
import { ensureModelResidency } from "../supervisor/supervisor.ts";
import type {
  ModelResidencyResult,
  OllamaResidencyClient,
} from "../supervisor/supervisor.ts";
import {
  cleanupScratchConfirmingOwnership,
  isExecutionInterrupted,
  memoizeTeardown,
  persistPairMarkers,
  reserveSlotDurably,
  setInFlightPhase,
  settleInFlightAsFault,
  settleSlotWithAttempt,
  trackActiveScratchOwnership,
} from "./campaignState.ts";
import type {
  ActiveSlotTeardown,
  BuildSharedSlotContextOptions,
  DispatchTierSlotOptions,
  ExecuteOneSlotOptions,
  ExecutePairsOptions,
  ExecutionState,
  InnerReportContext,
  InnerSlotExecContext,
  OuterSlotExecContext,
  RunInnerNativeReportOptions,
  SharedSlotExecContext,
} from "./campaignTypes.ts";
import { defaultRunInnerSlot } from "./innerSlot.ts";
import { defaultRunOuterSlot } from "./outerSlot.ts";
import { assertMachineLockClearOrOwned } from "./recovery.ts";
import type { SlotReservation } from "./recovery.ts";

/** Marks an inner attempt faulted with safe report or cleanup reason codes. */
function _markInnerReportFault(
  attempt: Readonly<Attempt>,
  faultCodes: readonly ReasonCode[],
): Attempt {
  const invalidationReasons: ReasonCode[] = [
    ...new Set<ReasonCode>([...faultCodes, ...attempt.invalidationReasons]),
  ];
  const gradeReasons: ReasonCode[] = [
    ...new Set<ReasonCode>([
      ...faultCodes,
      ...attempt.grade.reasonCodes.filter((code) => {
        return code !== "ok";
      }),
    ]),
  ];
  return {
    ...attempt,
    valid: false,
    invalidationReasons,
    grade: {
      ...attempt.grade,
      verifierStatus: "error",
      outcome: "fault",
      timedPass: false,
      complete: false,
      reasonCodes: gradeReasons,
    },
  };
}

/** Default runner for native inner `smevals report` with teardown tracking. */
function _defaultRunInnerReport(
  context: Readonly<InnerReportContext>,
): Promise<unknown> {
  return runNativeSmevalsReport({
    evalDir: context.evalDir,
    runsDir: context.runsDir,
    uvCacheDir: context.uvCacheDir,
    uvPythonInstallDir: context.uvPythonInstallDir,
    dockerHost: context.dockerHost,
    toolPath: context.toolPath,
    signal: context.signal,
    onTeardownRegistered: (teardown) => {
      context.registerTeardown(teardown);
    },
  });
}

type InnerReportOwnershipMeta = {
  ownerId: string;
  slot: Readonly<Slot>;
  attemptGroup: number;
  actualOrder: number;
  scratchName: string;
};

/** Durably persists active native report ownership before child spawn. */
async function _persistActiveInnerReportOwnership(
  state: ExecutionState,
  meta: Readonly<InnerReportOwnershipMeta>,
): Promise<void> {
  state.ownershipRecords.set(meta.ownerId, {
    id: meta.ownerId,
    kind: "native_process",
    pairId: meta.slot.pairId,
    arm: meta.slot.arm,
    attemptGroup: meta.attemptGroup,
    actualOrder: meta.actualOrder,
    status: "active",
    scratchName: meta.scratchName,
    teardownUncertain: true,
  });
  try {
    await persistPairMarkers(state);
  } catch (error: unknown) {
    state.ownershipRecords.delete(meta.ownerId);
    throw error;
  }
}

type RegisteredReportTeardown = {
  teardown: ActiveSlotTeardown;
  unregister: () => void;
};

/** Settles report teardowns independently and reconciles report ownership. */
async function _settleInnerReportTeardowns(
  state: ExecutionState,
  registered: readonly RegisteredReportTeardown[],
  meta: Readonly<InnerReportOwnershipMeta>,
): Promise<boolean> {
  const settled = await Promise.allSettled(
    registered.map(async (entry) => {
      await entry.teardown();
      entry.unregister();
    }),
  );
  const hasRejection = settled.some((entry) => {
    return entry.status === "rejected";
  });
  if (!hasRejection) {
    if (state.ownershipRecords.delete(meta.ownerId)) {
      await persistPairMarkers(state).catch(() => {});
    }
    return true;
  }
  state.teardownFailed = true;
  state.halted = true;
  state.ownershipRecords.set(meta.ownerId, {
    id: meta.ownerId,
    kind: "native_process",
    pairId: meta.slot.pairId,
    arm: meta.slot.arm,
    attemptGroup: meta.attemptGroup,
    actualOrder: meta.actualOrder,
    status: "cleanup_failed",
    faultCode: "stop_unconfirmed",
    scratchName: meta.scratchName,
    teardownUncertain: true,
  });
  await persistPairMarkers(state).catch(() => {});
  return false;
}

/** Creates a teardown registrar bound to `state.activeTeardowns`. */
function _createInnerReportRegistrar(state: ExecutionState): {
  registered: RegisteredReportTeardown[];
  registerTeardown: (teardown: ActiveSlotTeardown) => () => void;
} {
  const registered: RegisteredReportTeardown[] = [];
  const registerTeardown = (teardown: ActiveSlotTeardown): (() => void) => {
    const memoized = memoizeTeardown(teardown);
    state.activeTeardowns.add(memoized);
    const unregister = (): void => {
      if (!state.signalHandlingStarted) {
        state.activeTeardowns.delete(memoized);
      }
    };
    registered.push({ teardown: memoized, unregister });
    return unregister;
  };
  return { registered, registerTeardown };
}

/** Resolves the final inner attempt from report and cleanup outcomes. */
function _resolveInnerReportAttempt(
  attempt: Readonly<Attempt>,
  cleanupConfirmed: boolean,
  reportFailed: boolean,
): Attempt {
  if (!cleanupConfirmed) {
    const codes: ReasonCode[] = reportFailed
      ? ["stop_unconfirmed", "grader_failed"]
      : ["stop_unconfirmed"];
    return _markInnerReportFault(attempt, codes);
  }
  return reportFailed
    ? _markInnerReportFault(attempt, ["grader_failed"])
    : { ...attempt };
}

/** Builds durable ownership metadata for an inner native report child. */
function _createInnerReportOwnerMeta(
  state: Readonly<ExecutionState>,
  slot: Readonly<Slot>,
  runsDir: string,
): InnerReportOwnershipMeta {
  const reservation = state.inFlightReservation?.reservation;
  const attemptGroup = reservation?.attemptGroup ?? 1;
  const actualOrder = reservation?.actualOrder ?? 1;
  return {
    ownerId: `inner-report-g${attemptGroup}-o${actualOrder}`,
    slot,
    attemptGroup,
    actualOrder,
    scratchName: basename(dirname(runsDir)),
  };
}

/** Removes an unspawned report ownership record if signal handling started. */
async function _clearUnspawnedInnerReportOwnership(
  state: ExecutionState,
  ownerId: string,
): Promise<void> {
  if (state.ownershipRecords.delete(ownerId)) {
    await persistPairMarkers(state).catch(() => {});
  }
}

/** Runs native inner smevals report with durable pre-spawn ownership. */
async function _runInnerNativeReport(
  options: Readonly<RunInnerNativeReportOptions>,
): Promise<Attempt> {
  const { state, uvCacheDir } = options;
  const ownerMeta = _createInnerReportOwnerMeta(
    state,
    options.slot,
    options.runsDir,
  );
  await _persistActiveInnerReportOwnership(state, ownerMeta);
  if (state.signalHandlingStarted) {
    await _clearUnspawnedInnerReportOwnership(state, ownerMeta.ownerId);
    return _markInnerReportFault(options.attempt, ["interrupted"]);
  }
  const { registered, registerTeardown } = _createInnerReportRegistrar(state);
  const reportFn = options.execOptions.runInnerReport ?? _defaultRunInnerReport;
  let reportFailed = false;
  try {
    await reportFn({
      evalDir: join(state.repoRoot, "evals", "magpie", "inner"),
      runsDir: options.runsDir,
      uvCacheDir,
      uvPythonInstallDir: state.uvPythonInstallDir,
      dockerHost: state.dockerHost,
      toolPath: state.toolPath,
      signal: state.abortController.signal,
      registerTeardown,
      slot: options.slot,
    });
  } catch {
    reportFailed = true;
  }
  const cleanupConfirmed = await _settleInnerReportTeardowns(
    state,
    registered,
    ownerMeta,
  );
  return _resolveInnerReportAttempt(
    options.attempt,
    cleanupConfirmed,
    reportFailed,
  );
}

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
    ollamaClient: _createAbortCheckedOllamaClient(state),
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

/** Keeps an in-flight setup step accounted for until lock teardown drains. */
async function _runWhileLockHeld<T>(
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

/** Wraps `ollamaClient` so cancellation stops lookups and drains warm-ups. */
function _createAbortCheckedOllamaClient(
  state: ExecutionState,
  onWarmupAdmitted?: (pending: Promise<void>) => void,
): OllamaResidencyClient {
  const runUnlessInterrupted = <T>(fn: () => Promise<T>): Promise<T> => {
    if (isExecutionInterrupted(state)) {
      return Promise.reject(
        new Error("Interrupted during model residency lookup."),
      );
    }
    return fn();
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
        const pending = _runWhileLockHeld(state, () => {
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
    client: _createAbortCheckedOllamaClient(state, (pending) => {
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

/** Creates scratch subdirs and clones uv cache, draining all on failure. */
async function _prepareScratchSubdirsAndCache(options: {
  state: ExecutionState;
  scratchDir: string;
  subdirs: readonly string[];
  cacheName: "smevals-cache" | "harbor-cache";
}): Promise<string> {
  return _runWhileLockHeld(options.state, async () => {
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

/** Prepares inner scratch subdirs and smevals uv cache under the lock. */
async function _prepareInnerScratchDirs(
  state: ExecutionState,
  scratchDir: string,
): Promise<{ runsDir: string; containerWorkRoot: string; uvCacheDir: string }> {
  const runsDir = join(scratchDir, "runs");
  const containerWorkRoot = join(scratchDir, "container");
  const uvCacheDir = await _prepareScratchSubdirsAndCache({
    state,
    scratchDir,
    subdirs: [runsDir, containerWorkRoot],
    cacheName: "smevals-cache",
  });
  return { runsDir, containerWorkRoot, uvCacheDir };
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
    await _prepareInnerScratchDirs(state, scratchDir);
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
  return _runInnerNativeReport({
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
  const uvCacheDir = await _prepareScratchSubdirsAndCache({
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
      await settleInFlightAsFault(state, faultCode);
    }
    throw error;
  }
}

type PreparedSlot = {
  scratchDir: string;
  scratchOwnerId: string;
  reservation: SlotReservation;
  previouslyReloaded: boolean;
};

/** Allocates a scratch dir and records its active ownership under lock. */
function _createTrackedSlotScratch(
  state: ExecutionState,
  slot: Readonly<Slot>,
  attemptGroup: number,
): Promise<{ scratchDir: string; scratchOwnerId: string }> {
  return _runWhileLockHeld(state, async () => {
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

/** Checks lock/residency, creates scratch, and durably reserves a slot. */
async function _prepareAndReserveSlot(
  state: ExecutionState,
  slot: Readonly<Slot>,
  attemptGroup: number,
): Promise<PreparedSlot | undefined> {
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
  const created = await _createTrackedSlotScratch(state, slot, attemptGroup);
  if (isExecutionInterrupted(state)) {
    return undefined;
  }
  const reservation = await _runWhileLockHeld(state, () => {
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

/** Executes one reserved slot, settling and confirming scratch cleanup. */
export async function executeOneSlot(
  options: Readonly<ExecuteOneSlotOptions>,
): Promise<Attempt | undefined> {
  const { state, slot, attemptGroup, execOptions } = options;
  const prepared = await _prepareAndReserveSlot(state, slot, attemptGroup);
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
