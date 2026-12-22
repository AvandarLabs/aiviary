import { dirname, join, relative } from "node:path";
import type { ToolResultEventResult } from "@earendil-works/pi-coding-agent";
import type { BashResultEvent } from "../../shell/bashAnalysisHelpers.ts";
import { findLastTextBlock, isPlainRecord } from "../../shell/footerHelpers.ts";
import type { RetainedSpill, ShellGuard } from "../../shell/shell.types.ts";
import { sanitizeCheckPreview } from "../checkOutputHelpers.ts";
import type { EvidenceRun } from "../ledger/ledgerHelpers.ts";
import {
  extractRetainedSpills,
  makeEffectiveLedgerIo,
  verifyRetainedSpills,
} from "../ledgerIoHelpers/ledgerIoHelpers.ts";
import {
  SPILL_RELATIVE_PATH_PATTERN,
  type CheckResult,
  type CheckSpillStatus,
  type RetainedSpillRef,
} from "../recordsHelpers/recordsHelpers.ts";
import type {
  CallUpdateState,
  ClassifiedThrownError,
  ValidatedResolvedBash,
} from "./checkResultValidationHelpers.ts";

export {
  classifyThrownBashError,
  createCallUpdateTracker,
  validateResolvedBashResult,
  type CallUpdateState,
  type CallUpdateTracker,
  type ClassifiedThrownError,
  type ValidateResolvedBashOptions,
  type ValidatedResolvedBash,
} from "./checkResultValidationHelpers.ts";

const _SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

/** Sanitized output and verified spill status for one executed check. */
export type ProcessedCheckExecution = {
  tail: string;
  truncated: boolean;
  spill: CheckSpillStatus;
};

/** Inputs for processing one resolved check through `checkShell.finish`. */
export type ProcessResolvedCheckOptions = {
  run: Readonly<EvidenceRun>;
  checkShell: ShellGuard;
  validated: Readonly<ValidatedResolvedBash>;
  updateState: Readonly<CallUpdateState>;
  declaredCommands: readonly string[];
};

/** Inputs for processing one thrown check error through `checkShell`. */
export type ProcessThrownCheckOptions = {
  run: Readonly<EvidenceRun>;
  checkShell: ShellGuard;
  toolCallId: string;
  command: string;
  classified: Readonly<ClassifiedThrownError>;
  updateState: Readonly<CallUpdateState>;
  declaredCommands: readonly string[];
};

type SanitizeThrownPreviewOptions = {
  run: Readonly<EvidenceRun>;
  classified: Readonly<ClassifiedThrownError>;
  effectiveContent: BashResultEvent["content"];
  retainedAbsolutePath: string | undefined;
  observedSpillPaths: readonly string[];
  hadSpillExpectation: boolean;
  spill: CheckSpillStatus;
  declaredCommands: readonly string[];
};

/** Converts an absolute retained spill path into a validated relative path. */
function _toValidatedRelativeSpillPath(
  options: Readonly<{ runDirectory: string; absolutePath: string }>,
): string | undefined {
  const spillsDirectory = join(options.runDirectory, "spills");
  if (dirname(options.absolutePath) !== spillsDirectory) {
    return undefined;
  }
  const relativePath = relative(options.runDirectory, options.absolutePath);
  if (!SPILL_RELATIVE_PATH_PATTERN.test(relativePath)) {
    return undefined;
  }
  return join(options.runDirectory, relativePath) === options.absolutePath
    ? relativePath
    : undefined;
}

/** Converts a captured `RetainedSpill` into a validated `RetainedSpillRef`. */
function _toRetainedSpillRef(
  options: Readonly<{
    runDirectory: string;
    retainedAbsolutePath: string;
    retainedSpill: Readonly<RetainedSpill> | undefined;
  }>,
): RetainedSpillRef | undefined {
  const { runDirectory, retainedAbsolutePath, retainedSpill } = options;
  if (
    retainedSpill === undefined ||
    retainedSpill.path !== retainedAbsolutePath ||
    retainedSpill.byteLength < 0n ||
    retainedSpill.byteLength > BigInt(Number.MAX_SAFE_INTEGER) ||
    !_SHA256_HEX_PATTERN.test(retainedSpill.sha256)
  ) {
    return undefined;
  }
  const relativePath = _toValidatedRelativeSpillPath({
    runDirectory,
    absolutePath: retainedAbsolutePath,
  });
  if (relativePath === undefined) {
    return undefined;
  }
  return {
    path: relativePath,
    identity: {
      dev: retainedSpill.identity.dev.toString(10),
      ino: retainedSpill.identity.ino.toString(10),
    },
    byteLength: Number(retainedSpill.byteLength),
    sha256: retainedSpill.sha256,
  };
}

