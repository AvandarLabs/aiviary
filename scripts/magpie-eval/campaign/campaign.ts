import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BARE_PI_LOCKED_MODEL } from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import { canonicalizeJson, sha256Hex } from "../baseline/baseline.ts";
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
import { resolveLocalUpstream } from "../relay/relay.ts";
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
  SMOKE_INNER_PAIR_ID,
  SMOKE_OUTER_PAIR_ID,
  writePairMarkersAtomic,
} from "./recovery.ts";
import type { PairMarkersFile, RecoverySnapshot } from "./recovery.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const DEFAULT_LOCK_PATH = join(tmpdir(), "avandar-magpie-m2-machine.lock");
const DEFAULT_UPSTREAM_URL = new URL("http://127.0.0.1:11434");
const PINNED_MODEL_ID = BARE_PI_LOCKED_MODEL.id;

/** Context supplied to an inner slot executor callback. */
export type InnerSlotExecContext = {
  slot: Readonly<Slot>;
  runsDir: string;
  containerWorkRoot: string;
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
};

/** Context supplied to an outer slot executor callback. */
export type OuterSlotExecContext = {
  slot: Readonly<Slot>;
  jobsDir: string;
  taskDir: string;
  verifierReplayBundleDir: string;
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
};

/** Context supplied to a native inner report callback before scratch cleanup. */
export type InnerReportContext = {
  evalDir: string;
  runsDir: string;
  uvCacheDir: string;
  uvPythonInstallDir?: string;
  dockerHost?: string;
  toolPath?: string;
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
  previouslyWarm: boolean;
  nextActualOrder: number;
  halted: boolean;
};

/** Extracts model names from Ollama `/api/tags` or `/api/ps` JSON. */
function _extractOllamaNames(payload: unknown): string[] {
  const models = (payload as { models?: unknown })?.models;
  if (!Array.isArray(models)) {
    return [];
  }
  return models
    .map((entry) => {
      return typeof (entry as { name?: unknown })?.name === "string"
        ? (entry as { name: string }).name
        : "";
    })
    .filter((name) => {
      return name.length > 0;
    });
}

/** Creates a pinned local Ollama residency client when none is injected. */
async function _createPinnedOllamaClient(
  upstream: URL,
): Promise<OllamaResidencyClient> {
  const pinned = await resolveLocalUpstream(upstream);
  const host = pinned.family === 6 ? `[${pinned.address}]` : pinned.address;
  const base = `http://${host}:${pinned.port}`;
  const getJson = async (path: string): Promise<unknown> => {
    const res = await fetch(`${base}${path}`, {
      redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      throw new Error(`Local Ollama ${path} returned HTTP ${res.status}.`);
    }
    return res.json();
  };
  return {
    listTags: async () => {
      return _extractOllamaNames(await getJson("/api/tags"));
    },
    listRunning: async () => {
      return _extractOllamaNames(await getJson("/api/ps"));
    },
    warmModel: async () => {
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: PINNED_MODEL_ID,
          stream: false,
          max_tokens: 1,
          messages: [{ role: "user", content: "Reply OK." }],
        }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) {
        throw new Error(`Ollama warm-up returned HTTP ${res.status}.`);
      }
    },
  };
}

/** Extracts required arm A and arm B config IDs from calibrated `resources`. */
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
  const bare = resources.find((item) => {
    return (
      item.arm === "bare-pi" &&
      (item.calibrationLabel === "bare" ||
        item.calibrationLabel === "arm-final")
    );
  });
  const legacy = resources.find((item) => {
    return (
      item.arm === "magpie-legacy" &&
      (item.calibrationLabel === "addendum" ||
        item.calibrationLabel === "arm-final")
    );
  });
  if (bare === undefined || legacy === undefined) {
    throw new Error(
      "Missing calibrated arm resources; repeat `pnpm magpie-eval calibrate --out <dir>`.",
    );
  }
  return { "bare-pi": bare.configId, "magpie-legacy": legacy.configId };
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

/** Computes next attemptGroup strictly greater than any prior group for `pairId`. */
function _nextAttemptGroupForPair(
  attempts: readonly Attempt[],
  pairId: string,
): number {
  const maxGroup = attempts.reduce((maxVal, row) => {
    return row.slot.pairId === pairId
      ? Math.max(maxVal, row.attemptGroup)
      : maxVal;
  }, 0);
  return maxGroup + 1;
}

