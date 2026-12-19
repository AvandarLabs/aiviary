import { mkdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Arm } from "../barePi/barePi.ts";
import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";
import { createPinnedOllamaClient } from "../calibration/l2Controls.ts";
import {
  cloneVerifiedUvCacheToScratch,
  verifyPrivateSiblingStagedCache,
} from "../cli/stagedCache.ts";
import {
  cleanupOwnedScratch,
  createOwnedScratch,
  readEvidence,
  saveEvidence,
} from "../evidence/evidence.ts";
import type {
  Attempt,
  Campaign,
  ObservedExecutionPhase,
  ReasonCode,
  Resource,
} from "../evidence/schemas.ts";
import { runInner, runNativeSmevalsReport } from "../inner/inner.ts";
import type { RunInnerOptions, SmevalsReportCounts } from "../inner/inner.ts";
import { runOuter } from "../outer/outer.ts";
import type { OuterTeardownMetadata, RunOuterOptions } from "../outer/outer.ts";
import {
  isCompleteMeasuredRow,
  normalizePairRows,
} from "../report/bootstrap.ts";
import { buildReport } from "../report/report.ts";
import type { Summary } from "../report/report.ts";
import { buildSchedule, loadScheduleManifest } from "../schedule/schedule.ts";
import type { SchedulePair, Slot } from "../schedule/schedule.ts";
import { createBoundaryFaultError } from "../supervisor/cgroup.ts";
import {
  acquireMachineLock,
  DEFAULT_MACHINE_LOCK_PATH,
  ensureModelResidency,
} from "../supervisor/supervisor.ts";
import type {
  MachineLockHandle,
  OllamaResidencyClient,
} from "../supervisor/supervisor.ts";
import { provisionInnerContainer } from "./innerContainer.ts";
import type {
  ProvisionedInnerContainer,
  ProvisionInnerContainerOptions,
} from "./innerContainer.ts";
import {
  assertMachineLockClearOrOwned,
  buildFaultAttemptFromReservation,
  extractSafeAttemptFaults,
  hasActualHarborVerifierExecution,
  inspectAndRecoverCampaign,
  resolveExpectedArmConfigs,
  resolveKnownTaskMetadata,
  SMOKE_INNER_PAIR_ID,
  SMOKE_OUTER_PAIR_ID,
  writePairMarkersAtomic,
} from "./recovery.ts";
import type {
  KnownTaskMetadata,
  ObservedResidencyInfo,
  OwnershipRecord,
  PairMarkersFile,
  RecoverySnapshot,
  SlotReservation,
} from "./recovery.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const DEFAULT_LOCK_PATH = DEFAULT_MACHINE_LOCK_PATH;
const DEFAULT_UPSTREAM_URL = new URL("http://127.0.0.1:11434");
const MAX_INNER_PORT_RETRY_ATTEMPTS = 3;

/** Teardown callback registered while a container stack or child is active. */
export type ActiveSlotTeardown = () => Promise<void>;

type SharedSlotExecContext = {
  slot: Readonly<Slot>;
  campaignId: string;
  configId: string;
  attemptGroup: number;
  actualOrder: number;
  campaign: Readonly<Campaign>;
  stagedCacheDir: string;
  repoRoot: string;
  campaignLock: MachineLockHandle;
  upstream: URL;
  ollamaClient: Readonly<OllamaResidencyClient>;
  previouslyWarm: boolean;
  dockerHost?: string;
  uvPythonInstallDir?: string;
  toolPath?: string;
  signal: AbortSignal;
  registerTeardown: (teardown: ActiveSlotTeardown) => () => void;
};

/** Context supplied to an inner slot executor callback. */
export type InnerSlotExecContext = SharedSlotExecContext & {
  runsDir: string;
  containerWorkRoot: string;
  uvCacheDir: string;
};

/** Context supplied to an outer slot executor callback. */
export type OuterSlotExecContext = SharedSlotExecContext & {
  jobsDir: string;
  taskDir: string;
  verifierReplayBundleDir: string;
  uvCacheDir: string;
};

/** Context supplied to a native inner report callback before cleanup. */
export type InnerReportContext = {
  evalDir: string;
  runsDir: string;
  uvCacheDir: string;
  uvPythonInstallDir?: string;
  dockerHost?: string;
  toolPath?: string;
  signal: AbortSignal;
  registerTeardown: (teardown: ActiveSlotTeardown) => () => void;
  slot: Readonly<Slot>;
};

/** Options accepted by `executePairs`. */
export type ExecutePairsOptions = {
  out: string;
  phase: "smoke" | "run";
  repoRoot?: string;
  lockPath?: string;
  upstream?: URL;
  ollamaClient?: Readonly<OllamaResidencyClient>;
  stagedCacheDir?: string;
  dockerHost?: string;
  uvPythonInstallDir?: string;
  toolPath?: string;
  provisionInnerContainer?: (
    options: Readonly<ProvisionInnerContainerOptions>,
  ) => Promise<ProvisionedInnerContainer>;
  invokeRunInner?: (options: Readonly<RunInnerOptions>) => Promise<Attempt>;
  invokeRunOuter?: (options: Readonly<RunOuterOptions>) => Promise<Attempt>;
  runInnerSlot?: (ctx: Readonly<InnerSlotExecContext>) => Promise<Attempt>;
  runOuterSlot?: (ctx: Readonly<OuterSlotExecContext>) => Promise<Attempt>;
  runInnerReport?: (
    ctx: Readonly<InnerReportContext>,
  ) => Promise<SmevalsReportCounts>;
  afterSlotPersisted?: (attempt: Readonly<Attempt>) => void | Promise<void>;
  onPairCommitted?: (pairId: string) => void | Promise<void>;
  verifyRepoBaseline?: (root: string) => Promise<{ commonId: string }>;
  cleanupOwnedScratch?: typeof cleanupOwnedScratch;
  onSignalExit?: (signal: NodeJS.Signals) => void;
};

type InFlightSlotReservation = {
  reservation: SlotReservation;
  slot: Slot;
  settled: boolean;
  taskMetadata?: KnownTaskMetadata;
  lastObservedPhase: ObservedExecutionPhase;
  observedResidency?: ObservedResidencyInfo;
};

type ExecutionState = {
  campaign: Campaign;
  resources: Resource[];
  attempts: Attempt[];
  completedPairGroups: Map<string, number>;
  completedRowsByPair: Map<string, Attempt[]>;
  invalidGroupsByPair: Map<string, number[]>;
  slotReservations: SlotReservation[];
  ownershipRecords: Map<string, OwnershipRecord>;
  inFlightReservation?: InFlightSlotReservation;
  armConfigIds: Record<Arm, string>;
  slotsByKey: Map<string, Slot>;
  runtimeDir: string;
  canonicalOut: string;
  stagedCacheDir: string;
  repoRoot: string;
  lockPath: string;
  lock: MachineLockHandle;
  upstream: URL;
  ollamaClient: Readonly<OllamaResidencyClient>;
  cleanupScratch: typeof cleanupOwnedScratch;
  dockerHost?: string;
  uvPythonInstallDir?: string;
  toolPath?: string;
  activeScratchDirs: Set<string>;
  failedScratchDirs: Set<string>;
  activeTeardowns: Set<ActiveSlotTeardown>;
  abortController: AbortController;
  signalHandlingStarted: boolean;
  teardownFailed: boolean;
  lockReleased: boolean;
  signalCleanupPromise?: Promise<void>;
  previouslyWarm: boolean;
  nextActualOrder: number;
  halted: boolean;
};

type RunInnerNativeReportOptions = {
  state: Readonly<ExecutionState>;
  slot: Readonly<Slot>;
  runsDir: string;
  uvCacheDir: string;
  attempt: Readonly<Attempt>;
  execOptions: Readonly<ExecutePairsOptions>;
};