/** Validates one retained spill from `checkShell.finish` directly on disk. */
async function _verifyOneRetainedSpill(
  options: Readonly<{
    run: Readonly<EvidenceRun>;
    retainedAbsolutePath: string;
    retainedSpill: Readonly<RetainedSpill> | undefined;
  }>,
): Promise<CheckSpillStatus> {
  const spillRef = _toRetainedSpillRef({
    runDirectory: options.run.checkpoint.directory,
    retainedAbsolutePath: options.retainedAbsolutePath,
    retainedSpill: options.retainedSpill,
  });
  if (spillRef === undefined) {
    return { status: "lost" };
  }
  try {
    await verifyRetainedSpills({
      runDirectory: options.run.checkpoint.directory,
      spills: [spillRef],
      io: makeEffectiveLedgerIo(options.run.io),
    });
    return { status: "retained", ...spillRef };
  } catch {
    return { status: "lost" };
  }
}

/** Reads `details.fullOutputPath` returned by `checkShell.finish`. */
function _readRetainedPathFromFinish(
  finishResult: Readonly<ToolResultEventResult> | undefined,
): string | undefined {
  if (finishResult === undefined || !isPlainRecord(finishResult.details)) {
    return undefined;
  }
  const pathValue = finishResult.details["fullOutputPath"];
  return typeof pathValue === "string" && pathValue.length > 0
    ? pathValue
    : undefined;
}

/** Safely invokes `checkShell.finish` and catches unexpected errors. */
async function _finishInCheckShell(
  options: Readonly<{
    run: Readonly<EvidenceRun>;
    checkShell: ShellGuard;
    bashEvent: BashResultEvent;
  }>,
): Promise<ToolResultEventResult | undefined> {
  try {
    return await options.checkShell.finish({
      event: options.bashEvent,
      workspace: options.run.workspace,
      directory: options.run.checkpoint.directory,
    });
  } catch {
    return undefined;
  }
}

/** Builds final `CheckSpillStatus` from retained metadata and expectation. */
async function _buildSpillStatus(
  options: Readonly<{
    run: Readonly<EvidenceRun>;
    retainedAbsolutePath: string | undefined;
    retainedSpill: Readonly<RetainedSpill> | undefined;
    isSpillRequired: boolean;
  }>,
): Promise<CheckSpillStatus> {
  if (options.retainedAbsolutePath !== undefined) {
    return _verifyOneRetainedSpill({
      run: options.run,
      retainedAbsolutePath: options.retainedAbsolutePath,
      retainedSpill: options.retainedSpill,
    });
  }
  return options.isSpillRequired ? { status: "lost" } : { status: "none" };
}

/** Returns known spill directories to redact from check output previews. */
function _buildRedactionDirectories(run: Readonly<EvidenceRun>): string[] {
  return [run.workspace.tmpDir, join(run.checkpoint.directory, "spills")];
}

/** Sanitizes preview text for a thrown check after `checkShell.finish`. */
function _sanitizeThrownCheckPreview(
  options: Readonly<SanitizeThrownPreviewOptions>,
): ProcessedCheckExecution {
  const { classified, hadSpillExpectation, spill, retainedAbsolutePath } =
    options;
  if (!classified.hasParsedBody) {
    return {
      tail: "",
      truncated: hadSpillExpectation || spill.status !== "none",
      spill,
    };
  }
  const footerPaths = [
    ...(retainedAbsolutePath !== undefined ? [retainedAbsolutePath] : []),
    ...options.observedSpillPaths,
  ];
  const sanitized = sanitizeCheckPreview({
    rawText: findLastTextBlock(options.effectiveContent)?.text ?? "",
    stripThrownStatus: true,
    stripFooterPaths:
      hadSpillExpectation || retainedAbsolutePath !== undefined
        ? footerPaths
        : [],
    stripLossFooter: hadSpillExpectation,
    wasSilent: false,
    wasAlreadyTruncated: hadSpillExpectation || spill.status !== "none",
    declaredCommands: options.declaredCommands,
    spillPathsToRedact: footerPaths,
    spillDirectoriesToRedact: _buildRedactionDirectories(options.run),
  });
  return { tail: sanitized.tail, truncated: sanitized.truncated, spill };
}

