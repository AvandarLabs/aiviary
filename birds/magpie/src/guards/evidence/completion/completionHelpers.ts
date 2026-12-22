import type {
  AgentBeforeSettleEvent,
  AgentBeforeSettleEventResult,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Run } from "../../bindGuards/bindGuards.types.ts";
import {
  findExhaustedBudget,
  hasPendingContextMessages,
  isContextAborted,
} from "../../bindGuards/guardContextHelpers.ts";
import {
  MAX_REPAIR_COUNT,
  type CheckResult,
} from "../recordsHelpers/recordsHelpers.ts";
import type { Pass, PassIncompleteKind } from "../runChecks/runChecks.ts";
import {
  makeExhaustedFailureReasonFromFailures,
  recordIncompleteFailure,
  tryCreateRepairDraft,
  validateCompletePass,
  type CompletePass,
} from "./completionValidationHelpers.ts";

export { sanitizeReasonText } from "./completionValidationHelpers.ts";

/** Provisional all-zero completion pass awaiting final settlement scan. */
export type CompletionCandidate = {
  attempt: number;
  digest: string;
  results: CheckResult[];
};

/** Terminal completion failure retained for settlement reporting. */
export type CompletionFailure =
  | {
      kind: "failed";
      attempt: number;
      digest: string;
      results: CheckResult[];
      failures: CheckResult[];
      reason: string;
    }
  | {
      kind: "incomplete";
      attempt: number;
      failureKind: PassIncompleteKind;
      reason: string;
      results: CheckResult[];
    };

/** Mutable per-run evidence gate state tracked across boundary hooks. */
export type CompletionState = {
  baselineComplete: boolean;
  lastAssistantStopReason: string | undefined;
  attempts: number;
  repairs: number;
  candidate: CompletionCandidate | undefined;
  terminalFailure: CompletionFailure | undefined;
};

/** Inputs required to evaluate declared checks at `agent_before_settle`. */
export type CompletionOptions = {
  event: AgentBeforeSettleEvent;
  ctx: ExtensionContext;
  run: Run;
  state: CompletionState;
  isCurrent: () => boolean;
  isHealthy?: () => boolean;
  signal?: AbortSignal;
  check: (attempt: number) => Promise<Pass>;
};

type TrackedCheckExecution = { ok: true; pass: Pass } | { ok: false };

/** Checks whether the run is still owned, active, and unsettled. */
function _isRunOwnedAndActive(options: Readonly<CompletionOptions>): boolean {
  return (
    options.isCurrent() === true &&
    !options.run.isSettled() &&
    !options.run.isDisposed()
  );
}

/** Checks whether runtime health, guard stop, or abort blocks completion. */
function _isBoundaryCancelledOrBlocked(
  options: Readonly<CompletionOptions>,
): boolean {
  if (options.isHealthy !== undefined && options.isHealthy() !== true) {
    return true;
  }
  if (options.run.getStopReason() !== undefined) {
    return true;
  }
  return isContextAborted(options.ctx) || options.signal?.aborted === true;
}

/** Checks whether pi already has continuation or queued pending messages. */
function _hasPendingBoundaryWork(
  options: Readonly<CompletionOptions>,
): boolean {
  if (options.event.continue === true) {
    return true;
  }
  const previewPending = options.event.context?.pendingMessages;
  if (Array.isArray(previewPending) && previewPending.length > 0) {
    return true;
  }
  return hasPendingContextMessages(options.ctx);
}

/** Checks whether this boundary is eligible to execute declared checks. */
function _isBoundaryEligible(options: Readonly<CompletionOptions>): boolean {
  return (
    options.state.baselineComplete === true &&
    options.event.outcome === "completed" &&
    options.state.lastAssistantStopReason === "stop" &&
    !_isBoundaryCancelledOrBlocked(options) &&
    !_hasPendingBoundaryWork(options)
  );
}

/** Runs `check(attempt)` under `run.trackInFlight` and catches all throws. */
async function _executeTrackedCheck(
  options: Readonly<{
    run: Run;
    check: (attempt: number) => Promise<Pass>;
    attempt: number;
  }>,
): Promise<TrackedCheckExecution> {
  const started = (() => {
    try {
      return { ok: true as const, promise: options.check(options.attempt) };
    } catch {
      return { ok: false as const };
    }
  })();
  if (!started.ok) {
    return { ok: false };
  }
  try {
    const pass = await options.run.trackInFlight(started.promise);
    return { ok: true, pass };
  } catch {
    return { ok: false };
  }
}

/** Evaluates a stable nonzero completion pass under repair and guard limits. */
function _applyRedCompletion(
  options: Readonly<{
    completion: CompletionOptions;
    attempt: number;
    pass: CompletePass;
    failures: readonly CheckResult[];
  }>,
): AgentBeforeSettleEventResult | undefined {
  const { completion, attempt, pass, failures } = options;
  if (completion.state.repairs >= MAX_REPAIR_COUNT) {
    completion.state.candidate = undefined;
    completion.state.terminalFailure = {
      kind: "failed",
      attempt,
      digest: pass.digest,
      results: [...pass.results],
      failures: [...failures],
      reason: makeExhaustedFailureReasonFromFailures(failures),
    };
    return undefined;
  }
  const exhausted = findExhaustedBudget({
    run: completion.run,
    checkTurnLimit: true,
  });
  if (exhausted !== undefined) {
    completion.run.stop(exhausted);
    return undefined;
  }
  const draft = tryCreateRepairDraft(failures);
  if (draft === undefined) {
    recordIncompleteFailure({
      state: completion.state,
      attempt,
      failureKind: "execution-error",
      reason: "Failed to build bounded repair feedback draft.",
      results: pass.results,
    });
    return undefined;
  }
  completion.state.repairs += 1;
  completion.state.candidate = undefined;
  completion.state.terminalFailure = undefined;
  return { continue: true, entries: [...completion.event.entries, draft] };
}

