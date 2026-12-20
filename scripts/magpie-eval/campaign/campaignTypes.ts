import type { Arm } from "../barePi/barePi.ts";
import type {
  cleanupOwnedScratch,
  saveEvidence,
} from "../evidence/evidence.ts";
import type {
  Attempt,
  Campaign,
  ObservedExecutionPhase,
  Resource,
} from "../evidence/schemas.ts";
import type { RunInnerOptions, SmevalsReportCounts } from "../inner/inner.ts";
import type { RunOuterOptions } from "../outer/outer.ts";
import type { Summary } from "../report/report.ts";
import type { SchedulePair, Slot } from "../schedule/schedule.ts";
import type {
  MachineLockHandle,
  OllamaResidencyClient,
} from "../supervisor/supervisor.ts";
import type {
  ProvisionedInnerContainer,
  ProvisionInnerContainerOptions,
} from "./innerContainer.ts";
import type {
  KnownTaskMetadata,
  ObservedResidencyInfo,
  OwnershipRecord,
  RecoverySnapshot,
  SlotReservation,
  writePairMarkersAtomic,
} from "./recovery.ts";

/** Teardown callback registered while a container stack or child is active. */
export type ActiveSlotTeardown = () => Promise<void>;

/** Shared context supplied to both inner and outer slot executors. */
export type SharedSlotExecContext = {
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
  writePairMarkers?: typeof writePairMarkersAtomic;
  saveEvidence?: typeof saveEvidence;
  onSignalExit?: (signal: NodeJS.Signals) => void;
};

/** In-flight slot reservation tracked during dispatch for atomic settlement. */
export type InFlightSlotReservation = {
  reservation: SlotReservation;
  slot: Slot;
  settled: boolean;
  taskMetadata?: KnownTaskMetadata;
  lastObservedPhase: ObservedExecutionPhase;
  observedResidency?: ObservedResidencyInfo;
};

/** Mutable campaign execution state shared across pair/slot runners. */
export type ExecutionState = {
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
  writePairMarkers: typeof writePairMarkersAtomic;
  saveEvidence: typeof saveEvidence;
  inFlightEvidenceWrites: Set<Promise<void>>;
  pairMarkersWriteQueue: Promise<void>;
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
  signalSettledSummary?: Summary;
  signalSettlementError?: unknown;
  previouslyWarm: boolean;
  nextActualOrder: number;
  halted: boolean;
};

/** Options for running native inner `smevals report`. */
export type RunInnerNativeReportOptions = {
  state: ExecutionState;
  slot: Readonly<Slot>;
  runsDir: string;
  uvCacheDir: string;
  attempt: Readonly<Attempt>;
  execOptions: Readonly<ExecutePairsOptions>;
};

/** Options for building shared inner/outer slot execution context. */
export type BuildSharedSlotContextOptions = {
  state: ExecutionState;
  slot: Readonly<Slot>;
  attemptGroup: number;
  actualOrder: number;
};

/** Options for dispatching one tier slot inside an allocated scratch dir. */
export type DispatchTierSlotOptions = {
  state: ExecutionState;
  slot: Readonly<Slot>;
  scratchDir: string;
  attemptGroup: number;
  actualOrder: number;
  execOptions: Readonly<ExecutePairsOptions>;
};

/** Options for executing one reserved inner or outer slot. */
export type ExecuteOneSlotOptions = {
  state: ExecutionState;
  slot: Readonly<Slot>;
  attemptGroup: number;
  execOptions: Readonly<ExecutePairsOptions>;
};

/** Options for committing a validated pair marker and updating gates. */
export type CommitValidatedPairOptions = {
  state: ExecutionState;
  pair: Readonly<SchedulePair>;
  attemptGroup: number;
  pairRows: readonly Attempt[];
  execOptions: Readonly<ExecutePairsOptions>;
};

/** Options for executing and persisting one arm of a pair. */
export type RunAndPersistPairArmOptions = {
  state: ExecutionState;
  pair: Readonly<SchedulePair>;
  arm: Arm;
  attemptGroup: number;
  pairRows: Attempt[];
  execOptions: Readonly<ExecutePairsOptions>;
};

/** Inputs for assembling `ExecutionState` from a recovery snapshot. */
export type CreateExecutionStateInput = {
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

/** Provisioned inner stack handle bundled with ownership teardown metadata. */
export type TrackedInnerStack = {
  provisioned: ProvisionedInnerContainer;
  cleanupOnce: ActiveSlotTeardown;
  composeOwnerId: string;
  unregisterStack: () => void;
};
