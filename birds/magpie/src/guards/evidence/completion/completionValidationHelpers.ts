import type { CustomMessageEntryDraft } from "@earendil-works/pi-coding-agent";
import { escapeForDisplay } from "../../safety/safetyConfirmHelpers.ts";
import {
  MAGPIE_CHECKS_CUSTOM_TYPE,
  makeFeedbackFromFailures,
} from "../makeFeedbackFromFailures.ts";
import {
  MAX_REPAIR_COUNT,
  isKnownTreeDigest,
  type CheckResult,
} from "../recordsHelpers/recordsHelpers.ts";
import type { Pass, PassIncompleteKind } from "../runChecks/runChecks.ts";
import type { CompletionState } from "./completionHelpers.ts";

/** Narrowed `complete: true` branch of `Pass`. */
export type CompletePass = Extract<Pass, { complete: true }>;

/** Validated outcome of inspecting one `complete: true` completion pass. */
export type ValidatedCompletePass =
  | { ok: true; failures: CheckResult[] }
  | { ok: false; failureKind: PassIncompleteKind; reason: string };

const _MAX_REASON_BYTES = 1_024;

/**
 * Clips an escaped diagnostic reason within 1,024 UTF-8 bytes.
 *
 * Shared by completion failure summaries and settlement evidence reporting.
 */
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

/**
 * Builds a safe, bounded summary reason when repair attempts run out.
 *
 * Called by completion gate handling once `MAX_REPAIR_COUNT` is exhausted.
 */
export function makeExhaustedFailureReasonFromFailures(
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

/**
 * Validates a `complete: true` pass before certifying or requesting repair.
 *
 * Called by `onBeforeSettle` after receiving a completed `runChecks` pass.
 */
export function validateCompletePass(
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

/**
 * Records an unverified incomplete pass failure without spending repairs.
 *
 * Called by `onBeforeSettle` when a completion pass is interrupted or invalid.
 */
export function recordIncompleteFailure(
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

/**
 * Builds the single `custom_message` repair draft, or `undefined` on error.
 *
 * Called by `onBeforeSettle` before continuing into a bounded repair turn.
 */
export function tryCreateRepairDraft(
  failures: readonly CheckResult[],
): CustomMessageEntryDraft | undefined {
  try {
    return {
      type: "custom_message",
      customType: MAGPIE_CHECKS_CUSTOM_TYPE,
      content: makeFeedbackFromFailures(failures),
      display: false,
    };
  } catch {
    return undefined;
  }
}