/** Builds `RunInnerOptions` from a provisioned inner container and slot context. */
function _buildDefaultRunInnerOptions(
  ctx: Readonly<InnerSlotExecContext>,
  provisioned: Readonly<ProvisionedInnerContainer>,
): RunInnerOptions {
  return {
    slot: ctx.slot,
    runs: ctx.runsDir,
    campaignId: ctx.campaignId,
    configId: ctx.configId,
    attemptGroup: ctx.attemptGroup,
    actualOrder: ctx.actualOrder,
    repoRoot: ctx.repoRoot,
    uvCacheDir: join(ctx.stagedCacheDir, "uv-tools", "smevals-cache"),
    uvPythonInstallDir: ctx.uvPythonInstallDir,
    dockerHost: ctx.dockerHost,
    toolPath: ctx.toolPath,
    graderImageDigest: ctx.campaign.digests.innerImage,
    stagedNode: join(ctx.stagedCacheDir, "runtime", "bin"),
    containerId: provisioned.containerId,
    containerWorkDir: provisioned.containerWorkDir,
    syncFixtureToContainer: provisioned.syncFixtureToContainer,
    slotOptions: {
      campaignLock: ctx.campaignLock,
      upstream: ctx.upstream,
      ollamaClient: ctx.ollamaClient,
      previouslyWarm: ctx.previouslyWarm,
      expectedImageDigest: ctx.campaign.digests.innerImage,
      relayListenHost: "0.0.0.0",
      relayListenPort: provisioned.relayPort,
      relayAuthToken: provisioned.relayAuthToken,
      isolationProfile: "inner",
    },
    autoRecoverMissingGrade: true,
  };
}

/** Default inner slot executor: provisions isolated Compose stack, runs `runInner`, tears down. */
async function _defaultRunInnerSlot(
  ctx: Readonly<InnerSlotExecContext>,
  execOptions: Readonly<ExecutePairsOptions>,
): Promise<Attempt> {
  const provision =
    execOptions.provisionInnerContainer ?? provisionInnerContainer;
  const invokeInner = execOptions.invokeRunInner ?? runInner;
  const provisioned = await provision({
    slot: ctx.slot,
    campaign: ctx.campaign,
    stagedCacheDir: ctx.stagedCacheDir,
    repoRoot: ctx.repoRoot,
    workRoot: ctx.containerWorkRoot,
    upstream: ctx.upstream,
    dockerHost: ctx.dockerHost,
    toolPath: ctx.toolPath,
  });
  try {
    return await invokeInner(_buildDefaultRunInnerOptions(ctx, provisioned));
  } finally {
    await provisioned.cleanup();
  }
}

/** Default outer slot executor wiring Task 20 `runOuter` with shared campaign lock. */
function _defaultRunOuterSlot(
  ctx: Readonly<OuterSlotExecContext>,
  execOptions: Readonly<ExecutePairsOptions>,
): Promise<Attempt> {
  const taskId = ctx.slot.task as keyof Campaign["digests"]["outerImages"];
  const invokeOuter = execOptions.invokeRunOuter ?? runOuter;
  return invokeOuter({
    slot: ctx.slot,
    taskDir: ctx.taskDir,
    jobs: ctx.jobsDir,
    campaignId: ctx.campaignId,
    configId: ctx.configId,
    attemptGroup: ctx.attemptGroup,
    actualOrder: ctx.actualOrder,
    repoRoot: ctx.repoRoot,
    uvCacheDir: join(ctx.stagedCacheDir, "uv-tools", "harbor-cache"),
    uvPythonInstallDir: ctx.uvPythonInstallDir,
    dockerHost: ctx.dockerHost,
    toolPath: ctx.toolPath,
    taskImage: ctx.campaign.digests.outerImages[taskId],
    supervisorImage: ctx.campaign.digests.supervisorImage,
    stagedRuntime: join(ctx.stagedCacheDir, "runtime", "workspace"),
    stagedNode: join(ctx.stagedCacheDir, "runtime", "bin"),
    verifierReplayBundleDir: ctx.verifierReplayBundleDir,
    slotOptions: {
      campaignLock: ctx.campaignLock,
      upstream: ctx.upstream,
      ollamaClient: ctx.ollamaClient,
      previouslyWarm: ctx.previouslyWarm,
    },
  });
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

/** Runs native inner smevals report before scratch cleanup; surfaces failures as faults. */
async function _runInnerNativeReport(options: {
  state: Readonly<ExecutionState>;
  slot: Readonly<Slot>;
  runsDir: string;
  attempt: Readonly<Attempt>;
  execOptions: Readonly<ExecutePairsOptions>;
}): Promise<Attempt> {
  const uvCacheDir = join(
    options.state.stagedCacheDir,
    "uv-tools",
    "smevals-cache",
  );
  const reportFn =
    options.execOptions.runInnerReport ??
    ((ctx: Readonly<InnerReportContext>) => {
      return runNativeSmevalsReport({
        evalDir: ctx.evalDir,
        runsDir: ctx.runsDir,
        uvCacheDir: ctx.uvCacheDir,
        uvPythonInstallDir: ctx.uvPythonInstallDir,
        dockerHost: ctx.dockerHost,
        toolPath: ctx.toolPath,
      });
    });
  try {
    await reportFn({
      evalDir: join(options.state.repoRoot, "evals", "magpie", "inner"),
      runsDir: options.runsDir,
      uvCacheDir,
      uvPythonInstallDir: options.state.uvPythonInstallDir,
      dockerHost: options.state.dockerHost,
      toolPath: options.state.toolPath,
      slot: options.slot,
    });
    return { ...options.attempt };
  } catch {
    return _markInnerReportFault(options.attempt);
  }
}

/** Builds shared inner/outer slot execution context from current state. */
function _buildSharedSlotContext(options: {
  state: Readonly<ExecutionState>;
  slot: Readonly<Slot>;
  attemptGroup: number;
  actualOrder: number;
}) {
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
  };
}

