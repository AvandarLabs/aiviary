import { join } from "node:path";
import type { ShellFailure } from "../shell/shell.types.ts";
import {
  MAX_RUN_TURNS,
  MAX_UNCHANGED_TURNS,
  type HandBackDelta,
  type HandBackReport,
  type Run,
  type RunSnapshot,
} from "./bindGuards.types.ts";
import {
  sanitizeDisplayText,
  stripUnsafeControlCharacters,
} from "./guardContextHelpers.ts";

/** Maps a terminal `StopReason` to a concise sanitized diagnostic label. */
export function formatStopReason(snapshot: Readonly<RunSnapshot>): string {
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

/** Formats checkpoint location and final baseline delta (or absent/unknown). */
function _formatCheckpointSummary(
  options: Readonly<{ snapshot: RunSnapshot; delta: HandBackDelta }>,
): string {
  const { snapshot, delta } = options;
  if (
    snapshot.checkpointStatus === "captured" &&
    snapshot.checkpointDirectory !== undefined
  ) {
    const safeDirectory = sanitizeDisplayText(snapshot.checkpointDirectory);
    return delta === "unknown" || delta === "absent"
      ? `checkpoint=${safeDirectory}, baseline delta=unknown`
      : `checkpoint=${safeDirectory}, baseline delta: added=${delta.added}, changed=${delta.changed}, deleted=${delta.deleted}`;
  }
  return snapshot.checkpointStatus === "failed"
    ? "checkpoint=absent (capture failed), baseline=unknown"
    : "checkpoint=absent, baseline=absent";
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
  return failure.outputPath !== undefined
    ? `last shell failure: ${statusDetail} (retained output=${sanitizeDisplayText(failure.outputPath)})`
    : `last shell failure: ${statusDetail}`;
}

/** Builds manual inspection and recovery instructions for the stopped run. */
function _buildRecoveryFix(snapshot: Readonly<RunSnapshot>): string {
  const safeOutputPath =
    snapshot.lastShellFailure?.outputPath !== undefined
      ? sanitizeDisplayText(snapshot.lastShellFailure.outputPath)
      : undefined;
  if (
    snapshot.checkpointStatus === "captured" &&
    snapshot.checkpointDirectory !== undefined
  ) {
    const safeManifest = sanitizeDisplayText(
      join(snapshot.checkpointDirectory, "manifest.json"),
    );
    const outputClause =
      safeOutputPath !== undefined
        ? ` and retained output at ${safeOutputPath}`
        : "";
    return stripUnsafeControlCharacters(
      `Inspect workspace state with \`git status\` and \`git diff\`, review ${safeManifest}${outputClause} to compare or selectively restore files manually, then run and verify checks yourself.`,
    );
  }
  const outputClause =
    safeOutputPath !== undefined
      ? `, review retained output at ${safeOutputPath}`
      : "";
  return stripUnsafeControlCharacters(
    `Inspect workspace state with \`git status\` and \`git diff\`${outputClause}, run and verify checks yourself, then start a fresh prompt or narrow the task.`,
  );
}

/**
 * Builds a sanitized `{ message, fix }` hand-back diagnostic for a stopped
 * run, omitting commands, credentials, file contents, reasoning, and model
 * claims.
 *
 * Called by `settlementHelpers` once a stopped run settles.
 */
export async function makeHandBackFromRun(
  run: Readonly<Run>,
): Promise<HandBackReport> {
  const snapshot = run.freeze();
  const delta = await run.measureFinalDelta();
  const shellSummary = _formatShellFailureSummary(snapshot.lastShellFailure);
  const unchangedSummary =
    snapshot.unknownScanTurns > 0
      ? `unchanged=${snapshot.unchangedTurns}/${MAX_UNCHANGED_TURNS} (unknown_scans=${snapshot.unknownScanTurns})`
      : `unchanged=${snapshot.unchangedTurns}/${MAX_UNCHANGED_TURNS}`;
  const baseCounts = `repetition_blocks=${snapshot.repetitionBlocks}, safety_blocks=${snapshot.safetyBlocks}`;
  const guardCounts =
    snapshot.checkpointBlocks > 0
      ? `${baseCounts}, checkpoint_blocks=${snapshot.checkpointBlocks}`
      : baseCounts;
  const messageSegments = [
    `Magpie stopped the run: ${formatStopReason(snapshot)}`,
    `elapsed=${_formatElapsedMs(snapshot.elapsedMs)}`,
    `turns=${snapshot.turns}/${MAX_RUN_TURNS}`,
    unchangedSummary,
    `guards: ${guardCounts}`,
    _formatCheckpointSummary({ snapshot, delta }),
    ...(shellSummary !== undefined ? [shellSummary] : []),
    "checks unverified",
  ];
  return {
    message: stripUnsafeControlCharacters(`${messageSegments.join("; ")}.`),
    fix: _buildRecoveryFix(snapshot),
  };
}