/**
 * Verifies every retained spill in `results` matches identity, size, and hash.
 *
 * Called by `runChecks` when finalizing a completed check pass.
 */
export async function verifyRetainedSpillPaths(
  options: Readonly<{
    run: Readonly<EvidenceRun>;
    results: readonly CheckResult[];
  }>,
): Promise<boolean> {
  const spills = extractRetainedSpills(options.results);
  if (spills.length === 0) {
    return true;
  }
  try {
    await verifyRetainedSpills({
      runDirectory: options.run.checkpoint.directory,
      spills,
      io: makeEffectiveLedgerIo(options.run.io),
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Bridges a resolved check into `checkShell.finish` and sanitizes output.
 *
 * Called by `runChecks` after validating a resolved bash execution.
 */
export async function processResolvedCheckOutput(
  options: Readonly<ProcessResolvedCheckOptions>,
): Promise<ProcessedCheckExecution> {
  const { run, checkShell, validated, updateState, declaredCommands } = options;
  const hasPathMismatch =
    updateState.firstSpillPath !== undefined &&
    validated.detailsSpillPath !== undefined &&
    updateState.firstSpillPath !== validated.detailsSpillPath;
  const skipRetention =
    updateState.sawConflict || updateState.sawSpillError || hasPathMismatch;
  const finishResult = skipRetention
    ? undefined
    : await _finishInCheckShell({
        run,
        checkShell,
        bashEvent: validated.bashEvent,
      });
  const retainedSpill = skipRetention
    ? undefined
    : checkShell.takeRetainedSpill(validated.bashEvent.toolCallId);
  const retainedAbsolutePath = _readRetainedPathFromFinish(finishResult);
  const spill = await _buildSpillStatus({
    run,
    retainedAbsolutePath,
    retainedSpill,
    isSpillRequired: validated.isSpillRequired,
  });
  const effectiveContent = finishResult?.content ?? validated.bashEvent.content;
  const footerPaths = [
    ...(retainedAbsolutePath !== undefined ? [retainedAbsolutePath] : []),
    ...validated.sourceSpillPaths,
  ];
  const sanitized = sanitizeCheckPreview({
    rawText: findLastTextBlock(effectiveContent)?.text ?? "",
    stripExitCode: validated.exitCode > 0 ? validated.exitCode : undefined,
    stripFooterPaths: validated.isSpillRequired ? footerPaths : [],
    stripLossFooter: validated.isSpillRequired,
    wasSilent: validated.wasSilent,
    wasAlreadyTruncated: validated.isSpillRequired || spill.status !== "none",
    declaredCommands,
    spillPathsToRedact: footerPaths,
    spillDirectoriesToRedact: _buildRedactionDirectories(run),
  });
  return { tail: sanitized.tail, truncated: sanitized.truncated, spill };
}

/**
 * Bridges a thrown check into `checkShell.finish` and sanitizes output.
 *
 * Called by `runChecks` when a bash tool invocation rejects.
 */
export async function processThrownCheckOutput(
  options: Readonly<ProcessThrownCheckOptions>,
): Promise<ProcessedCheckExecution> {
  const { run, checkShell, toolCallId, command, classified, updateState } =
    options;
  const thrownEvent: BashResultEvent = {
    type: "tool_result",
    toolName: "bash",
    toolCallId,
    input: { command },
    content: [{ type: "text", text: classified.rawMessage }],
    details: {},
    isError: true,
  };
  const finishResult = await _finishInCheckShell({
    run,
    checkShell,
    bashEvent: thrownEvent,
  });
  const retainedSpill = checkShell.takeRetainedSpill(toolCallId);
  const retainedAbsolutePath = _readRetainedPathFromFinish(finishResult);
  const hadSpillExpectation =
    updateState.sawSpill ||
    updateState.sawSpillError ||
    updateState.sawConflict ||
    updateState.sawTruncation ||
    classified.hasFailedFooter;
  const spill = await _buildSpillStatus({
    run,
    retainedAbsolutePath,
    retainedSpill,
    isSpillRequired: hadSpillExpectation,
  });
  return _sanitizeThrownCheckPreview({
    run,
    classified,
    effectiveContent: finishResult?.content ?? thrownEvent.content,
    retainedAbsolutePath,
    observedSpillPaths: updateState.observedSpillPaths,
    hadSpillExpectation,
    spill,
    declaredCommands: options.declaredCommands,
  });
}
