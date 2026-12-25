import type {
  PinnedReadiness,
  VerifyLaunchFlags,
} from "../../guards/bindGuards/pinnedMode/pinnedMode.types.ts";
import type {
  Run,
  StopReason,
} from "../../guards/bindGuards/bindGuards.types.ts";
import type { Check } from "../../guards/evidence/declarations/declarationsHelpers.ts";
import type { WorkspaceScope } from "../../guards/safety/safety.types.ts";
import type { StepKind, StepOutcome } from "../records/delivery.types.ts";

/**
 * The one step that the current build child may run, saved as `step.json`.
 *
 * The parent writes it before each prompt. The child reads it again for every
 * run, so the checks can grow as tasks finish.
 */
export type BuildStep = {
  version: 1;
  buildId: string;
  /** Ties the step to one launched child, so that an old step is refused. */
  nonce: string;
  stepNumber: number;
  kind: StepKind;
  checks: Check[];
  declarationDigest: string;
  /** Check that must fail before the model may fix what it shows. */
  requiresFailing?: string;
};

/** What a build child tells its parent through `magpie-build` statuses. */
export type BuildStatus =
  | { phase: "ready"; buildId: string; nonce: string; cwd: string }
  | {
      /** Sent at once, so that a child that is lost later still named it. */
      phase: "snapshot";
      buildId: string;
      nonce: string;
      cwd: string;
      stepNumber: number;
      guardRunId: string;
    }
  | {
      phase: "settled";
      buildId: string;
      nonce: string;
      cwd: string;
      stepNumber: number;
      outcome: StepOutcome;
      /** The guard that ended a `stopped` step. Without it the run was lost. */
      guardStop?: StopReason;
      guardRunId?: string;
      /** Hash of the finished ledger, so that a later edit is noticed. */
      ledgerSha256?: string;
      reason?: string;
    };

/** Parsed `<buildId>.<nonce>` token of a build child. */
export type BuildRpcToken = { buildId: string; nonce: string; token: string };

/** Result of inspecting a child's arguments for a build launch. */
export type BuildArgvParseResult =
  | { kind: "ordinary" }
  | ({ kind: "build" } & BuildRpcToken)
  | { kind: "invalid"; reason: string };

/** Launch-scoped build configuration, bound once per child. */
export type BuildGuardBinding = Readonly<{
  buildId: string;
  nonce: string;
  launchCwd: string;
  verifyLaunchFlags: VerifyLaunchFlags;
  readStep: (
    options: Readonly<{ scope: WorkspaceScope }>,
  ) => Promise<BuildStep>;
}>;

/** A step that began, and the folder it began in. */
export type BegunStep = { step: BuildStep; cwd: string };

/** Mutable per-session build state attached to `GuardToolContext`. */
export type BuildGuardRuntime = PinnedReadiness & {
  readonly buildId: string;
  readonly nonce: string;
  readonly launchCwd: string;
  readonly verifyLaunchFlags: VerifyLaunchFlags;
  /** Reads the step of a new run and refuses any but the expected one. */
  beginStep: (run: Run) => Promise<BuildStep>;
  getStep: (run: Run) => BuildStep | undefined;
  /** Marks a run that may only run checks, before it reads its step. */
  markMeasurement: (run: Run) => void;
  isMeasurement: (run: Run) => boolean;
  markNotReproduced: (run: Run) => void;
  isNotReproduced: (run: Run) => boolean;
  /** Returns the step of a run once, so it settles at most once. */
  claimSettlement: (run: Run) => BegunStep | undefined;
};
