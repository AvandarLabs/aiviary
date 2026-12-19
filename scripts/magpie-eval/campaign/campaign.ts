import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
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
  ReasonCode,
  Resource,
} from "../evidence/schemas.ts";
import { runInner, runNativeSmevalsReport } from "../inner/inner.ts";
import type { RunInnerOptions, SmevalsReportCounts } from "../inner/inner.ts";
import { runOuter } from "../outer/outer.ts";
import type { RunOuterOptions } from "../outer/outer.ts";
import {
  isCompleteMeasuredRow,
  normalizePairRows,
} from "../report/bootstrap.ts";
import { buildReport } from "../report/report.ts";
import type { Summary } from "../report/report.ts";
import { buildSchedule, loadScheduleManifest } from "../schedule/schedule.ts";
import type { SchedulePair, Slot } from "../schedule/schedule.ts";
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
  hasActualHarborVerifierExecution,
  inspectAndRecoverCampaign,
  resolveExpectedArmConfigs,
  SMOKE_INNER_PAIR_ID,
  SMOKE_OUTER_PAIR_ID,
  writePairMarkersAtomic,
} from "./recovery.ts";
import type { PairMarkersFile, RecoverySnapshot } from "./recovery.ts";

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
  onSignalExit?: (signal: NodeJS.Signals) => void;
};

type ExecutionState = {
  campaign: Campaign;
  resources: Resource[];
  attempts: Attempt[];
  completedPairGroups: Map<string, number>;
  completedRowsByPair: Map<string, Attempt[]>;
  invalidGroupsByPair: Map<string, number[]>;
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
  dockerHost?: string;
  uvPythonInstallDir?: string;
  toolPath?: string;
  activeScratchDirs: Set<string>;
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
  };
}

/** Computes next attemptGroup strictly above any prior group for `pairId`. */
function _nextAttemptGroupForPair(
  attempts: readonly Attempt[],
  pairId: string,
): number {
  const maxGroup = attempts.reduce((maxAttemptGroup, row) => {
    return row.slot.pairId === pairId
      ? Math.max(maxAttemptGroup, row.attemptGroup)
      : maxAttemptGroup;
  }, 0);
  return maxGroup + 1;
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

/** Runs `task`, executes `cleanup`, and preserves `task`'s primary error. */
async function _runPreservingPrimaryError<T>(
  task: () => Promise<T>,
  cleanup: () => Promise<void>,
  onFinally: () => void,
): Promise<T> {
  let primaryError: unknown;
  let hasPrimaryError = false;
  let result: T | undefined;
  try {
    result = await task();
  } catch (error: unknown) {
    primaryError = error;
    hasPrimaryError = true;
  }
  try {
    await cleanup();
  } catch (cleanupError: unknown) {
    if (!hasPrimaryError) {
      throw cleanupError;
    }
  } finally {
    onFinally();
  }
  if (hasPrimaryError) {
    throw primaryError;
  }
  return result!;
}

/** Invokes all collected teardown unregisters safely. */
function _releaseTeardownUnregisters(
  unregisters: ReadonlyArray<() => void>,
): void {
  unregisters.forEach((unregister) => {
    unregister();
  });
}

/** Provisions an inner stack while registering its teardown before side effects. */
async function _provisionTrackedInnerStack(
  ctx: Readonly<InnerSlotExecContext>,
  execOptions: Readonly<ExecutePairsOptions>,
  workRoot: string,
  unregisters: Array<() => void>,
): Promise<{
  provisioned: ProvisionedInnerContainer;
  cleanupOnce: ActiveSlotTeardown;
}> {
  const provision =
    execOptions.provisionInnerContainer ?? provisionInnerContainer;
  let registeredStackTeardown: ActiveSlotTeardown | undefined;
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
    onTeardownRegistered: (teardown) => {
      const memoized = _memoizeTeardown(teardown);
      registeredStackTeardown = memoized;
      unregisters.push(ctx.registerTeardown(memoized));
    },
  });
  const cleanupOnce =
    registeredStackTeardown ?? _memoizeTeardown(provisioned.cleanup);
  if (registeredStackTeardown === undefined) {
    unregisters.push(ctx.registerTeardown(cleanupOnce));
  }
  return { provisioned, cleanupOnce };
}

/** Executes one provisioned inner slot attempt, registering teardowns before side effects. */
async function _runProvisionedInnerAttempt(
  ctx: Readonly<InnerSlotExecContext>,
  execOptions: Readonly<ExecutePairsOptions>,
  workRoot: string,
): Promise<Attempt> {
  const invokeInner = execOptions.invokeRunInner ?? runInner;
  const unregisters: Array<() => void> = [];
  let provisioned: ProvisionedInnerContainer;
  let cleanupOnce: ActiveSlotTeardown;
  try {
    ({ provisioned, cleanupOnce } = await _provisionTrackedInnerStack(
      ctx,
      execOptions,
      workRoot,
      unregisters,
    ));
  } catch (error: unknown) {
    _releaseTeardownUnregisters(unregisters);
    throw error;
  }
  return _runPreservingPrimaryError(
    () => {
      return invokeInner(
        _buildDefaultRunInnerOptions(ctx, provisioned, (teardown) => {
          unregisters.push(ctx.registerTeardown(_memoizeTeardown(teardown)));
        }),
      );
    },
    cleanupOnce,
    () => {
      _releaseTeardownUnregisters(unregisters);
    },
  );
}