type BuildSharedSlotContextOptions = {
  state: ExecutionState;
  slot: Readonly<Slot>;
  attemptGroup: number;
  actualOrder: number;
};

type DispatchTierSlotOptions = {
  state: ExecutionState;
  slot: Readonly<Slot>;
  scratchDir: string;
  attemptGroup: number;
  actualOrder: number;
  execOptions: Readonly<ExecutePairsOptions>;
};

type ExecuteOneSlotOptions = {
  state: ExecutionState;
  slot: Readonly<Slot>;
  attemptGroup: number;
  execOptions: Readonly<ExecutePairsOptions>;
};

type CommitValidatedPairOptions = {
  state: ExecutionState;
  pair: Readonly<SchedulePair>;
  attemptGroup: number;
  pairRows: readonly Attempt[];
  execOptions: Readonly<ExecutePairsOptions>;
};

type RunAndPersistPairArmOptions = {
  state: ExecutionState;
  pair: Readonly<SchedulePair>;
  arm: Arm;
  attemptGroup: number;
  pairRows: Attempt[];
  execOptions: Readonly<ExecutePairsOptions>;
};

type CreateExecutionStateInput = {
  snapshot: Readonly<RecoverySnapshot>;
  armConfigIds: Record<Arm, string>;
  slots: readonly Slot[];
  stagedCacheDir: string;
  upstream: URL;
  ollamaClient: Readonly<OllamaResidencyClient>;
  repoRoot: string;
  lockPath: string;
  lock: MachineLockHandle;
  execOptions: Readonly<ExecutePairsOptions>;
};

/** Extracts unique required arm A and arm B config IDs from `resources`. */
function _requireCalibratedArmConfigs(
  campaign: Readonly<Campaign>,
  resources: readonly Resource[],
): Record<Arm, string> {
  if (campaign.gates.L1 !== "passed") {
    throw new Error(
      "Missing gate L1 (stage); run `pnpm magpie-eval stage --inputs <dir> --out <dir>` first.",
    );
  }
  if (
    campaign.gates.L2 !== "passed" ||
    typeof campaign.calibrationId !== "string" ||
    campaign.activeContext !== 131072
  ) {
    throw new Error(
      "Missing gate L2 (calibrate); run `pnpm magpie-eval calibrate --out <dir>` first.",
    );
  }
  const resolved = resolveExpectedArmConfigs(resources);
  const bareConfigId = resolved["bare-pi"];
  const legacyConfigId = resolved["magpie-legacy"];
  if (bareConfigId === undefined || legacyConfigId === undefined) {
    throw new Error(
      "Missing calibrated arm resources; repeat `pnpm magpie-eval calibrate --out <dir>`.",
    );
  }
  return { "bare-pi": bareConfigId, "magpie-legacy": legacyConfigId };
}

/** Checks that both L3 smoke pairs passed before allowing `phase: "run"`. */
function _assertSmokeGatesPassed(state: Readonly<ExecutionState>): void {
  const innerOk = state.completedPairGroups.has(SMOKE_INNER_PAIR_ID);
  const outerRows = state.completedRowsByPair.get(SMOKE_OUTER_PAIR_ID) ?? [];
  const outerOk =
    state.completedPairGroups.has(SMOKE_OUTER_PAIR_ID) &&
    hasActualHarborVerifierExecution(outerRows);
  if (state.campaign.gates.L3 !== "passed" || !innerOk || !outerOk) {
    throw new Error(
      "Missing gate L3 (smoke): both inner and outer smoke pairs with verified Harbor execution must pass before `run`. Run `pnpm magpie-eval smoke --out <dir>`.",
    );
  }
}

/** Builds a `PairMarkersFile` payload from current execution state. */
function _buildPairMarkersFromState(
  state: Readonly<ExecutionState>,
): PairMarkersFile {
  const completedPairs: PairMarkersFile["completedPairs"] = {};
  state.completedPairGroups.forEach((attemptGroup, pairId) => {
    const rows = state.completedRowsByPair.get(pairId) ?? [];
    const ordered = [...rows].sort((left, right) => {
      return left.slot.arm.localeCompare(right.slot.arm);
    });
    completedPairs[pairId] = {
      attemptGroup,
      pairSha256: sha256Hex(canonicalizeJson(ordered)),
    };
  });
  return {
    schemaVersion: 1,
    runId: state.campaign.runId,
    completedPairs,
    invalidGroups: Object.fromEntries(state.invalidGroupsByPair.entries()),
    ...(state.slotReservations.length > 0
      ? { slotReservations: [...state.slotReservations] }
      : {}),
    ...(state.ownershipRecords.size > 0
      ? { ownershipRecords: [...state.ownershipRecords.values()] }
      : {}),
  };
}

/** Computes next attemptGroup strictly above any prior attempt or reservation. */
function _nextAttemptGroupForPair(
  state: Readonly<ExecutionState>,
  pairId: string,
): number {
  const maxAttempt = state.attempts.reduce((maxVal, row) => {
    return row.slot.pairId === pairId
      ? Math.max(maxVal, row.attemptGroup)
      : maxVal;
  }, 0);
  const maxReserved = state.slotReservations.reduce((maxVal, res) => {
    return res.pairId === pairId ? Math.max(maxVal, res.attemptGroup) : maxVal;
  }, 0);
  const maxInvalid = (state.invalidGroupsByPair.get(pairId) ?? []).reduce(
    (maxVal, group) => {
      return Math.max(maxVal, group);
    },
    0,
  );
  return Math.max(maxAttempt, maxReserved, maxInvalid) + 1;
}

/** Returns true if `error` or its cause chain indicates TCP `EADDRINUSE`. */
function _isAddrInUseError(error: unknown, depth = 0): boolean {
  if (depth > 4 || typeof error !== "object" || error === null) {
    return false;
  }
  const code = "code" in error ? (error as { code?: unknown }).code : undefined;
  if (code === "EADDRINUSE") {
    return true;
  }
  if (error instanceof Error && error.message.includes("EADDRINUSE")) {
    return true;
  }
  if ("cause" in error) {
    return _isAddrInUseError((error as { cause?: unknown }).cause, depth + 1);
  }
  return false;
}

/** Builds `RunInnerOptions.slotOptions` from a provisioned inner stack. */
function _buildDefaultInnerSlotOptions(
  ctx: Readonly<InnerSlotExecContext>,
  provisioned: Readonly<ProvisionedInnerContainer>,
  onTeardown: (teardown: ActiveSlotTeardown) => void,
): NonNullable<RunInnerOptions["slotOptions"]> {
  return {
    campaignLock: ctx.campaignLock,
    upstream: ctx.upstream,
    ollamaClient: ctx.ollamaClient,
    expectedModelDigest: ctx.campaign.digests.model,
    expectedActiveContext: ctx.campaign.configuredContext,
    previouslyWarm: ctx.previouslyWarm,
    expectedImageDigest: ctx.campaign.digests.innerImage,
    signal: ctx.signal,
    relayListenHost: "0.0.0.0",
    relayListenPort: provisioned.relayPort,
    relayAuthToken: provisioned.relayAuthToken,
    isolationProfile: "inner",
    onRelayReady: (relay) => {
      onTeardown(() => {
        return relay.close();
      });
    },
  };
}

