import type {
  ForeignResidentIdentity,
  OllamaFailure,
  ResidentsObservation,
  ResidentTargetObservation,
} from "../ollama/metadata.ts";
import type { OllamaClient } from "../ollama/ollama.ts";

/** Lifecycle phase for a Magpie readiness verification. */
export type ReadinessPhase =
  | "launch"
  | "start"
  | "idle"
  | "request"
  | "complete";

/** Minimal Ollama adapter surface consumed by `ensureReady`. */
export type ReadinessOllamaAdapter = Pick<
  OllamaClient,
  "installed" | "configuration" | "residents" | "acquire"
>;

/** Injected runtime dependencies for `ensureReady`. */
export type ReadinessDependencies = {
  /** Bounded direct Ollama observation adapter. */
  ollama: Readonly<ReadinessOllamaAdapter>;
  /** Millisecond wall-clock reader invoked fresh after every I/O step. */
  now: () => number;
  /** Local available memory reader in bytes (used only on cold launch). */
  availableMemory?: () => number | undefined;
  /** Optional progress callback invoked before a cold load begins. */
  onProgress?: (message: string) => void;
  /** Optional warning callback invoked when chat shortens a longer lease. */
  onWarning?: (message: string) => void;
};

/** Structured reason code for a Magpie readiness policy failure. */
export type ReadinessFailureCode =
  | "ollama-error"
  | "invalid-observation"
  | "invalid-clock"
  | "insufficient-memory"
  | "unknown-memory"
  | "foreign-resident"
  | "absent-during-session"
  | "inventory-changed"
  | "unhealthy-resident"
  | "expired-lease"
  | "unsafe-mixed-renewal"
  | "post-acquire-proof-failed"
  | "final-proof-failed";

/** Verified resident snapshot returned after final proof succeeds. */
export type VerifiedResidentSnapshot = {
  name: string;
  digest: string;
  installedBytes: number;
  size: number;
  sizeVram: number;
  contextLength: number;
  expiresAtMs: number;
  isIndefiniteLease: boolean;
  remainingMs: number | undefined;
  checkedAtMs: number;
  foreignCount: number;
  foreignIdentities: ForeignResidentIdentity[];
  acquired: boolean;
  hasLongerLease: boolean;
  needsRenewal: boolean;
  warnings: string[];
  runner?: string;
};

/** Parameters passed to `ensureReady`. */
export type EnsureReadyOptions = {
  phase: ReadinessPhase;
  signal?: AbortSignal;
  previous?: Readonly<VerifiedResidentSnapshot>;
  /** Whether solo warm renewal via `acquire` is allowed (default: true). */
  allowRenew?: boolean;
  dependencies: Readonly<ReadinessDependencies>;
};

/** Discriminated result of a Magpie readiness verification. */
export type ReadinessResult =
  | { ok: true; value: VerifiedResidentSnapshot }
  | {
      ok: false;
      code: ReadinessFailureCode;
      failure: OllamaFailure;
      cause?: unknown;
    };

/** Failed variant of `ReadinessResult`. */
export type ReadinessFailureResult = Extract<ReadinessResult, { ok: false }>;

/** Inputs for building a sanitized readiness policy failure. */
export type PolicyFailureOptions = {
  code: ReadinessFailureCode;
  message: string;
  fix: string;
  cause?: unknown;
};

/** Mutable execution context carried through one `ensureReady` call. */
export type ReadinessContext = {
  phase: ReadinessPhase;
  signal: AbortSignal | undefined;
  previous: Readonly<VerifiedResidentSnapshot> | undefined;
  allowRenew: boolean;
  dependencies: Readonly<ReadinessDependencies>;
  installedBytes: number;
  warnings: string[];
  pendingFailureWarning: string | undefined;
};

/** Inputs for constructing a verified resident snapshot. */
export type SnapshotBuildOptions = {
  target: Readonly<ResidentTargetObservation>;
  installedBytes: number;
  checkedAtMs: number;
  residents: Readonly<ResidentsObservation>;
  acquired: boolean;
  allowRenew: boolean;
  previous: Readonly<VerifiedResidentSnapshot> | undefined;
  warnings: readonly string[];
};

/** Inputs for finalizing a verified resident snapshot with abort checks. */
export type FinalizeSnapshotOptions = {
  context: Readonly<ReadinessContext>;
  target: Readonly<ResidentTargetObservation>;
  checkedAtMs: number;
  residents: Readonly<ResidentsObservation>;
  acquired: boolean;
};

/** Inputs for validating identity, GPU residency, context, and lease. */
export type TargetValidationOptions = {
  target: Readonly<ResidentTargetObservation>;
  nowMs: number;
  minRemainingMs: number;
  allowIndefinite: boolean;
  healthCode: ReadinessFailureCode;
  leaseCode: ReadinessFailureCode;
  contextLabel: string;
};

/** Discriminated outcome of validating a target's expiry lease. */
export type ValidatedLease =
  | { ok: true; isIndefinite: true; remainingMs: undefined }
  | { ok: true; isIndefinite: false; remainingMs: number }
  | ReadinessFailureResult;

/** Outcome of mandatory baseline `installed`/`configuration`/`residents`. */
export type BaselineInspection =
  | {
      ok: true;
      installedBytes: number;
      residents: ResidentsObservation;
    }
  | ReadinessFailureResult;

/** Outcome of reading `GET /api/ps` paired with a post-I/O wall-clock read. */
export type ResidentsWithClock =
  | { ok: true; residents: ResidentsObservation; nowMs: number }
  | ReadinessFailureResult;

/** Inputs for proving final resident inventory stability and minimum lease. */
export type ProveResidentsOptions = {
  context: ReadinessContext;
  finalResidents: Readonly<ResidentsObservation>;
  expectedForeign: ReadonlyArray<Readonly<ForeignResidentIdentity>>;
  nowMs: number;
  minRemainingMs: number;
  allowIndefinite: boolean;
  acquired: boolean;
  failureCode: ReadinessFailureCode;
  contextLabel: string;
};

/** Inputs for deciding whether a snapshot preserves a longer external lease. */
export type LongerLeaseFlagOptions = {
  indefinite: boolean;
  remainingMs: number | undefined;
  expiresAtMs: number;
  acquired: boolean;
  previous: Readonly<VerifiedResidentSnapshot> | undefined;
};

/** Inputs for applying renewal policy after an observed lease change. */
export type ApplyChangedLeaseOptions = {
  context: ReadinessContext;
  initialResidents: Readonly<ResidentsObservation>;
  finalState: Readonly<{ residents: ResidentsObservation; nowMs: number }>;
  target: Readonly<ResidentTargetObservation>;
  lease: Extract<ValidatedLease, { ok: true }>;
};

/** Inputs for deciding whether a warm resident renews or skips renewal. */
export type VerifyOrRenewTargetOptions = {
  context: ReadinessContext;
  initialResidents: Readonly<ResidentsObservation>;
  initialTarget: Readonly<ResidentTargetObservation>;
  initialLease: Extract<ValidatedLease, { ok: true }>;
};
