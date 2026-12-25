import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MAGPIE_CHECKS_FIX_EXAMPLE } from "../evidence/declarations/declarationsHelpers.ts";
import type { CheckResult } from "../evidence/recordsHelpers/recordsHelpers.ts";
import type { Verdict } from "./bindGuards.types.ts";
import {
  notifyUiSafely,
  sanitizeDisplayText,
  stripUnsafeControlCharacters,
  type GuardController,
} from "./guardContextHelpers.ts";

/** Options for reporting one settled check verdict to stderr and UI. */
export type ReportChecksOptions = {
  ctx: ExtensionContext;
  mode: ExtensionContext["mode"] | undefined;
  verdict: Verdict;
  controller: GuardController;
};

type FailedVerdict = Extract<Verdict, { kind: "failed" }>;
type UnverifiedVerdict = Extract<Verdict, { kind: "unverified" }>;

type ReportFailedVerdictOptions = {
  ctx: ExtensionContext;
  mode: ExtensionContext["mode"] | undefined;
  verdict: FailedVerdict;
  controller: GuardController;
};

type ReportUnverifiedVerdictOptions = {
  ctx: ExtensionContext;
  mode: ExtensionContext["mode"] | undefined;
  verdict: UnverifiedVerdict;
  controller: GuardController;
};

/** Formats safe check IDs alongside ordinary exits or failure kinds. */
function _formatSafeResultSummary(results: readonly CheckResult[]): string {
  return results
    .map((row) => {
      const safeId = sanitizeDisplayText(row.id);
      if (row.exitCode !== undefined) {
        return `${safeId} (exit ${row.exitCode})`;
      }
      return `${safeId} (${sanitizeDisplayText(row.failureKind ?? "incomplete")})`;
    })
    .join(", ");
}

/** Trims trailing sentence punctuation before joining `; ` segments. */
function _formatReasonSegment(rawReason: string): string {
  return sanitizeDisplayText(rawReason).replace(/\.+$/, "");
}

/** Marks one-shot exit code nonzero only in `print` and `json` modes. */
function _markOneShotFailureIfNeeded(
  options: Readonly<{
    mode: ExtensionContext["mode"] | undefined;
    controller: GuardController;
  }>,
): void {
  if (options.mode === "print" || options.mode === "json") {
    options.controller.options.onOneShotFailure?.();
  }
}

/** Reports an exhausted stable red check pass via `Output.error`. */
function _reportFailedVerdict(
  options: Readonly<ReportFailedVerdictOptions>,
): void {
  const { ctx, mode, verdict, controller } = options;
  const safeFailures = _formatSafeResultSummary(verdict.failures);
  const safeLedger =
    verdict.ledgerPath !== undefined
      ? sanitizeDisplayText(verdict.ledgerPath)
      : undefined;
  const segments = [
    `Verification failed: ${_formatReasonSegment(verdict.reason)}`,
    ...(safeFailures !== "" ? [`failed: ${safeFailures}`] : []),
    `attempts=${verdict.attempts}`,
    `repairs=${verdict.repairs}`,
    `tree=${verdict.finalDigest}`,
    ...(safeLedger !== undefined ? [`evidence=${safeLedger}`] : []),
  ];
  const message = stripUnsafeControlCharacters(`${segments.join("; ")}.`);
  const fix = stripUnsafeControlCharacters(
    safeLedger !== undefined
      ? `Inspect evidence at ${safeLedger} and workspace changes with \`git status\` and \`git diff\`, fix the failing checks, and rerun them manually.`
      : "Inspect workspace changes with `git status` and `git diff`, fix the failing checks, and rerun them manually.",
  );
  controller.reportError({ command: "magpie", message, fix });
  notifyUiSafely({ ctx, mode, text: `${message} ${fix}`, level: "error" });
  _markOneShotFailureIfNeeded({ mode, controller });
}

