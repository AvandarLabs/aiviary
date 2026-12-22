import type {
  AgentSettledEvent,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type {
  CompletionCandidate,
  CompletionFailure,
} from "../../evidence/completion/completionHelpers.ts";
import type { Selection } from "../../evidence/declarations/declarationsHelpers.ts";
import type {
  EvidenceRun,
  Ledger,
} from "../../evidence/ledger/ledgerHelpers.ts";
import type {
  CheckResult,
  End,
} from "../../evidence/recordsHelpers/recordsHelpers.ts";
import type {
  LoadedChecksBinding,
  Run,
  RunSnapshot,
  Verdict,
} from "../bindGuards.types.ts";
import type { GuardController } from "../guardContextHelpers.ts";

/** Narrowed declared check selection used during settlement verification. */
export type DeclaredSelection = Extract<Selection, { kind: "declared" }>;

/** Narrowed exhausted-failure branch of `CompletionFailure`. */
export type ExhaustedFailure = Extract<CompletionFailure, { kind: "failed" }>;

/** Captured live context and raw cwd verified during final settlement scan. */
export type VerifiedCwdSnapshot = {
  verifiedCtx: ExtensionContext;
  verifiedRawCwd: string;
};

/** Result of scanning the final workspace tree and checking live cwd. */
export type FinalScanOutcome =
  | ({ ok: true; digest: string } & VerifiedCwdSnapshot)
  | { ok: false; lostOwnership: true }
  | {
      ok: false;
      lostOwnership: false;
      reason: string;
      observedDigest: string;
    };

/** Failed final scan outcome where the run remained owned. */
export type FinalScanFailure = Extract<
  FinalScanOutcome,
  { ok: false; lostOwnership: false }
>;

/** Result of pre-End cwd, pending ledger, and tree digest verification. */
export type PreEndCheckOutcome =
  | { ok: true; digest: string }
  | { ok: false; kind: "lost-ownership" }
  | { ok: false; kind: "not-live" }
  | { ok: false; kind: "scan-failure"; scanFailure: FinalScanFailure };

/** Shared settlement context for one declared-check run. */
export type SettleDeclaredContext = {
  controller: GuardController;
  run: Run;
  event: AgentSettledEvent;
  binding: LoadedChecksBinding;
  selection: DeclaredSelection;
};

/** Diagnostic copy, recorded rows, and digest for an unverified verdict. */
export type UnverifiedDetails = {
  reason: string;
  results: CheckResult[];
  observedDigest: string;
};

/** Candidate or exhausted-red target awaiting settlement finalization. */
export type SettleTarget =
  | {
      kind: "verified";
      expectedDigest: string;
      candidate: CompletionCandidate;
      evidenceRun: EvidenceRun;
      ledger: Ledger;
    }
  | {
      kind: "failed";
      expectedDigest: string;
      failure: ExhaustedFailure;
      evidenceRun: EvidenceRun;
      ledger: Ledger;
    };

/** End row, success verdict, and fallback metadata for one terminal target. */
export type TargetFinalizationPlan = {
  end: End;
  successVerdict: Verdict;
  failureReason: string;
  failureResults: CheckResult[];
};

/** Options for checking whether runtime, guard stop, or ownership blocks. */
export type CheckReportSuppressedOptions = {
  controller: GuardController;
  run: Run;
  event: AgentSettledEvent;
  snapshot: RunSnapshot;
};

/** Options for writing and validating one terminal ledger `End` row. */
export type FinishValidateEndOptions = {
  run: Run;
  ledger: Ledger;
  end: End;
  selection: DeclaredSelection;
};