/** Rechecks ownership, health, wall-time, and queued work after `check`. */
function _canCommitPostPassOutcome(
  options: Readonly<CompletionOptions>,
): boolean {
  if (!_isRunOwnedAndActive(options)) {
    return false;
  }
  if (_isBoundaryCancelledOrBlocked(options)) {
    return false;
  }
  if (options.run.remainingMs() <= 0) {
    options.run.stop("wall-time");
    return false;
  }
  return (
    options.state.baselineComplete === true &&
    options.state.lastAssistantStopReason === "stop" &&
    !_hasPendingBoundaryWork(options)
  );
}

/** Applies a complete pass as provisional green, repair, or failure. */
function _applyCompletePass(
  options: Readonly<{
    completion: CompletionOptions;
    attempt: number;
    pass: CompletePass;
  }>,
): AgentBeforeSettleEventResult | undefined {
  const { completion, attempt, pass } = options;
  const validated = validateCompletePass({ pass, attempt });
  if (!validated.ok) {
    recordIncompleteFailure({
      state: completion.state,
      attempt,
      failureKind: validated.failureKind,
      reason: validated.reason,
      results: pass.results,
    });
    return undefined;
  }
  if (validated.failures.length === 0) {
    completion.state.candidate = {
      attempt,
      digest: pass.digest,
      results: [...pass.results],
    };
    completion.state.terminalFailure = undefined;
    return undefined;
  }
  return _applyRedCompletion({
    completion,
    attempt,
    pass,
    failures: validated.failures,
  });
}

/** Classifies a post-pass check execution into candidate, repair, or fail. */
function _applyPostPassOutcome(
  options: Readonly<{
    completion: CompletionOptions;
    attempt: number;
    executed: TrackedCheckExecution;
  }>,
): AgentBeforeSettleEventResult | undefined {
  const { completion, attempt, executed } = options;
  if (!executed.ok) {
    recordIncompleteFailure({
      state: completion.state,
      attempt,
      failureKind: "execution-error",
      reason: "Check execution failed unexpectedly.",
      results: [],
    });
    return undefined;
  }
  if (!executed.pass.complete) {
    recordIncompleteFailure({
      state: completion.state,
      attempt,
      failureKind: executed.pass.failureKind,
      reason: executed.pass.reason,
      results: executed.pass.results,
    });
    return undefined;
  }
  return _applyCompletePass({ completion, attempt, pass: executed.pass });
}

/**
 * Creates a fresh mutable `CompletionState` for one Magpie run.
 *
 * Called by `bindGuards` evidence hooks when initializing per-run gate state.
 */
export function createCompletionState(
  initial?: Readonly<Partial<CompletionState>>,
): CompletionState {
  return {
    baselineComplete: initial?.baselineComplete ?? false,
    lastAssistantStopReason: initial?.lastAssistantStopReason,
    attempts: initial?.attempts ?? 0,
    repairs: initial?.repairs ?? 0,
    candidate: initial?.candidate,
    terminalFailure: initial?.terminalFailure,
  };
}

/**
 * Invalidates provisional completion state when a new assistant turn starts
 * while preserving baseline readiness, attempt count, and repair count.
 */
export function invalidateCompletionForTurnStart(state: CompletionState): void {
  state.candidate = undefined;
  state.terminalFailure = undefined;
  state.lastAssistantStopReason = undefined;
}

/** Records the final assistant message stop reason observed at `turn_end`. */
export function recordAssistantStopReason(
  options: Readonly<{ state: CompletionState; stopReason: unknown }>,
): void {
  options.state.lastAssistantStopReason =
    typeof options.stopReason === "string" ? options.stopReason : undefined;
}

/**
 * Evaluates declared checks at pi's `agent_before_settle` boundary, returning
 * one bounded 4 KiB repair continuation draft when permitted or retaining a
 * provisional green candidate / terminal failure for final settlement.
 *
 * Enforces baseline completeness, `outcome === "completed"`, final assistant
 * `stopReason === "stop"`, queue deferral before and after checking, at most
 * two repair continuations per run, and shared guard budgets before continuing.
 */
export async function onBeforeSettle(
  options: Readonly<CompletionOptions>,
): Promise<AgentBeforeSettleEventResult | undefined> {
  if (!_isRunOwnedAndActive(options)) {
    return undefined;
  }
  options.run.setContext(options.ctx);
  options.state.candidate = undefined;
  options.state.terminalFailure = undefined;
  if (!_isBoundaryEligible(options)) {
    return undefined;
  }
  if (options.run.remainingMs() <= 0) {
    options.run.stop("wall-time");
    return undefined;
  }
  const attempt = options.state.attempts + 1;
  options.state.attempts = attempt;
  const executed = await _executeTrackedCheck({
    run: options.run,
    check: options.check,
    attempt,
  });
  if (!_canCommitPostPassOutcome(options)) {
    return undefined;
  }
  return _applyPostPassOutcome({ completion: options, attempt, executed });
}
