import type {
  AgentBeforeSettleEvent,
  AgentBeforeSettleEventResult,
  CustomMessageEntryDraft,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Run } from "../bindGuards/bindGuards.types.ts";
import {
  findExhaustedBudget,
  hasPendingContextMessages,
  isContextAborted,
} from "../bindGuards/guardContextHelpers.ts";
import { escapeForDisplay } from "../safety/safetyConfirmHelpers.ts";
import { MAGPIE_CHECKS_CUSTOM_TYPE, buildFeedback } from "./feedback.ts";
import {
  MAX_REPAIR_COUNT,
  isKnownTreeDigest,
  type CheckResult,
} from "./records.ts";
import type { Pass, PassIncompleteKind } from "./runChecks.ts";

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

type CompletePass = Extract<Pass, { complete: true }>;

type TrackedCheckExecution = { ok: true; pass: Pass } | { ok: false };

type ValidatedCompletePass =
  | { ok: true; failures: CheckResult[] }
  | { ok: false; failureKind: PassIncompleteKind; reason: string };

const _MAX_REASON_BYTES = 1_024;

/** Checks whether the run is still owned, active, and unsettled. */
function _isRunOwnedAndActive(options: Readonly<CompletionOptions>): boolean {
  return (
    options.isCurrent() === true &&
    !options.run.isSettled() &&
    !options.run.isDisposed()
  );
}

/** Checks whether M3 health, M4 stop, or cancellation blocks completion. */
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
  let passPromise: Promise<Pass>;
  try {
    passPromise = options.check(options.attempt);
  } catch {
    return { ok: false };
  }
  try {
    const pass = await options.run.trackInFlight(passPromise);
    return { ok: true, pass };
  } catch {
    return { ok: false };
  }
}

/** Clips an escaped diagnostic reason within `_MAX_REASON_BYTES` UTF-8. */
export function sanitizeReasonText(
  options: Readonly<{ rawReason: string; fallback: string }>,
): string {
  const trimmed = options.rawReason.trim();
  const source = trimmed.length > 0 ? trimmed : options.fallback;
  const units = Array.from(source, (character) => {
    const code = character.codePointAt(0) ?? 0;
    return character.length === 1 && code >= 0xd800 && code <= 0xdfff
      ? `\\u${code.toString(16).padStart(4, "0")}`
      : escapeForDisplay(character);
  });
  const bounded = units.reduce<{
    parts: string[];
    bytes: number;
    done: boolean;
  }>(
    (accumulator, unit) => {
      if (accumulator.done) {
        return accumulator;
      }
      const unitBytes = Buffer.byteLength(unit, "utf8");
      if (accumulator.bytes + unitBytes > _MAX_REASON_BYTES) {
        return { ...accumulator, done: true };
      }
      accumulator.parts.push(unit);
      accumulator.bytes += unitBytes;
      return accumulator;
    },
    { parts: [], bytes: 0, done: false },
  );
  const text = bounded.parts.join("").trim();
  return text.length > 0 ? text : options.fallback;
}

/** Builds a safe, bounded summary reason when repair attempts run out. */
function _buildExhaustedFailureReason(
  failures: readonly CheckResult[],
): string {
  const details = failures
    .map((failure) => {
      const safeId = escapeForDisplay(failure.id);
      return `${safeId} (exit ${failure.exitCode ?? "unknown"})`;
    })
    .join(", ");
  return sanitizeReasonText({
    rawReason: `Declared checks still failed after ${MAX_REPAIR_COUNT} repair attempts: ${details}.`,
    fallback: `Declared checks still failed after ${MAX_REPAIR_COUNT} repair attempts.`,
  });
}

/** Inspects rows in a `complete: true` pass for spills, status, or drift. */
function _findCompletePassRowError(
  pass: Readonly<CompletePass>,
): Extract<ValidatedCompletePass, { ok: false }> | undefined {
  const hasLostSpill = pass.results.some((row) => {
    return row.spill.status === "lost";
  });
  if (hasLostSpill) {
    return {
      ok: false,
      failureKind: "spill-lost",
      reason: "Check output spill could not be retained.",
    };
  }
  const hasInvalidStatus = pass.results.some((row) => {
    return (
      row.exitCode === undefined ||
      !Number.isSafeInteger(row.exitCode) ||
      row.exitCode < 0 ||
      row.failureKind !== undefined
    );
  });
  if (hasInvalidStatus) {
    return {
      ok: false,
      failureKind: "invalid-status",
      reason: "Check pass contained missing or invalid exit status.",
    };
  }
  const hasDigestDrift = pass.results.some((row) => {
    return row.beforeDigest !== pass.digest || row.afterDigest !== pass.digest;
  });
  if (hasDigestDrift) {
    return {
      ok: false,
      failureKind: "drift",
      reason: "Workspace digest drifted within completion check pass.",
    };
  }
  return undefined;
}