/** Default inner slot executor: provisions stack, retries `EADDRINUSE`. */
async function _defaultRunInnerSlot(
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
    return await _runProvisionedInnerAttempt(ctx, execOptions, workRoot);
  } catch (error: unknown) {
    if (
      !ctx.signal.aborted &&
      _isAddrInUseError(error) &&
      attempt < MAX_INNER_PORT_RETRY_ATTEMPTS
    ) {
      return _defaultRunInnerSlot(ctx, execOptions, attempt + 1);
    }
    throw error;
  }
}

/** Builds `RunOuterOptions` from an outer slot execution context. */
function _buildDefaultRunOuterOptions(
  ctx: Readonly<OuterSlotExecContext>,
  onTeardown: (teardown: ActiveSlotTeardown) => void,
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
        onTeardown(() => {
          return relay.close();
        });
      },
    },
  };
}

/** Default outer slot executor wiring Task 20 `runOuter` with shared lock and teardown. */
async function _defaultRunOuterSlot(
  ctx: Readonly<OuterSlotExecContext>,
  execOptions: Readonly<ExecutePairsOptions>,
): Promise<Attempt> {
  const invokeOuter = execOptions.invokeRunOuter ?? runOuter;
  const unregisters: Array<() => void> = [];
  try {
    return await invokeOuter(
      _buildDefaultRunOuterOptions(ctx, (teardown) => {
        unregisters.push(ctx.registerTeardown(_memoizeTeardown(teardown)));
      }),
    );
  } finally {
    unregisters.forEach((unregister) => {
      unregister();
    });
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
  const attempt =
    execOptions.runInnerSlot !== undefined
      ? await execOptions.runInnerSlot(innerCtx)
      : await _defaultRunInnerSlot(innerCtx, execOptions);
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
  return execOptions.runOuterSlot !== undefined
    ? execOptions.runOuterSlot(outerCtx)
    : _defaultRunOuterSlot(outerCtx, execOptions);
}

/** Executes one inner or outer slot inside an owned scratch dir. */
async function _executeOneSlot(
  options: Readonly<ExecuteOneSlotOptions>,
): Promise<Attempt> {
  const { state, slot, attemptGroup, execOptions } = options;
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
  state.activeScratchDirs.add(scratchDir);
  const actualOrder = state.nextActualOrder;
  state.nextActualOrder += 1;
  try {
    const attempt = await _dispatchTierSlot({
      state,
      slot,
      scratchDir,
      attemptGroup,
      actualOrder,
      execOptions,
    });
    if (preResidency.reloaded && !attempt.reloaded) {
      return { ...attempt, warmState: "reloaded", reloaded: true };
    }
    return attempt;
  } finally {
    if (!state.teardownFailed) {
      await cleanupOwnedScratch({
        scratchDir,
        runId: state.campaign.runId,
        out: state.canonicalOut,
      }).catch(() => {});
      state.activeScratchDirs.delete(scratchDir);
    }
  }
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
  await saveEvidence({
    out: state.canonicalOut,
    kind: "attempt",
    value: attempt,
  });
  state.attempts.push(attempt);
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
  const attemptGroup = _nextAttemptGroupForPair(state.attempts, pair.pairId);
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

/** Stops active containers/children, cleans scratch, and releases lock. */
async function _runActiveTeardownsAndRelease(
  state: ExecutionState,
): Promise<void> {
  const allConfirmed = await _drainAllActiveTeardowns(state);
  if (!allConfirmed) {
    state.teardownFailed = true;
    return;
  }
  await Promise.all(
    [...state.activeScratchDirs].map(async (scratchDir) => {
      await cleanupOwnedScratch({
        scratchDir,
        runId: state.campaign.runId,
        out: state.canonicalOut,
      }).catch(() => {});
      state.activeScratchDirs.delete(scratchDir);
    }),
  );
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

/** Assembles mutable `ExecutionState` from a validated recovery snapshot. */
function _createExecutionStateFromSnapshot(
  options: Readonly<CreateExecutionStateInput>,
): ExecutionState {
  const { snapshot, execOptions } = options;
  const maxOrder = snapshot.attempts.reduce((acc, row) => {
    return Math.max(acc, row.actualOrder);
  }, 0);
  return {
    campaign: snapshot.campaign,
    resources: snapshot.resources,
    attempts: [...snapshot.attempts],
    completedPairGroups: new Map(snapshot.completedPairGroups),
    completedRowsByPair: _indexCompletedPairRows(snapshot),
    invalidGroupsByPair: new Map(snapshot.invalidGroupsByPair),
    armConfigIds: options.armConfigIds,
    slotsByKey: new Map(
      options.slots.map((slot) => {
        return [`${slot.pairId}::${slot.arm}`, slot] as const;
      }),
    ),
    runtimeDir: snapshot.runtimeDir,
    canonicalOut: snapshot.canonicalOut,
    stagedCacheDir: options.stagedCacheDir,
    repoRoot: options.repoRoot,
    lockPath: options.lockPath,
    lock: options.lock,
    upstream: options.upstream,
    ollamaClient: options.ollamaClient,
    dockerHost: execOptions.dockerHost,
    uvPythonInstallDir: execOptions.uvPythonInstallDir,
    toolPath: execOptions.toolPath,
    activeScratchDirs: new Set(),
    activeTeardowns: new Set(),
    abortController: new AbortController(),
    signalHandlingStarted: false,
    teardownFailed: false,
    lockReleased: false,
    previouslyWarm: false,
    nextActualOrder: maxOrder + 1,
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
