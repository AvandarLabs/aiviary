import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { MAGPIE_CHECKS_FIX_EXAMPLE } from "../evidence/declarations.ts";
import type { CheckResult } from "../evidence/records.ts";
import { escapeForDisplay } from "../safety/safetyConfirmHelpers.ts";
import type { Verdict } from "./bindGuards.types.ts";
import { notifyUiSafely, type GuardController } from "./guardContextHelpers.ts";

/** Options for reporting one settled check verdict to stderr and UI. */
export type ReportChecksOptions = {
  ctx: ExtensionContext;
  mode: ExtensionContext["mode"] | undefined;
  verdict: Verdict;
  controller: GuardController;
};

type FailedVerdict = Extract<Verdict, { kind: "failed" }>;
type UnverifiedVerdict = Extract<Verdict, { kind: "unverified" }>;

/** Returns true for control, line-sep, zero-width, or bidi code points. */
function _isUnsafeControlCodePoint(codePoint: number): boolean {
  const isControl =
    codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f);
  const isLineSep = codePoint === 0x2028 || codePoint === 0x2029;
  const isZeroWidth =
    codePoint === 0x200b ||
    codePoint === 0x200c ||
    codePoint === 0x200d ||
    codePoint === 0xfeff;
  const isBidi =
    (codePoint >= 0x202a && codePoint <= 0x202e) ||
    (codePoint >= 0x2066 && codePoint <= 0x2069) ||
    codePoint === 0x200e ||
    codePoint === 0x200f ||
    codePoint === 0x061c;
  return isControl || isLineSep || isZeroWidth || isBidi;
}

/** Strips unsafe raw control, line-separator, zero-width, and bidi chars. */
function _stripUnsafeCharacters(text: string): string {
  return [...text]
    .filter((character) => {
      return !_isUnsafeControlCodePoint(character.codePointAt(0) ?? 0);
    })
    .join("");
}

/** Escapes paths and untrusted strings for stderr and UI diagnostics. */
function _sanitizeDisplayText(rawText: string): string {
  return _stripUnsafeCharacters(escapeForDisplay(rawText));
}

/** Formats safe check IDs alongside ordinary exits or failure kinds. */
function _formatSafeResultSummary(results: readonly CheckResult[]): string {
  return results
    .map((row) => {
      const safeId = _sanitizeDisplayText(row.id);
      if (row.exitCode !== undefined) {
        return `${safeId} (exit ${row.exitCode})`;
      }
      return `${safeId} (${_sanitizeDisplayText(row.failureKind ?? "incomplete")})`;
    })
    .join(", ");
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
  options: Readonly<{
    ctx: ExtensionContext;
    mode: ExtensionContext["mode"] | undefined;
    verdict: FailedVerdict;
    controller: GuardController;
  }>,
): void {
  const { ctx, mode, verdict, controller } = options;
  const safeFailures = _formatSafeResultSummary(verdict.failures);
  const safeLedger =
    verdict.ledgerPath !== undefined
      ? _sanitizeDisplayText(verdict.ledgerPath)
      : undefined;
  const segments = [
    `Verification failed: ${_sanitizeDisplayText(verdict.reason)}`,
    ...(safeFailures !== "" ? [`failed: ${safeFailures}`] : []),
    `attempts=${verdict.attempts}`,
    `repairs=${verdict.repairs}`,
    `tree=${verdict.finalDigest}`,
    ...(safeLedger !== undefined ? [`evidence=${safeLedger}`] : []),
  ];
  const message = _stripUnsafeCharacters(`${segments.join("; ")}.`);
  const fix = _stripUnsafeCharacters(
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
      message: _stripUnsafeCharacters(
        `Checks unverified: invalid --magpie-checks declaration (${_sanitizeDisplayText(verdict.reason)})`,
      ),
      fix: _stripUnsafeCharacters(
        verdict.fix ??
          `Pass a JSON array of 1 to 8 checks, for example: ${MAGPIE_CHECKS_FIX_EXAMPLE}`,
      ),
    };
  }
  const safeLedger =
    verdict.ledgerPath !== undefined
      ? _sanitizeDisplayText(verdict.ledgerPath)
      : undefined;
  const safeResults = _formatSafeResultSummary(verdict.results);
  const segments = [
    `Checks unverified: ${_sanitizeDisplayText(verdict.reason)}`,
    `attempts=${verdict.attempts}`,
    ...(verdict.repairs > 0 ? [`repairs=${verdict.repairs}`] : []),
    ...(safeResults !== "" ? [`results: ${safeResults}`] : []),
    ...(safeLedger !== undefined ? [`evidence=${safeLedger}`] : []),
  ];
  const fix =
    safeLedger !== undefined
      ? `Inspect evidence at ${safeLedger} and workspace state with \`git status\` and \`git diff\`, then rerun and verify checks manually.`
      : "Inspect workspace state with `git status` and `git diff`, then rerun and verify checks manually.";
  return {
    message: _stripUnsafeCharacters(`${segments.join("; ")}.`),
    fix: _stripUnsafeCharacters(fix),
  };
}

/** Reports an unverified requested check gate via `Output.error`. */
function _reportUnverifiedVerdict(
  options: Readonly<{
    ctx: ExtensionContext;
    mode: ExtensionContext["mode"] | undefined;
    verdict: UnverifiedVerdict;
    controller: GuardController;
  }>,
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
 * M3 or M4, and invokes `onOneShotFailure` only for failed or requested
 * invalid, incomplete, or stale print/JSON gates.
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
      "Checks unverified: no checks were declared with --magpie-checks.";
    controller.reportWarning(message);
    notifyUiSafely({ ctx, mode, text: message, level: "warning" });
    return;
  }
  if (verdict.kind === "verified") {
    const checkLabel = verdict.checkCount === 1 ? "check" : "checks";
    const safeLedger = _sanitizeDisplayText(verdict.ledgerPath);
    const message = _stripUnsafeCharacters(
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