/** Validates a `complete: true` pass before certifying or requesting repair. */
function _validateCompletePass(
  options: Readonly<{ pass: CompletePass; attempt: number }>,
): ValidatedCompletePass {
  const { pass, attempt } = options;
  if (
    pass.phase !== "completion" ||
    pass.attempt !== attempt ||
    !isKnownTreeDigest(pass.digest) ||
    pass.results.length === 0
  ) {
    return {
      ok: false,
      failureKind: "execution-error",
      reason: "Completion check pass returned inconsistent pass metadata.",
    };
  }
  const rowError = _findCompletePassRowError(pass);
  if (rowError !== undefined) {
    return rowError;
  }
  const failures = pass.results.filter((row) => {
    return row.exitCode !== undefined && row.exitCode > 0;
  });
  return { ok: true, failures };
}

/** Records an unverified incomplete pass failure without spending repairs. */
function _recordIncompleteFailure(
  options: Readonly<{
    state: CompletionState;
    attempt: number;
    failureKind: PassIncompleteKind;
    reason: string;
    results: readonly CheckResult[];
  }>,
): void {
  options.state.candidate = undefined;
  options.state.terminalFailure = {
    kind: "incomplete",
    attempt: options.attempt,
    failureKind: options.failureKind,
    reason: sanitizeReasonText({
      rawReason: options.reason,
      fallback: "Check execution did not complete reliably.",
    }),
    results: [...options.results],
  };
}

/** Builds the single `custom_message` repair draft, or `undefined` on error. */
function _tryCreateRepairDraft(
  failures: readonly CheckResult[],
): CustomMessageEntryDraft | undefined {
  try {
    return {
      type: "custom_message",
      customType: MAGPIE_CHECKS_CUSTOM_TYPE,
      content: buildFeedback(failures),
      display: false,
    };
  } catch {
    return undefined;
  }
}

/** Handles a stable nonzero completion pass under repair and M4 limits. */
function _handleRedCompletion(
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
      reason: _buildExhaustedFailureReason(failures),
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
  const draft = _tryCreateRepairDraft(failures);
  if (draft === undefined) {
    _recordIncompleteFailure({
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
function _resolveCompletePass(
  options: Readonly<{
    completion: CompletionOptions;
    attempt: number;
    pass: CompletePass;
  }>,
): AgentBeforeSettleEventResult | undefined {
  const { completion, attempt, pass } = options;
  const validated = _validateCompletePass({ pass, attempt });
  if (!validated.ok) {
    _recordIncompleteFailure({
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
  return _handleRedCompletion({
    completion,
    attempt,
    pass,
    failures: validated.failures,
  });
}

/** Classifies a post-pass check execution into candidate, repair, or fail. */
function _resolvePostPassOutcome(
  options: Readonly<{
    completion: CompletionOptions;
    attempt: number;
    executed: TrackedCheckExecution;
  }>,
): AgentBeforeSettleEventResult | undefined {
  const { completion, attempt, executed } = options;
  if (!executed.ok) {
    _recordIncompleteFailure({
      state: completion.state,
      attempt,
      failureKind: "execution-error",
      reason: "Check execution failed unexpectedly.",
      results: [],
    });
    return undefined;
  }
  if (!executed.pass.complete) {
    _recordIncompleteFailure({
      state: completion.state,
      attempt,
      failureKind: executed.pass.failureKind,
      reason: executed.pass.reason,
      results: executed.pass.results,
    });
    return undefined;
  }
  return _resolveCompletePass({ completion, attempt, pass: executed.pass });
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

/**
 * Records the final assistant message stop reason observed at `turn_end`.
 */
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
 * two repair continuations per run, and shared M4 budgets before continuing.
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
  return _resolvePostPassOutcome({ completion: options, attempt, executed });
}