/** Builds `RunInnerOptions` from a provisioned inner stack and slot context. */
function _buildDefaultRunInnerOptions(
  ctx: Readonly<InnerSlotExecContext>,
  provisioned: Readonly<ProvisionedInnerContainer>,
  onTeardown: (teardown: ActiveSlotTeardown) => void,
): RunInnerOptions {
  return {
    slot: ctx.slot,
    runs: ctx.runsDir,
    campaignId: ctx.campaignId,
    configId: ctx.configId,
    attemptGroup: ctx.attemptGroup,
    actualOrder: ctx.actualOrder,
    repoRoot: ctx.repoRoot,
    uvCacheDir: ctx.uvCacheDir,
    uvPythonInstallDir: ctx.uvPythonInstallDir,
    dockerHost: ctx.dockerHost,
    toolPath: ctx.toolPath,
    graderImageDigest: ctx.campaign.digests.innerImage,
    stagedNode: join(ctx.stagedCacheDir, "runtime", "bin"),
    containerId: provisioned.containerId,
    containerWorkDir: provisioned.containerWorkDir,
    syncFixtureToContainer: provisioned.syncFixtureToContainer,
    signal: ctx.signal,
    onTeardownRegistered: onTeardown,
    slotOptions: _buildDefaultInnerSlotOptions(ctx, provisioned, onTeardown),
    autoRecoverMissingGrade: true,
  };
}

/** Wraps a teardown callback so concurrent or repeat calls share one run. */
function _memoizeTeardown(teardown: ActiveSlotTeardown): ActiveSlotTeardown {
  let pending: Promise<void> | undefined;
  return () => {
    if (pending === undefined) {
      pending = teardown();
    }
    return pending;
  };
}

/** Marks a Compose ownership record failed and halts dispatch with uncertain teardown. */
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
    _buildPairMarkersFromState(state),
  ).catch(() => {});
}

/** Invokes all collected teardown unregisters safely. */
function _releaseTeardownUnregisters(
  unregisters: ReadonlyArray<() => void>,
): void {
  unregisters.forEach((unregister) => {
    unregister();
  });
}

type TrackedInnerStack = {
  provisioned: ProvisionedInnerContainer;
  cleanupOnce: ActiveSlotTeardown;
  composeOwnerId: string;
  unregisterStack: () => void;
};

/** Records the latest observed execution phase on the active slot reservation. */
function _setInFlightPhase(
  state: ExecutionState,
  phase: ObservedExecutionPhase,
): void {
  if (state.inFlightReservation !== undefined) {
    state.inFlightReservation.lastObservedPhase = phase;
  }
}

/** Handles a failed `provisionInnerContainer` call without dropping unconfirmed teardowns. */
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
      _buildPairMarkersFromState(state),
    ).catch(() => {});
  } catch {
    await _markComposeOwnershipFailed(state, composeOwnerId);
  }
}

/** Records active inner Compose ownership metadata in `state.ownershipRecords`. */
function _recordActiveComposeOwnership(options: {
  state: ExecutionState;
  composeOwnerId: string;
  ctx: Readonly<InnerSlotExecContext>;
  scratchName: string;
  composeProject?: string;
  containerId?: string;
}): void {
  options.state.ownershipRecords.set(options.composeOwnerId, {
    id: options.composeOwnerId,
    kind: "compose_stack",
    pairId: options.ctx.slot.pairId,
    arm: options.ctx.slot.arm,
    attemptGroup: options.ctx.attemptGroup,
    actualOrder: options.ctx.actualOrder,
    status: "active",
    scratchName: options.scratchName,
    composeProject: options.composeProject,
    containerId: options.containerId,
    teardownUncertain: true,
  });
}