/** Dispatches one inner or outer slot inside an already-allocated scratch dir. */
async function _dispatchTierSlot(options: {
  state: Readonly<ExecutionState>;
  slot: Readonly<Slot>;
  scratchDir: string;
  attemptGroup: number;
  actualOrder: number;
  execOptions: Readonly<ExecutePairsOptions>;
}): Promise<Attempt> {
  const { state, slot, scratchDir, execOptions } = options;
  const shared = _buildSharedSlotContext(options);
  if (slot.tier === "inner") {
    const runsDir = join(scratchDir, "runs");
    const containerWorkRoot = join(scratchDir, "container");
    await Promise.all([
      mkdir(runsDir, { mode: 0o700 }),
      mkdir(containerWorkRoot, { mode: 0o700 }),
    ]);
    const innerCtx: InnerSlotExecContext = {
      ...shared,
      runsDir,
      containerWorkRoot,
    };
    const attempt =
      execOptions.runInnerSlot !== undefined
        ? await execOptions.runInnerSlot(innerCtx)
        : await _defaultRunInnerSlot(innerCtx, execOptions);
    return _runInnerNativeReport({
      state,
      slot,
      runsDir,
      attempt,
      execOptions,
    });
  }
  const outerCtx: OuterSlotExecContext = {
    ...shared,
    jobsDir: scratchDir,
    taskDir: join(state.stagedCacheDir, "tasks", slot.task),
    verifierReplayBundleDir: join(state.stagedCacheDir, "verifier"),
  };
  return execOptions.runOuterSlot !== undefined
    ? execOptions.runOuterSlot(outerCtx)
    : _defaultRunOuterSlot(outerCtx, execOptions);
}

