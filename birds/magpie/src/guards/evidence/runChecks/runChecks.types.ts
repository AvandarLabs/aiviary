import type {
  AgentToolUpdateCallback,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { authorize } from "../../safety/authorize.ts";
import type {
  RetainSpillFunction,
  ShellGuard,
} from "../../shell/shell.types.ts";
import type { Check } from "../declarations/declarationsHelpers.ts";
import type { EvidenceRun, Ledger } from "../ledger/ledgerHelpers.ts";
import type {
  CheckFailureKind,
  CheckPhase,
  CheckResult,
  CheckSpillStatus,
} from "../recordsHelpers/recordsHelpers.ts";

/** Minimal executable bash tool contract required by `runChecks`. */
export type CheckBashTool = {
  execute: (
    toolCallId: string,
    params: { command: string; timeout?: number },
    signal?: AbortSignal,
    onUpdate?: AgentToolUpdateCallback<unknown>,
  ) => Promise<unknown>;
};

/** Factory signature compatible with pi's exported `createBashTool`. */
export type CreateBashToolFunction = (cwd: string) => CheckBashTool;

/** Authorization function signature matching guard `authorize`. */
export type AuthorizeFunction = typeof authorize;

/** Failure categories describing why a serial check pass did not complete. */
export type PassIncompleteKind = CheckFailureKind | "drift" | "spill-lost";

/** Result of verifying live working directory alignment before check steps. */
export type CheckCwdResult = { ok: true } | { ok: false; reason: string };

/** Inputs required to execute one serial pass of all declared checks. */
export type PassOptions = {
  run: Readonly<EvidenceRun>;
  ledger: Readonly<Ledger>;
  phase: CheckPhase;
  attempt: number;
  ctx: ExtensionContext;
  signal?: AbortSignal;
  authorize?: AuthorizeFunction;
  remainingMs: () => number;
  isCurrent: () => boolean;
  isHealthy?: () => boolean;
  isStopped?: () => boolean;
  verifyCwd?: () => Promise<CheckCwdResult>;
  createBashTool?: CreateBashToolFunction;
  retainSpill?: RetainSpillFunction;
  now?: () => number;
  wallClock?: () => Date;
  generateCallId?: () => string;
  gitEnv?: Record<string, string>;
};

/** Outcome returned after running one serial pass of declared checks. */
export type Pass =
  | {
      complete: true;
      phase: CheckPhase;
      attempt: number;
      digest: string;
      results: CheckResult[];
    }
  | {
      complete: false;
      phase: CheckPhase;
      attempt: number;
      reason: string;
      failureKind: PassIncompleteKind;
      results: CheckResult[];
    };

/** Liveness check outcome for an active `runChecks` pass. */
export type PassLiveness =
  | { ok: true; remainingMs: number }
  | { ok: false; failureKind: "aborted" | "timeout"; reason: string };

/** Combined liveness and working directory admission check outcome. */
export type PassAdmissionCheck =
  | { ok: true; remainingMs: number }
  | {
      ok: false;
      failureKind: "aborted" | "timeout" | "denied";
      reason: string;
    };

/** Immutable context assembled once at the start of one `runChecks` pass. */
export type PassRunnerContext = {
  options: Readonly<PassOptions>;
  effectiveSignal: AbortSignal | undefined;
  authContext: ExtensionContext;
  authorizeFunction: AuthorizeFunction;
  createBashToolFunction: CreateBashToolFunction;
  checkShell: ShellGuard;
  declaredCommands: string[];
  now: () => number;
  wallClock: () => Date;
  generateCallId: () => string;
};

/** Mutable accumulator shared across serial checks inside one pass. */
export type PassLoopState = {
  passDigest: string | undefined;
  results: CheckResult[];
  failure: { reason: string; failureKind: PassIncompleteKind } | undefined;
};

/** Per-check execution context shared across authorization and execution. */
export type CheckStepContext = {
  runner: PassRunnerContext;
  state: PassLoopState;
  check: Check;
  toolCallId: string;
  startedAtMs: number;
};

/** Options for recording one incomplete or failed check row in the ledger. */
export type RecordIncompleteOptions = {
  step: CheckStepContext;
  beforeDigest: string;
  afterDigest: string;
  failureKind: CheckFailureKind;
  passFailureKind: PassIncompleteKind;
  reason: string;
  tail?: string;
  truncated?: boolean;
  spill?: CheckSpillStatus;
};