type InvokeInnerProvisionOptions = {
  state: ExecutionState;
  ctx: Readonly<InnerSlotExecContext>;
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

/** Persists active inner Compose ownership and returns its unregister handle. */
async function _registerActiveInnerStackTeardown(options: {
  state: ExecutionState;
  ctx: Readonly<InnerSlotExecContext>;
  composeOwnerId: string;
  scratchName: string;
  teardown: ActiveSlotTeardown;
  projectName?: string;
}): Promise<{ memoized: ActiveSlotTeardown; unregister: () => void }> {
  const memoized = _memoizeTeardown(options.teardown);
  const unregister = options.ctx.registerTeardown(memoized);
  _recordActiveComposeOwnership({
    state: options.state,
    composeOwnerId: options.composeOwnerId,
    ctx: options.ctx,
    scratchName: options.scratchName,
    composeProject: options.projectName,
  });
  await writePairMarkersAtomic(
    options.state.runtimeDir,
    _buildPairMarkersFromState(options.state),
  );
  return { memoized, unregister };
}

/** Invokes `provisionInnerContainer` while registering Compose ownership before side effects. */
async function _invokeInnerProvisionWithTracking(
  options: Readonly<InvokeInnerProvisionOptions>,
): Promise<InnerProvisionResult> {
  const { state, ctx, execOptions, workRoot, scratchName, composeOwnerId } =
    options;
  const provision =
    execOptions.provisionInnerContainer ?? provisionInnerContainer;
  let registeredStackTeardown: ActiveSlotTeardown | undefined;
  let unregisterStack: (() => void) | undefined;
  _setInFlightPhase(state, "provisioning");
  try {
    const provisioned = await provision({
      slot: ctx.slot,
      campaign: ctx.campaign,
      stagedCacheDir: ctx.stagedCacheDir,
      repoRoot: ctx.repoRoot,
      workRoot,
      upstream: ctx.upstream,
      dockerHost: ctx.dockerHost,
      toolPath: ctx.toolPath,
      signal: ctx.signal,
      onTeardownRegistered: async (teardown, metadata) => {
        const reg = await _registerActiveInnerStackTeardown({
          state,
          ctx,
          composeOwnerId,
          scratchName,
          teardown,
          projectName: metadata?.projectName,
        });
        registeredStackTeardown = reg.memoized;
        unregisterStack = reg.unregister;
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

/** Provisions an inner stack while recording Compose ownership before side effects. */
async function _provisionTrackedInnerStack(
  state: ExecutionState,
  ctx: Readonly<InnerSlotExecContext>,
  execOptions: Readonly<ExecutePairsOptions>,
  workRoot: string,
): Promise<TrackedInnerStack> {
  const scratchName = basename(dirname(ctx.containerWorkRoot));
  const composeOwnerId = `compose-g${ctx.attemptGroup}-o${ctx.actualOrder}`;
  const { provisioned, registeredStackTeardown, unregisterStack } =
    await _invokeInnerProvisionWithTracking({
      state,
      ctx,
      execOptions,
      workRoot,
      scratchName,
      composeOwnerId,
    });
  const cleanupOnce =
    registeredStackTeardown ?? _memoizeTeardown(provisioned.cleanup);
  const finalUnregister = unregisterStack ?? ctx.registerTeardown(cleanupOnce);
  _recordActiveComposeOwnership({
    state,
    composeOwnerId,
    ctx,
    scratchName,
    composeProject: provisioned.projectName,
    containerId: provisioned.containerId,
  });
  await writePairMarkersAtomic(
    state.runtimeDir,
    _buildPairMarkersFromState(state),
  );
  return {
    provisioned,
    cleanupOnce,
    composeOwnerId,
    unregisterStack: finalUnregister,
  };
}

/** Runs inner Compose teardown, removing ownership only after confirmed shutdown. */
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
    _releaseTeardownUnregisters(innerUnregisters);
    state.ownershipRecords.delete(tracked.composeOwnerId);
    await writePairMarkersAtomic(
      state.runtimeDir,
      _buildPairMarkersFromState(state),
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

/** Executes one provisioned inner slot attempt, retaining ownership on cleanup failure. */
async function _runProvisionedInnerAttempt(
  state: ExecutionState,
  ctx: Readonly<InnerSlotExecContext>,
  execOptions: Readonly<ExecutePairsOptions>,
  workRoot: string,
): Promise<Attempt> {
  const invokeInner = execOptions.invokeRunInner ?? runInner;
  const tracked = await _provisionTrackedInnerStack(
    state,
    ctx,
    execOptions,
    workRoot,
  );
  const innerUnregisters: Array<() => void> = [];
  let primaryError: unknown;
  let hasPrimaryError = false;
  let result: Attempt | undefined;
  _setInFlightPhase(state, "dispatching");
  try {
    result = await invokeInner(
      _buildDefaultRunInnerOptions(ctx, tracked.provisioned, (teardown) => {
        innerUnregisters.push(ctx.registerTeardown(_memoizeTeardown(teardown)));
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
async function _defaultRunInnerSlot(
  state: ExecutionState,
  ctx: Readonly<InnerSlotExecContext>,
  execOptions: Readonly<ExecutePairsOptions>,
  attempt = 1,
): Promise<Attempt> {
  const workRoot =
    attempt === 1
      ? ctx.containerWorkRoot
      : join(ctx.containerWorkRoot, `port-retry-${attempt}`);
  if (attempt > 1) {
    await mkdir(workRoot, { recursive: true, mode: 0o700 });
  }
  try {
    return await _runProvisionedInnerAttempt(state, ctx, execOptions, workRoot);
  } catch (error: unknown) {
    if (
      !ctx.signal.aborted &&
      !state.teardownFailed &&
      _isAddrInUseError(error) &&
      attempt < MAX_INNER_PORT_RETRY_ATTEMPTS
    ) {
      return _defaultRunInnerSlot(state, ctx, execOptions, attempt + 1);
    }
    throw error;
  }
}

/** Builds `RunOuterOptions` from an outer slot execution context. */
function _buildDefaultRunOuterOptions(
  ctx: Readonly<OuterSlotExecContext>,
  onTeardown: (
    teardown: ActiveSlotTeardown,
    metadata?: Readonly<OuterTeardownMetadata>,
  ) => void | Promise<void>,
): RunOuterOptions {
  const taskId = ctx.slot.task as keyof Campaign["digests"]["outerImages"];
  return {
    slot: ctx.slot,
    taskDir: ctx.taskDir,
    jobs: ctx.jobsDir,
    campaignId: ctx.campaignId,
    configId: ctx.configId,
    attemptGroup: ctx.attemptGroup,
    actualOrder: ctx.actualOrder,
    repoRoot: ctx.repoRoot,
    uvCacheDir: ctx.uvCacheDir,
    uvPythonInstallDir: ctx.uvPythonInstallDir,
    dockerHost: ctx.dockerHost,
    toolPath: ctx.toolPath,
    taskImage: ctx.campaign.digests.outerImages[taskId],
    supervisorImage: ctx.campaign.digests.supervisorImage,
    stagedRuntime: join(ctx.stagedCacheDir, "runtime", "workspace"),
    stagedNode: join(ctx.stagedCacheDir, "runtime", "bin"),
    verifierReplayBundleDir: ctx.verifierReplayBundleDir,
    signal: ctx.signal,
    onTeardownRegistered: onTeardown,
    slotOptions: {
      campaignLock: ctx.campaignLock,
      upstream: ctx.upstream,
      ollamaClient: ctx.ollamaClient,
      expectedModelDigest: ctx.campaign.digests.model,
      expectedActiveContext: ctx.campaign.configuredContext,
      previouslyWarm: ctx.previouslyWarm,
      signal: ctx.signal,
      onRelayReady: (relay) => {
        void onTeardown(() => {
          return relay.close();
        });
      },
    },
  };
}

type RegisteredTeardownEntry = {
  teardown: ActiveSlotTeardown;
  unregister: () => void;
};

/** Records active outer native project ownership durably before Harbor spawn. */
async function _persistActiveOuterOwnership(options: {
  state: ExecutionState;
  ctx: Readonly<OuterSlotExecContext>;
  ownerId: string;
  outerProjectToken: string;
}): Promise<void> {
  const { state, ctx, ownerId, outerProjectToken } = options;
  state.ownershipRecords.set(ownerId, {
    id: ownerId,
    kind: "native_process",
    pairId: ctx.slot.pairId,
    arm: ctx.slot.arm,
    attemptGroup: ctx.attemptGroup,
    actualOrder: ctx.actualOrder,
    status: "active",
    scratchName: basename(dirname(ctx.jobsDir)),
    composeProject: outerProjectToken,
    teardownUncertain: true,
  });
  await writePairMarkersAtomic(
    state.runtimeDir,
    _buildPairMarkersFromState(state),
  );
}

/** Retains durable outer `native_process` ownership when teardown is unconfirmed. */
async function _persistOuterOwnershipFailed(
  state: ExecutionState,
  ctx: Readonly<OuterSlotExecContext>,
  ownerId: string,
): Promise<void> {
  state.teardownFailed = true;
  state.halted = true;
  const existing = state.ownershipRecords.get(ownerId);
  state.ownershipRecords.set(ownerId, {
    id: ownerId,
    kind: "native_process",
    pairId: ctx.slot.pairId,
    arm: ctx.slot.arm,
    attemptGroup: ctx.attemptGroup,
    actualOrder: ctx.actualOrder,
    status: "cleanup_failed",
    faultCode: "stop_unconfirmed",
    scratchName: existing?.scratchName ?? basename(dirname(ctx.jobsDir)),
    composeProject: existing?.composeProject,
    containerId: existing?.containerId,
    teardownUncertain: true,
  });
  await writePairMarkersAtomic(
    state.runtimeDir,
    _buildPairMarkersFromState(state),
  ).catch(() => {});
}

/** Confirms outer teardowns on error, persisting uncertain ownership if any fail. */
async function _confirmOuterTeardownsOnError(
  state: ExecutionState,
  ctx: Readonly<OuterSlotExecContext>,
  ownerId: string,
  registered: readonly RegisteredTeardownEntry[],
): Promise<void> {
  const settled = await Promise.allSettled(
    registered.map(async (entry) => {
      await entry.teardown();
      entry.unregister();
    }),
  );
  const hasFailure = settled.some((item) => {
    return item.status === "rejected";
  });
  if (hasFailure) {
    await _persistOuterOwnershipFailed(state, ctx, ownerId);
    return;
  }
  if (state.ownershipRecords.delete(ownerId)) {
    await writePairMarkersAtomic(
      state.runtimeDir,
      _buildPairMarkersFromState(state),
    ).catch(() => {});
  }
}

/** Releases outer teardowns and removes durable outer ownership after confirmation. */
async function _finalizeOuterSlotOwnership(options: {
  state: ExecutionState;
  ctx: Readonly<OuterSlotExecContext>;
  ownerId: string;
  attempt: Readonly<Attempt>;
  registered: readonly RegisteredTeardownEntry[];
}): Promise<void> {
  if (options.attempt.invalidationReasons.includes("stop_unconfirmed")) {
    await _persistOuterOwnershipFailed(
      options.state,
      options.ctx,
      options.ownerId,
    );
    return;
  }
  options.registered.forEach((entry) => {
    entry.unregister();
  });
  if (options.state.ownershipRecords.delete(options.ownerId)) {
    await writePairMarkersAtomic(
      options.state.runtimeDir,
      _buildPairMarkersFromState(options.state),
    ).catch(() => {});
  }
}

/** Default outer slot executor wiring Task 20 `runOuter` with shared lock and teardown. */
async function _defaultRunOuterSlot(
  state: ExecutionState,
  ctx: Readonly<OuterSlotExecContext>,
  execOptions: Readonly<ExecutePairsOptions>,
): Promise<Attempt> {
  const invokeOuter = execOptions.invokeRunOuter ?? runOuter;
  const outerOwnerId = `outer-g${ctx.attemptGroup}-o${ctx.actualOrder}`;
  const registered: RegisteredTeardownEntry[] = [];
  _setInFlightPhase(state, "dispatching");
  try {
    const attempt = await invokeOuter(
      _buildDefaultRunOuterOptions(ctx, async (teardown, metadata) => {
        const memoized = _memoizeTeardown(teardown);
        registered.push({
          teardown: memoized,
          unregister: ctx.registerTeardown(memoized),
        });
        if (metadata?.outerProjectToken !== undefined) {
          await _persistActiveOuterOwnership({
            state,
            ctx,
            ownerId: outerOwnerId,
            outerProjectToken: metadata.outerProjectToken,
          });
        }
      }),
    );
    await _finalizeOuterSlotOwnership({
      state,
      ctx,
      ownerId: outerOwnerId,
      attempt,
      registered,
    });
    return attempt;
  } catch (error: unknown) {
    await _confirmOuterTeardownsOnError(state, ctx, outerOwnerId, registered);
    throw error;
  }
}

/** Marks an inner attempt faulted when native `smevals report` fails. */
function _markInnerReportFault(attempt: Readonly<Attempt>): Attempt {
  const invalidationReasons: ReasonCode[] = [
    ...new Set<ReasonCode>([...attempt.invalidationReasons, "grader_failed"]),
  ];
  const gradeReasons: ReasonCode[] = [
    ...new Set<ReasonCode>([
      ...attempt.grade.reasonCodes.filter((code) => {
        return code !== "ok";
      }),
      "grader_failed",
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

/** Default runner for native inner `smevals report` with teardown registration. */
function _defaultRunInnerReport(
  ctx: Readonly<InnerReportContext>,
): Promise<unknown> {
  return runNativeSmevalsReport({
    evalDir: ctx.evalDir,
    runsDir: ctx.runsDir,
    uvCacheDir: ctx.uvCacheDir,
    uvPythonInstallDir: ctx.uvPythonInstallDir,
    dockerHost: ctx.dockerHost,
    toolPath: ctx.toolPath,
    signal: ctx.signal,
    onTeardownRegistered: (teardown) => {
      ctx.registerTeardown(teardown);
    },
  });
}

/** Runs native inner smevals report before scratch cleanup. */
async function _runInnerNativeReport(
  options: Readonly<RunInnerNativeReportOptions>,
): Promise<Attempt> {
  const { state, uvCacheDir } = options;
  const unregisters: Array<() => void> = [];
  const registerTeardown = (teardown: ActiveSlotTeardown): (() => void) => {
    const memoized = _memoizeTeardown(teardown);
    state.activeTeardowns.add(memoized);
    const unregister = (): void => {
      if (!state.signalHandlingStarted) {
        state.activeTeardowns.delete(memoized);
      }
    };
    unregisters.push(unregister);
    return unregister;
  };
  const reportFn = options.execOptions.runInnerReport ?? _defaultRunInnerReport;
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
    return { ...options.attempt };
  } catch {
    return _markInnerReportFault(options.attempt);
  } finally {
    _releaseTeardownUnregisters(unregisters);
  }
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
    ollamaClient: state.ollamaClient,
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

/** Dispatches one inner slot using a disposable scratch copy of smevals cache. */
async function _dispatchInnerTierSlot(
  options: Readonly<DispatchTierSlotOptions>,
  shared: Readonly<SharedSlotExecContext>,
): Promise<Attempt> {
  const { state, slot, scratchDir, execOptions } = options;
  const runsDir = join(scratchDir, "runs");
  const containerWorkRoot = join(scratchDir, "container");
  const [, , uvCacheDir] = await Promise.all([
    mkdir(runsDir, { mode: 0o700 }),
    mkdir(containerWorkRoot, { mode: 0o700 }),
    cloneVerifiedUvCacheToScratch({
      stagedCacheDir: state.stagedCacheDir,
      cacheName: "smevals-cache",
      scratchDir,
    }),
  ]);
  const innerCtx: InnerSlotExecContext = {
    ...shared,
    runsDir,
    containerWorkRoot,
    uvCacheDir,
  };
  let attempt: Attempt;
  if (execOptions.runInnerSlot !== undefined) {
    _setInFlightPhase(state, "dispatching");
    attempt = await execOptions.runInnerSlot(innerCtx);
  } else {
    attempt = await _defaultRunInnerSlot(state, innerCtx, execOptions);
  }
  _setInFlightPhase(state, "reporting");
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
): Promise<Attempt> {
  const { state, slot, scratchDir, execOptions } = options;
  const shared = _buildSharedSlotContext(options);
  if (slot.tier === "inner") {
    return _dispatchInnerTierSlot(options, shared);
  }
  const jobsDir = join(scratchDir, "jobs");
  const [, uvCacheDir] = await Promise.all([
    mkdir(jobsDir, { mode: 0o700 }),
    cloneVerifiedUvCacheToScratch({
      stagedCacheDir: state.stagedCacheDir,
      cacheName: "harbor-cache",
      scratchDir,
    }),
  ]);
  const outerCtx: OuterSlotExecContext = {
    ...shared,
    jobsDir,
    taskDir: join(state.stagedCacheDir, "tasks", slot.task),
    verifierReplayBundleDir: join(state.stagedCacheDir, "verifier"),
    uvCacheDir,
  };
  if (execOptions.runOuterSlot !== undefined) {
    _setInFlightPhase(state, "dispatching");
    return execOptions.runOuterSlot(outerCtx);
  }
  return _defaultRunOuterSlot(state, outerCtx, execOptions);
}

/** Builds one durable `SlotReservation` payload before dispatch. */
function _buildSlotReservation(options: {
  slot: Readonly<Slot>;
  attemptGroup: number;
  actualOrder: number;
  configId: string;
  observedResidency: Readonly<ObservedResidencyInfo>;
  taskMetadata?: Readonly<KnownTaskMetadata>;
}): SlotReservation {
  return {
    pairId: options.slot.pairId,
    arm: options.slot.arm,
    attemptGroup: options.attemptGroup,
    actualOrder: options.actualOrder,
    configId: options.configId,
    reservedAtUtc: new Date().toISOString(),
    status: "reserved",
    lastObservedPhase: "pre_launch",
    observedWarmState: options.observedResidency.warmState,
    observedReloaded: options.observedResidency.reloaded,
    ...(options.taskMetadata !== undefined
      ? {
          fixtureOrInstructionHash:
            options.taskMetadata.fixtureOrInstructionHash,
          verifierHash: options.taskMetadata.verifierHash,
          taskBytes: options.taskMetadata.taskBytes,
        }
      : {}),
  };
}

/** Durably reserves a slot's attemptGroup and global ordinal BEFORE dispatch. */
async function _reserveSlotDurably(
  state: ExecutionState,
  slot: Readonly<Slot>,
  attemptGroup: number,
  observedResidency: Readonly<ObservedResidencyInfo>,
): Promise<SlotReservation> {
  const actualOrder = state.nextActualOrder;
  state.nextActualOrder += 1;
  const taskMetadata = await resolveKnownTaskMetadata({
    slot,
    repoRoot: state.repoRoot,
    stagedCacheDir: state.stagedCacheDir,
  });
  const reservation = _buildSlotReservation({
    slot,
    attemptGroup,
    actualOrder,
    configId: state.armConfigIds[slot.arm],
    observedResidency,
    taskMetadata,
  });
  state.slotReservations.push(reservation);
  state.inFlightReservation = {
    reservation,
    slot,
    settled: false,
    taskMetadata,
    lastObservedPhase: "pre_launch",
    observedResidency: { ...observedResidency },
  };
  await writePairMarkersAtomic(
    state.runtimeDir,
    _buildPairMarkersFromState(state),
  );
  return reservation;
}

/** Updates one durable slot reservation's status in memory. */
function _updateReservationStatus(
  state: ExecutionState,
  actualOrder: number,
  status: "settled" | "faulted",
  faultCode?: ReasonCode,
): void {
  state.slotReservations = state.slotReservations.map((entry) => {
    if (entry.actualOrder !== actualOrder) {
      return entry;
    }
    return {
      ...entry,
      status,
      ...(faultCode !== undefined ? { faultCode } : {}),
    };
  });
}

/** Atomically settles an in-flight reservation with a sanitized attempt row. */
async function _settleSlotWithAttempt(
  state: ExecutionState,
  reservation: Readonly<SlotReservation>,
  attempt: Readonly<Attempt>,
): Promise<void> {
  if (state.inFlightReservation !== undefined) {
    state.inFlightReservation.settled = true;
  }
  await saveEvidence({
    out: state.canonicalOut,
    kind: "attempt",
    value: attempt,
  });
  state.attempts.push(attempt);
  const complete = isCompleteMeasuredRow(attempt);
  _updateReservationStatus(
    state,
    reservation.actualOrder,
    complete ? "settled" : "faulted",
    complete ? undefined : extractSafeAttemptFaults(attempt)[0],
  );
  await writePairMarkersAtomic(
    state.runtimeDir,
    _buildPairMarkersFromState(state),
  );
}

/** Atomically settles an unfinished in-flight reservation as a typed fault. */
async function _settleInFlightAsFault(
  state: ExecutionState,
  faultCode: ReasonCode,
): Promise<void> {
  const active = state.inFlightReservation;
  if (active === undefined || active.settled) {
    return;
  }
  active.settled = true;
  const faultRow = buildFaultAttemptFromReservation({
    campaignId: state.campaign.runId,
    slot: active.slot,
    reservation: active.reservation,
    resources: state.resources,
    faultCode,
    taskMetadata: active.taskMetadata,
    lastObservedPhase: active.lastObservedPhase,
    observedResidency: active.observedResidency,
  });
  await saveEvidence({
    out: state.canonicalOut,
    kind: "attempt",
    value: faultRow,
  });
  state.attempts.push(faultRow);
  _updateReservationStatus(
    state,
    active.reservation.actualOrder,
    "faulted",
    faultCode,
  );
  await _recordFaultAndHalt(
    state,
    active.reservation.pairId,
    active.reservation.attemptGroup,
  );
}

/** Records active scratch ownership in memory and returns its record ID. */
function _trackActiveScratchOwnership(options: {
  state: ExecutionState;
  scratchDir: string;
  slot: Readonly<Slot>;
  attemptGroup: number;
  actualOrder: number;
}): string {
  const scratchName = basename(options.scratchDir);
  const scratchOwnerId = `scratch-${scratchName}`;
  options.state.activeScratchDirs.add(options.scratchDir);
  options.state.ownershipRecords.set(scratchOwnerId, {
    id: scratchOwnerId,
    kind: "scratch_dir",
    pairId: options.slot.pairId,
    arm: options.slot.arm,
    attemptGroup: options.attemptGroup,
    actualOrder: options.actualOrder,
    status: "active",
    scratchName,
    teardownUncertain: false,
  });
  return scratchOwnerId;
}

/** Removes scratch ownership only after confirmed cleanup; halts on failure. */
async function _cleanupScratchConfirmingOwnership(options: {
  state: ExecutionState;
  scratchDir: string;
  scratchOwnerId: string;
  suppressThrow: boolean;
}): Promise<void> {
  const { state, scratchDir, scratchOwnerId, suppressThrow } = options;
  try {
    await state.cleanupScratch({
      scratchDir,
      runId: state.campaign.runId,
      out: state.canonicalOut,
    });
    state.activeScratchDirs.delete(scratchDir);
    state.ownershipRecords.delete(scratchOwnerId);
    await writePairMarkersAtomic(
      state.runtimeDir,
      _buildPairMarkersFromState(state),
    ).catch(() => {});
  } catch {
    state.failedScratchDirs.add(scratchDir);
    state.halted = true;
    const existing = state.ownershipRecords.get(scratchOwnerId);
    if (existing !== undefined) {
      state.ownershipRecords.set(scratchOwnerId, {
        ...existing,
        status: "cleanup_failed",
        faultCode: "process_error",
        teardownUncertain: false,
      });
    }
    await writePairMarkersAtomic(
      state.runtimeDir,
      _buildPairMarkersFromState(state),
    ).catch(() => {});
    if (!suppressThrow) {
      throw createBoundaryFaultError({
        faultCode: "process_error",
        resourceId: "campaign-scratch:cleanup",
        retryHint:
          "Inspect scratch directory permissions and retry campaign recovery.",
      });
    }
  }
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
    if (state.signalHandlingStarted) {
      return undefined;
    }
    const finalAttempt =
      options.previouslyReloaded && attempt.reloaded !== true
        ? { ...attempt, warmState: "reloaded" as const, reloaded: true }
        : attempt;
    await _settleSlotWithAttempt(state, reservation, finalAttempt);
    return finalAttempt;
  } catch (error: unknown) {
    if (!state.signalHandlingStarted) {
      const faultCode: ReasonCode = state.teardownFailed
        ? "stop_unconfirmed"
        : "process_error";
      await _settleInFlightAsFault(state, faultCode);
    }
    throw error;
  }
}

/** Checks lock/residency, creates owned scratch, and durably reserves a slot. */
async function _prepareAndReserveSlot(
  state: ExecutionState,
  slot: Readonly<Slot>,
  attemptGroup: number,
): Promise<{
  scratchDir: string;
  scratchOwnerId: string;
  reservation: SlotReservation;
  previouslyReloaded: boolean;
}> {
  await assertMachineLockClearOrOwned(state.lockPath, state.lock);
  const preResidency = await ensureModelResidency({
    client: state.ollamaClient,
    previouslyWarm: state.previouslyWarm,
    expectedModelDigest: state.campaign.digests.model,
    expectedActiveContext: state.campaign.configuredContext,
  });
  state.previouslyWarm = true;
  const scratchDir = await createOwnedScratch({
    parentDir: join(state.runtimeDir, "scratch"),
    runId: state.campaign.runId,
    out: state.canonicalOut,
  });
  const scratchOwnerId = _trackActiveScratchOwnership({
    state,
    scratchDir,
    slot,
    attemptGroup,
    actualOrder: state.nextActualOrder,
  });
  const reservation = await _reserveSlotDurably(state, slot, attemptGroup, {
    warmState: preResidency.warmState,
    reloaded: preResidency.reloaded,
  });
  return {
    scratchDir,
    scratchOwnerId,
    reservation,
    previouslyReloaded: preResidency.reloaded,
  };
}

/** Executes one reserved inner or outer slot, settling and confirming cleanup. */
async function _executeOneSlot(
  options: Readonly<ExecuteOneSlotOptions>,
): Promise<Attempt | undefined> {
  const { state, slot, attemptGroup, execOptions } = options;
  const prepared = await _prepareAndReserveSlot(state, slot, attemptGroup);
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
  if (!state.teardownFailed && !state.signalHandlingStarted) {
    await _cleanupScratchConfirmingOwnership({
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

/** Records an invalidated attempt group, markers, and partial summary. */
async function _recordFaultAndHalt(
  state: ExecutionState,
  pairId: string,
  attemptGroup: number,
): Promise<void> {
  state.halted = true;
  const existing = state.invalidGroupsByPair.get(pairId) ?? [];
  if (!existing.includes(attemptGroup)) {
    state.invalidGroupsByPair.set(
      pairId,
      [...existing, attemptGroup].sort((left, right) => {
        return left - right;
      }),
    );
  }
  await writePairMarkersAtomic(
    state.runtimeDir,
    _buildPairMarkersFromState(state),
  );
  const partial = buildReport({
    campaign: state.campaign,
    resources: state.resources,
    attempts: state.attempts,
    root: state.repoRoot,
  });
  await saveEvidence({
    out: state.canonicalOut,
    kind: "summary",
    value: partial,
  });
}

/** Verifies inner smoke pair validated and recomputed before outer smoke. */
function _assertInnerSmokeValidated(state: Readonly<ExecutionState>): void {
  if (!state.completedPairGroups.has(SMOKE_INNER_PAIR_ID)) {
    throw new Error(
      "Inner smoke pair must validate before permitting outer smoke pair.",
    );
  }
  const summary = buildReport({
    campaign: state.campaign,
    resources: state.resources,
    attempts: state.attempts,
    root: state.repoRoot,
  });
  const hasInnerObs = summary.tiers.inner.observations.some((obs) => {
    return obs.pairId === SMOKE_INNER_PAIR_ID;
  });
  if (!hasInnerObs) {
    throw new Error(
      "Recomputed inner smoke report did not validate the first inner pair.",
    );
  }
}

/** Commits a validated pair marker, updates summary on smoke, promotes L3. */
async function _commitValidatedPair(
  options: Readonly<CommitValidatedPairOptions>,
): Promise<void> {
  const { state, pair, attemptGroup, pairRows, execOptions } = options;
  state.completedPairGroups.set(pair.pairId, attemptGroup);
  state.completedRowsByPair.set(pair.pairId, [...pairRows]);
  await writePairMarkersAtomic(
    state.runtimeDir,
    _buildPairMarkersFromState(state),
  );
  await execOptions.onPairCommitted?.(pair.pairId);
  if (pair.smoke) {
    const summary = buildReport({
      campaign: state.campaign,
      resources: state.resources,
      attempts: state.attempts,
      root: state.repoRoot,
    });
    await saveEvidence({
      out: state.canonicalOut,
      kind: "summary",
      value: summary,
    });
  }
  const outerRows = state.completedRowsByPair.get(SMOKE_OUTER_PAIR_ID) ?? [];
  const smokeDone =
    state.completedPairGroups.has(SMOKE_INNER_PAIR_ID) &&
    state.completedPairGroups.has(SMOKE_OUTER_PAIR_ID) &&
    hasActualHarborVerifierExecution(outerRows);
  if (smokeDone && state.campaign.gates.L3 !== "passed") {
    state.campaign = {
      ...state.campaign,
      gates: { ...state.campaign.gates, L3: "passed" },
    };
    await saveEvidence({
      out: state.canonicalOut,
      kind: "campaign",
      value: state.campaign,
    });
  }
}

/** Executes and persists one arm of a pair, halting immediately on fault. */
async function _runAndPersistPairArm(
  options: Readonly<RunAndPersistPairArmOptions>,
): Promise<void> {
  const { state, pair, arm, attemptGroup, pairRows, execOptions } = options;
  if (state.halted) {
    return;
  }
  const slot = state.slotsByKey.get(`${pair.pairId}::${arm}`);
  if (slot === undefined) {
    throw new Error(`Missing scheduled slot for ${pair.pairId} (${arm}).`);
  }
  const attempt = await _executeOneSlot({
    state,
    slot,
    attemptGroup,
    execOptions,
  });
  if (attempt === undefined) {
    return;
  }
  pairRows.push(attempt);
  await execOptions.afterSlotPersisted?.(attempt);
  if (!isCompleteMeasuredRow(attempt)) {
    await _recordFaultAndHalt(state, pair.pairId, attemptGroup);
  }
}

/** Executes both ordered arms of one uncompleted pair and commits or halts. */
async function _executeOnePair(options: {
  state: ExecutionState;
  pair: Readonly<SchedulePair>;
  execOptions: Readonly<ExecutePairsOptions>;
}): Promise<void> {
  const { state, pair, execOptions } = options;
  if (state.halted || state.completedPairGroups.has(pair.pairId)) {
    return;
  }
  if (pair.pairId === SMOKE_OUTER_PAIR_ID) {
    _assertInnerSmokeValidated(state);
  }
  const attemptGroup = _nextAttemptGroupForPair(state, pair.pairId);
  const pairRows: Attempt[] = [];
  await pair.arms.reduce(async (previous, arm) => {
    await previous;
    await _runAndPersistPairArm({
      state,
      pair,
      arm,
      attemptGroup,
      pairRows,
      execOptions,
    });
  }, Promise.resolve());
  if (state.halted) {
    return;
  }
  const normalized = normalizePairRows(pairRows);
  const outerVerifierOk =
    pair.pairId !== SMOKE_OUTER_PAIR_ID ||
    hasActualHarborVerifierExecution(pairRows);
  if (!normalized.ok || !outerVerifierOk) {
    await _recordFaultAndHalt(state, pair.pairId, attemptGroup);
    return;
  }
  await _commitValidatedPair({
    state,
    pair,
    attemptGroup,
    pairRows,
    execOptions,
  });
}

/** Rebuilds completed pair rows lookup from recovered snapshot. */
function _indexCompletedPairRows(
  snapshot: Readonly<RecoverySnapshot>,
): Map<string, Attempt[]> {
  const map = new Map<string, Attempt[]>();
  snapshot.completedPairGroups.forEach((group, pairId) => {
    const rows = snapshot.attempts.filter((row) => {
      return row.slot.pairId === pairId && row.attemptGroup === group;
    });
    map.set(pairId, rows);
  });
  return map;
}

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

/** Marks active uncertain process/Compose ownership records failed and persists them. */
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
  await writePairMarkersAtomic(
    state.runtimeDir,
    _buildPairMarkersFromState(state),
  ).catch(() => {});
}

/** Cleans remaining unfailed scratch dirs, removing records only after confirmation. */
async function _cleanupRemainingActiveScratchDirs(
  state: ExecutionState,
): Promise<void> {
  const candidates = [...state.activeScratchDirs].filter((dir) => {
    return !state.failedScratchDirs.has(dir);
  });
  await Promise.all(
    candidates.map(async (scratchDir) => {
      const scratchOwnerId = `scratch-${basename(scratchDir)}`;
      await _cleanupScratchConfirmingOwnership({
        state,
        scratchDir,
        scratchOwnerId,
        suppressThrow: true,
      });
    }),
  );
}

/** Stops active containers/children, settles interruptions, cleans scratch, releases lock. */
async function _runActiveTeardownsAndRelease(
  state: ExecutionState,
): Promise<void> {
  const allConfirmed = await _drainAllActiveTeardowns(state);
  if (state.signalHandlingStarted) {
    await _settleInFlightAsFault(state, "interrupted").catch(() => {});
  }
  if (!allConfirmed) {
    state.teardownFailed = true;
    await _retainUncertainOwnershipFaults(state);
    return;
  }
  state.ownershipRecords.forEach((record, id) => {
    if (record.teardownUncertain) {
      state.ownershipRecords.delete(id);
    }
  });
  await _cleanupRemainingActiveScratchDirs(state);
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

/** Default signal termination re-raising `signal` on the current process. */
function _defaultSignalExit(signal: NodeJS.Signals): void {
  process.kill(process.pid, signal);
}

/** Registers re-entrancy-latched signal handlers for ordered teardown. */
function _registerSignalCleanup(
  state: ExecutionState,
  onSignalExit?: (signal: NodeJS.Signals) => void,
): () => void {
  const signals: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const unregisterAll = (): void => {
    signals.forEach((sig) => {
      process.off(sig, onSignal);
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
    const exitHandler = onSignalExit ?? _defaultSignalExit;
    state.signalCleanupPromise = _runActiveTeardownsAndRelease(state).finally(
      () => {
        exitHandler(signal);
      },
    );
  };
  signals.forEach((sig) => {
    process.on(sig, onSignal);
  });
  return unregisterAll;
}

/** Verifies completion (11 valid pairs: 8 inner, 3 outer) and promotes L4. */
async function _finalizeCampaignPhase(
  state: ExecutionState,
  phase: "smoke" | "run",
): Promise<Summary> {
  const summary = buildReport({
    campaign: state.campaign,
    resources: state.resources,
    attempts: state.attempts,
    root: state.repoRoot,
  });
  await saveEvidence({
    out: state.canonicalOut,
    kind: "summary",
    value: summary,
  });
  const runComplete =
    phase === "run" &&
    !state.halted &&
    summary.complete &&
    summary.completedPairs === 11 &&
    summary.tiers.inner.validPairs === 8 &&
    summary.tiers.outer.validPairs === 3 &&
    summary.tiers.inner.armA.attempts === 8 &&
    summary.tiers.inner.armB.attempts === 8 &&
    summary.tiers.outer.armA.attempts === 3 &&
    summary.tiers.outer.armB.attempts === 3 &&
    summary.missingSlots.length === 0;
  if (runComplete && state.campaign.gates.L4 !== "passed") {
    state.campaign = {
      ...state.campaign,
      gates: { ...state.campaign.gates, L4: "passed" },
    };
    await saveEvidence({
      out: state.canonicalOut,
      kind: "campaign",
      value: state.campaign,
    });
  }
  return summary;
}

/** Computes next global ordinal strictly above all persisted rows and reservations. */
function _computeInitialNextActualOrder(
  snapshot: Readonly<RecoverySnapshot>,
): number {
  const maxAttempt = snapshot.attempts.reduce((acc, row) => {
    return Math.max(acc, row.actualOrder);
  }, 0);
  const maxReserved = snapshot.slotReservations.reduce((acc, res) => {
    return Math.max(acc, res.actualOrder);
  }, 0);
  return Math.max(maxAttempt, maxReserved) + 1;
}

/** Indexes recovered ownership records and slots by key for execution state. */
function _indexStateLookups(
  snapshot: Readonly<RecoverySnapshot>,
  slots: readonly Slot[],
): {
  ownershipRecords: Map<string, OwnershipRecord>;
  slotsByKey: Map<string, Slot>;
} {
  return {
    ownershipRecords: new Map(
      snapshot.ownershipRecords.map((record) => {
        return [record.id, record] as const;
      }),
    ),
    slotsByKey: new Map(
      slots.map((slot) => {
        return [`${slot.pairId}::${slot.arm}`, slot] as const;
      }),
    ),
  };
}

/** Assembles mutable `ExecutionState` from a validated recovery snapshot. */
function _createExecutionStateFromSnapshot(
  options: Readonly<CreateExecutionStateInput>,
): ExecutionState {
  const { snapshot, execOptions } = options;
  const lookups = _indexStateLookups(snapshot, options.slots);
  return {
    campaign: snapshot.campaign,
    resources: snapshot.resources,
    attempts: [...snapshot.attempts],
    completedPairGroups: new Map(snapshot.completedPairGroups),
    completedRowsByPair: _indexCompletedPairRows(snapshot),
    invalidGroupsByPair: new Map(snapshot.invalidGroupsByPair),
    slotReservations: [...snapshot.slotReservations],
    ...lookups,
    armConfigIds: options.armConfigIds,
    runtimeDir: snapshot.runtimeDir,
    canonicalOut: snapshot.canonicalOut,
    stagedCacheDir: options.stagedCacheDir,
    repoRoot: options.repoRoot,
    lockPath: options.lockPath,
    lock: options.lock,
    upstream: options.upstream,
    ollamaClient: options.ollamaClient,
    cleanupScratch: execOptions.cleanupOwnedScratch ?? cleanupOwnedScratch,
    dockerHost: execOptions.dockerHost,
    uvPythonInstallDir: execOptions.uvPythonInstallDir,
    toolPath: execOptions.toolPath,
    activeScratchDirs: new Set(),
    failedScratchDirs: new Set(),
    activeTeardowns: new Set(),
    abortController: new AbortController(),
    signalHandlingStarted: false,
    teardownFailed: false,
    lockReleased: false,
    previouslyWarm: false,
    nextActualOrder: _computeInitialNextActualOrder(snapshot),
    halted: false,
  };
}

/** Recovers campaign, verifies staged cache, and assembles state under lock. */
async function _buildLockedExecutionState(
  options: Readonly<ExecutePairsOptions>,
  armConfigIds: Record<Arm, string>,
  lock: MachineLockHandle,
): Promise<ExecutionState> {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const lockPath = options.lockPath ?? DEFAULT_LOCK_PATH;
  const upstream = options.upstream ?? DEFAULT_UPSTREAM_URL;
  const snapshot = await inspectAndRecoverCampaign(options.out, {
    repoRoot,
    lockPath,
    activeLock: lock,
    verifyRepoBaseline: options.verifyRepoBaseline,
  });
  const stagedCacheDir =
    options.stagedCacheDir ?? join(snapshot.runtimeDir, "staged");
  await verifyPrivateSiblingStagedCache({
    stagedCacheDir,
    expectedRunId: snapshot.campaign.runId,
    canonicalOut: snapshot.canonicalOut,
  });
  const slots = buildSchedule(snapshot.campaign.contractId, { root: repoRoot });
  const ollamaClient =
    options.ollamaClient ?? (await createPinnedOllamaClient(upstream));
  return _createExecutionStateFromSnapshot({
    snapshot,
    armConfigIds,
    slots,
    stagedCacheDir,
    upstream,
    ollamaClient,
    repoRoot,
    lockPath,
    lock,
    execOptions: options,
  });
}

/** Acquires the machine lock after verifying pins, cache, and lock state. */
async function _prepareExecutionState(
  options: Readonly<ExecutePairsOptions>,
): Promise<ExecutionState> {
  const lockPath = options.lockPath ?? DEFAULT_LOCK_PATH;
  const initial = await readEvidence(options.out);
  const armConfigIds = _requireCalibratedArmConfigs(
    initial.campaign,
    initial.resources,
  );
  await assertMachineLockClearOrOwned(lockPath);
  const lock = await acquireMachineLock({
    lockPath,
    runId: initial.campaign.runId,
  });
  try {
    return await _buildLockedExecutionState(options, armConfigIds, lock);
  } catch (error: unknown) {
    await lock.release().catch(() => {});
    throw error;
  }
}

/** Awaits signal teardown if active, stops leftovers, and releases lock. */
async function _teardownExecutionState(state: ExecutionState): Promise<void> {
  if (state.signalCleanupPromise !== undefined) {
    await state.signalCleanupPromise;
  }
  if (state.teardownFailed) {
    return;
  }
  await _runActiveTeardownsAndRelease(state);
}

/**
 * Coordinates serial pair execution for `smoke` (L3) or `run` (L4), acquiring
 * the machine lock, recovering validated pairs atomically, verifying the
 * private sibling staged cache, rechecking model residency before each ordered
 * slot, halting immediately on faults while retaining prior rows and safe
 * invalidation history, and verifying 11 valid pairs (8 inner, 3 outer).
 *
 * @param options Campaign `out`, phase (`"smoke"` or `"run"`), and deps.
 * @returns Schema-validated `Summary` reflecting all retained valid pairs.
 */
export async function executePairs(
  options: Readonly<ExecutePairsOptions>,
): Promise<Summary> {
  const state = await _prepareExecutionState(options);
  const unregisterSignals = _registerSignalCleanup(state, options.onSignalExit);
  try {
    if (options.phase === "run") {
      _assertSmokeGatesPassed(state);
    }
    const schedule = loadScheduleManifest(state.repoRoot);
    const targetPairs =
      options.phase === "smoke" ? schedule.pairs.slice(0, 2) : schedule.pairs;
    await targetPairs.reduce(async (previous, pair) => {
      await previous;
      await _executeOnePair({ state, pair, execOptions: options });
    }, Promise.resolve());
    return await _finalizeCampaignPhase(state, options.phase);
  } finally {
    unregisterSignals();
    await _teardownExecutionState(state);
  }
}