/** Executes one inner or outer slot inside an owned scratch dir with cleanup. */
async function _executeOneSlot(options: {
  state: ExecutionState;
  slot: Readonly<Slot>;
  attemptGroup: number;
  execOptions: Readonly<ExecutePairsOptions>;
}): Promise<Attempt> {
  const { state, slot, attemptGroup, execOptions } = options;
  await assertMachineLockClearOrOwned(state.lockPath, state.lock);
  const preResidency = await ensureModelResidency({
    client: state.ollamaClient,
    previouslyWarm: state.previouslyWarm,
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
    await cleanupOwnedScratch({
      scratchDir,
      runId: state.campaign.runId,
      out: state.canonicalOut,
    }).catch(() => {});
    state.activeScratchDirs.delete(scratchDir);
  }
}

/** Records an invalidated attempt group, writes markers and partial summary. */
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

/** Commits a validated pair marker, updates summary on smoke, and promotes L3. */
async function _commitValidatedPair(options: {
  state: ExecutionState;
  pair: Readonly<SchedulePair>;
  attemptGroup: number;
  pairRows: readonly Attempt[];
  execOptions: Readonly<ExecutePairsOptions>;
}): Promise<void> {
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
async function _runAndPersistPairArm(options: {
  state: ExecutionState;
  pair: Readonly<SchedulePair>;
  arm: Arm;
  attemptGroup: number;
  pairRows: Attempt[];
  execOptions: Readonly<ExecutePairsOptions>;
}): Promise<void> {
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

/** Registers temporary signal handlers cleaning active owned scratch safely. */
function _registerSignalCleanup(state: ExecutionState): () => void {
  const signals: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
  const onSignal = (signal: NodeJS.Signals): void => {
    const dirs = [...state.activeScratchDirs];
    void Promise.all(
      dirs.map((scratchDir) => {
        return cleanupOwnedScratch({
          scratchDir,
          runId: state.campaign.runId,
          out: state.canonicalOut,
        }).catch(() => {});
      }),
    ).finally(() => {
      process.kill(process.pid, signal);
    });
  };
  signals.forEach((sig) => {
    process.once(sig, onSignal);
  });
  return () => {
    signals.forEach((sig) => {
      process.off(sig, onSignal);
    });
  };
}

/** Verifies exact completion criteria (11 valid pairs: 8 inner, 3 outer) and promotes L4. */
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

type CreateExecutionStateInput = {
  snapshot: Readonly<RecoverySnapshot>;
  armConfigIds: Record<Arm, string>;
  slots: readonly Slot[];
  upstream: URL;
  ollamaClient: Readonly<OllamaResidencyClient>;
  repoRoot: string;
  lockPath: string;
  lock: MachineLockHandle;
  execOptions: Readonly<ExecutePairsOptions>;
};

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
    stagedCacheDir:
      execOptions.stagedCacheDir ?? join(snapshot.runtimeDir, "staged"),
    repoRoot: options.repoRoot,
    lockPath: options.lockPath,
    lock: options.lock,
    upstream: options.upstream,
    ollamaClient: options.ollamaClient,
    dockerHost: execOptions.dockerHost,
    uvPythonInstallDir: execOptions.uvPythonInstallDir,
    toolPath: execOptions.toolPath,
    activeScratchDirs: new Set(),
    previouslyWarm: false,
    nextActualOrder: maxOrder + 1,
    halted: false,
  };
}

/** Acquires the machine lock after verifying preconditions and absence of stale locks. */
async function _prepareExecutionState(
  options: Readonly<ExecutePairsOptions>,
): Promise<ExecutionState> {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const lockPath = options.lockPath ?? DEFAULT_LOCK_PATH;
  const upstream = options.upstream ?? DEFAULT_UPSTREAM_URL;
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
    const snapshot = await inspectAndRecoverCampaign(options.out, {
      repoRoot,
      lockPath,
      activeLock: lock,
      verifyRepoBaseline: options.verifyRepoBaseline,
    });
    const slots = buildSchedule(snapshot.campaign.contractId, {
      root: repoRoot,
    });
    const ollamaClient =
      options.ollamaClient ?? (await _createPinnedOllamaClient(upstream));
    return _createExecutionStateFromSnapshot({
      snapshot,
      armConfigIds,
      slots,
      upstream,
      ollamaClient,
      repoRoot,
      lockPath,
      lock,
      execOptions: options,
    });
  } catch (error: unknown) {
    await lock.release().catch(() => {});
    throw error;
  }
}

/** Cleans any remaining owned scratch dirs and releases the machine lock if owned. */
async function _teardownExecutionState(state: ExecutionState): Promise<void> {
  await Promise.all(
    [...state.activeScratchDirs].map((scratchDir) => {
      return cleanupOwnedScratch({
        scratchDir,
        runId: state.campaign.runId,
        out: state.canonicalOut,
      }).catch(() => {});
    }),
  );
  try {
    await assertMachineLockClearOrOwned(state.lockPath, state.lock);
    await state.lock.release();
  } catch {
    // Do not unlink a lock file whose ownership was lost.
  }
}

/**
 * Coordinates serial pair execution for `smoke` (L3) or `run` (L4), acquiring
 * the machine lock, recovering validated pairs atomically, rechecking model
 * residency before each ordered slot, halting immediately on faults while
 * retaining prior rows and safe invalidation history, and verifying 11 valid
 * pairs (8 inner, 3 outer) for completion.
 *
 * @param options Campaign archive `out`, phase (`"smoke"` or `"run"`), and optional deps.
 * @returns Schema-validated `Summary` reflecting all retained valid pairs.
 */
export async function executePairs(
  options: Readonly<ExecutePairsOptions>,
): Promise<Summary> {
  const state = await _prepareExecutionState(options);
  const unregisterSignals = _registerSignalCleanup(state);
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