/** Builds message and fix copy for an unverified requested check gate. */
function _buildUnverifiedCopy(verdict: Readonly<UnverifiedVerdict>): {
  message: string;
  fix: string;
} {
  if (verdict.isInvalidDeclaration) {
    return {
      message: stripUnsafeControlCharacters(
        `Checks unverified: invalid --magpie-checks declaration (${sanitizeDisplayText(verdict.reason)})`,
      ),
      fix: stripUnsafeControlCharacters(
        verdict.fix ??
          `Pass a JSON array of 1 to 8 checks, for example: ${MAGPIE_CHECKS_FIX_EXAMPLE}`,
      ),
    };
  }
  const safeLedger =
    verdict.ledgerPath !== undefined
      ? sanitizeDisplayText(verdict.ledgerPath)
      : undefined;
  const safeResults = _formatSafeResultSummary(verdict.results);
  const segments = [
    `Checks unverified: ${_formatReasonSegment(verdict.reason)}`,
    `attempts=${verdict.attempts}`,
    ...(verdict.repairs > 0 ? [`repairs=${verdict.repairs}`] : []),
    ...(safeResults !== "" ? [`results: ${safeResults}`] : []),
    ...(safeLedger !== undefined ? [`evidence=${safeLedger}`] : []),
  ];
  const fix =
    verdict.fix ??
    (safeLedger !== undefined
      ? `Inspect evidence at ${safeLedger} and workspace state with \`git status\` and \`git diff\`, then rerun and verify checks manually.`
      : "Inspect workspace state with `git status` and `git diff`, then rerun and verify checks manually.");
  return {
    message: stripUnsafeControlCharacters(`${segments.join("; ")}.`),
    fix: stripUnsafeControlCharacters(fix),
  };
}

/** Reports an unverified requested check gate via `Output.error`. */
function _reportUnverifiedVerdict(
  options: Readonly<ReportUnverifiedVerdictOptions>,
): void {
  const { ctx, mode, verdict, controller } = options;
  const { message, fix } = _buildUnverifiedCopy(verdict);
  controller.reportError({ command: "magpie", message, fix });
  notifyUiSafely({ ctx, mode, text: `${message} ${fix}`, level: "error" });
  _markOneShotFailureIfNeeded({ mode, controller });
}

/**
 * Emits one check verdict diagnostic to stderr (through core `Output`) and
 * available interactive UI notifications without writing to stdout.
 *
 * Suppresses competing reports when disposed, unowned, or already reported by
 * runtime health or guard stops, and invokes `onOneShotFailure` only for
 * failed or requested invalid, incomplete, or stale print/JSON gates.
 */
export function reportChecks(options: Readonly<ReportChecksOptions>): void {
  const { ctx, mode, verdict, controller } = options;
  if (
    verdict.kind === "suppressed" ||
    controller.isDisposed ||
    !controller.options.session.isCurrent() ||
    controller.options.session.isBlocked() ||
    controller.options.session.getFailure() !== undefined
  ) {
    return;
  }
  if (verdict.kind === "omitted") {
    const message =
      controller.toolContext.build === undefined
        ? "Checks unverified: no checks were declared with --magpie-checks."
        : "Checks unverified: this build step has no checks yet.";
    controller.reportWarning(message);
    notifyUiSafely({ ctx, mode, text: message, level: "warning" });
    return;
  }
  if (verdict.kind === "verified") {
    const checkLabel = verdict.checkCount === 1 ? "check" : "checks";
    const safeLedger = sanitizeDisplayText(verdict.ledgerPath);
    const message = stripUnsafeControlCharacters(
      `Verified ${verdict.checkCount} declared ${checkLabel} (attempts=${verdict.attempts}, tree=${verdict.finalDigest}, evidence=${safeLedger}).`,
    );
    controller.reportSuccess(message);
    notifyUiSafely({ ctx, mode, text: message, level: "info" });
    return;
  }
  if (verdict.kind === "failed") {
    _reportFailedVerdict({ ctx, mode, verdict, controller });
    return;
  }
  _reportUnverifiedVerdict({ ctx, mode, verdict, controller });
}
