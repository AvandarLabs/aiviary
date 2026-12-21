import { join } from "node:path";
import { escapeForDisplay } from "../safety/safetyConfirmHelpers.ts";
import type { ShellFailure } from "../shell/shell.types.ts";
import {
  MAX_RUN_TURNS,
  MAX_UNCHANGED_TURNS,
  type HandBackDelta,
  type HandBackReport,
  type Run,
  type RunSnapshot,
} from "./bindGuards.types.ts";

export type { HandBackReport } from "./bindGuards.types.ts";

/** Returns true for control, line-separator, or bidi Unicode code points. */
function _isStrippedControlCodePoint(codePoint: number): boolean {
  const isControl =
    codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f);
  const isLineSeparator = codePoint === 0x2028 || codePoint === 0x2029;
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
  return isControl || isLineSeparator || isZeroWidth || isBidi;
}

/** Removes raw control, line-separator, and bidi characters from text. */
function _stripControlCharacters(text: string): string {
  return [...text]
    .filter((character) => {
      return !_isStrippedControlCodePoint(character.codePointAt(0) ?? 0);
    })
    .join("");
}

/** Escapes control, ANSI, and bidi characters in paths and strips controls. */
function _sanitizePathForReport(rawPath: string): string {
  return _stripControlCharacters(escapeForDisplay(rawPath));
}

/** Maps a terminal `StopReason` to a concise sanitized diagnostic label. */
function _formatStopReason(snapshot: Readonly<RunSnapshot>): string {
  const { stopReason } = snapshot;
  if (stopReason === "wall-time") {
    return "wall-time budget exhausted (60m limit)";
  }
  if (stopReason === "turn-limit") {
    return "turn budget exhausted (100-turn limit)";
  }
  if (stopReason === "unchanged-turns") {
    return snapshot.unknownScanTurns > 0
      ? "unchanged tool-turn budget exhausted (20 turns without verified progress)"
      : "unchanged tool-turn budget exhausted (20 unchanged turns)";
  }
  if (stopReason === "tool-repetition") {
    return "repeated tool-call loop detected (3 repetition blocks since progress)";
  }
  if (stopReason === "assistant-repetition") {
    return "repeated assistant output detected";
  }
  return "guard stop triggered";
}

/** Formats unchanged tool-turn streak and any unknown scan count. */
function _formatUnchangedSummary(snapshot: Readonly<RunSnapshot>): string {
  const base = `unchanged=${snapshot.unchangedTurns}/${MAX_UNCHANGED_TURNS}`;
  return snapshot.unknownScanTurns > 0
    ? `${base} (unknown_scans=${snapshot.unknownScanTurns})`
    : base;
}

/** Formats frozen elapsed milliseconds into a concise human-readable span. */
function _formatElapsedMs(elapsedMs: number): string {
  const safeMs =
    Number.isFinite(elapsedMs) && elapsedMs > 0 ? Math.round(elapsedMs) : 0;
  if (safeMs < 60_000) {
    return `${(safeMs / 1_000).toFixed(1)}s`;
  }
  const minutes = Math.floor(safeMs / 60_000);
  const seconds = (safeMs % 60_000) / 1_000;
  const formattedSeconds = Number.isInteger(seconds)
    ? `${seconds}s`
    : `${seconds.toFixed(1)}s`;
  return `${minutes}m${formattedSeconds}`;
}

/** Formats per-run guard block counters without inventing extra metrics. */
function _formatGuardCounts(snapshot: Readonly<RunSnapshot>): string {
  const baseCounts = `repetition_blocks=${snapshot.repetitionBlocks}, safety_blocks=${snapshot.safetyBlocks}`;
  return snapshot.checkpointBlocks > 0
    ? `${baseCounts}, checkpoint_blocks=${snapshot.checkpointBlocks}`
    : baseCounts;
}

/** Formats checkpoint location and final baseline delta (or absent/unknown). */
function _formatCheckpointSummary(
  snapshot: Readonly<RunSnapshot>,
  delta: Readonly<HandBackDelta>,
): string {
  if (
    snapshot.checkpointStatus === "captured" &&
    snapshot.checkpointDirectory !== undefined
  ) {
    const safeDirectory = _sanitizePathForReport(snapshot.checkpointDirectory);
    if (delta === "unknown" || delta === "absent") {
      return `checkpoint=${safeDirectory}, baseline delta=unknown`;
    }
    return `checkpoint=${safeDirectory}, baseline delta: added=${delta.added}, changed=${delta.changed}, deleted=${delta.deleted}`;
  }
  if (snapshot.checkpointStatus === "failed") {
    return "checkpoint=absent (capture failed), baseline=unknown";
  }
  return "checkpoint=absent, baseline=absent";
}

/** Formats the last observed shell failure and optional retained spill path. */
function _formatShellFailureSummary(
  failure: Readonly<ShellFailure> | undefined,
): string | undefined {
  if (failure === undefined) {
    return undefined;
  }
  const statusDetail =
    failure.kind === "exit"
      ? `exit ${failure.exitCode}`
      : failure.shellExitCode !== undefined
        ? `timeout after ${failure.timeoutSeconds}s (exit ${failure.shellExitCode})`
        : `timeout after ${failure.timeoutSeconds}s`;
  if (failure.outputPath !== undefined) {
    const safeOutputPath = _sanitizePathForReport(failure.outputPath);
    return `last shell failure: ${statusDetail} (retained output=${safeOutputPath})`;
  }
  return `last shell failure: ${statusDetail}`;
}

/** Builds manual inspection and recovery instructions for the stopped run. */
function _buildRecoveryFix(snapshot: Readonly<RunSnapshot>): string {
  const safeOutputPath =
    snapshot.lastShellFailure?.outputPath !== undefined
      ? _sanitizePathForReport(snapshot.lastShellFailure.outputPath)
      : undefined;
  if (
    snapshot.checkpointStatus === "captured" &&
    snapshot.checkpointDirectory !== undefined
  ) {
    const safeManifest = _sanitizePathForReport(
      join(snapshot.checkpointDirectory, "manifest.json"),
    );
    const outputClause =
      safeOutputPath !== undefined
        ? ` and retained output at ${safeOutputPath}`
        : "";
    return _stripControlCharacters(
      `Inspect workspace state with \`git status\` and \`git diff\`, review ${safeManifest}${outputClause} to compare or selectively restore files manually, then run and verify checks yourself.`,
    );
  }
  const outputClause =
    safeOutputPath !== undefined
      ? `, review retained output at ${safeOutputPath}`
      : "";
  return _stripControlCharacters(
    `Inspect workspace state with \`git status\` and \`git diff\`${outputClause}, run and verify checks yourself, then start a fresh prompt or narrow the task.`,
  );
}

/**
 * Freezes run counters, awaits the final baseline delta against the original
 * checkpoint, and builds a sanitized `{ message, fix }` hand-back diagnostic
 * omitting commands, credentials, file contents, reasoning, and model claims.
 */
export async function buildHandBack(
  run: Readonly<Run>,
): Promise<HandBackReport> {
  const snapshot = run.freeze();
  const delta = await run.measureFinalDelta();
  const shellSummary = _formatShellFailureSummary(snapshot.lastShellFailure);
  const messageSegments = [
    `Magpie stopped the run: ${_formatStopReason(snapshot)}`,
    `elapsed=${_formatElapsedMs(snapshot.elapsedMs)}`,
    `turns=${snapshot.turns}/${MAX_RUN_TURNS}`,
    _formatUnchangedSummary(snapshot),
    `guards: ${_formatGuardCounts(snapshot)}`,
    _formatCheckpointSummary(snapshot, delta),
    ...(shellSummary !== undefined ? [shellSummary] : []),
    "checks unverified",
  ];
  return {
    message: _stripControlCharacters(`${messageSegments.join("; ")}.`),
    fix: _buildRecoveryFix(snapshot),
  };
}
