import { dirname, join, relative } from "node:path";
import type {
  AgentToolResult,
  BashToolDetails,
  ToolResultEventResult,
} from "@earendil-works/pi-coding-agent";
import {
  extractDetailsSpill,
  type BashResultEvent,
  type ExtractedDetailsSpill,
} from "../shell/bashAnalysisHelpers.ts";
import {
  findLastTextBlock,
  isPlainRecord,
  matchFailedTerminalFooter,
  parseTerminalStatus,
} from "../shell/footerHelpers.ts";
import type { RetainedSpill, ShellGuard } from "../shell/shell.types.ts";
import { sanitizeCheckPreview } from "./checkOutput.ts";
import type { EvidenceRun } from "./ledger.ts";
import {
  extractRetainedSpills,
  makeEffectiveLedgerIo,
  verifyRetainedSpills,
} from "./ledgerIoHelpers.ts";
import {
  SPILL_RELATIVE_PATH_PATTERN,
  type CheckFailureKind,
  type CheckResult,
  type CheckSpillStatus,
  type RetainedSpillRef,
} from "./records.ts";

const _SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const _NO_EXIT_CODE_STATUS = "Command terminated without an exit code";

/** Same-call spill and truncation metadata observed from `onUpdate` events. */
export type CallUpdateState = {
  sawTruncation: boolean;
  sawSpill: boolean;
  sawSpillError: boolean;
  sawConflict: boolean;
  firstSpillPath: string | undefined;
  observedSpillPaths: string[];
};

/** Same-call update observer bound to one check execution call ID. */
export type CallUpdateTracker = {
  observe: (partialResult: unknown) => void;
  snapshot: () => CallUpdateState;
};

/** Validated status and metadata extracted from a resolved bash result. */
export type ValidatedResolvedBash = {
  exitCode: number;
  isError: boolean;
  wasSilent: boolean;
  isSpillRequired: boolean;
  detailsSpillPath: string | undefined;
  sourceSpillPaths: string[];
  bashEvent: BashResultEvent;
};

/** Classified thrown execution failure produced by pi's bash tool. */
export type ClassifiedThrownError = {
  failureKind: CheckFailureKind;
  reason: string;
  rawMessage: string;
  hasParsedBody: boolean;
  hasFailedFooter: boolean;
};

/** Sanitized output and verified spill status for one executed check. */
export type ProcessedCheckExecution = {
  tail: string;
  truncated: boolean;
  spill: CheckSpillStatus;
};

/** Inputs for validating one resolved `createBashTool.execute` result. */
export type ValidateResolvedBashOptions = {
  rawResult: unknown;
  toolCallId: string;
  command: string;
  updateState: Readonly<CallUpdateState>;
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

type ParsedStructuredExit = {
  exitCode: number;
  output: string | undefined;
  truncated: boolean;
  spillPath: string | undefined;
  hasSpillKey: boolean;
};

/** Checks whether a plain details record indicates preview truncation. */
function _hasDetailsTruncationFlag(details: unknown): boolean {
  if (!isPlainRecord(details)) {
    return false;
  }
  const truncation = details["truncation"];
  return isPlainRecord(truncation) && truncation["truncated"] === true;
}

/** Updates `state` with spill metadata extracted from one `onUpdate`. */
function _observePartialUpdate(
  options: Readonly<{ state: CallUpdateState; partialResult: unknown }>,
): void {
  const { state, partialResult } = options;
  if (!isPlainRecord(partialResult)) {
    return;
  }
  const details = partialResult["details"];
  if (_hasDetailsTruncationFlag(details)) {
    state.sawTruncation = true;
  }
  const extracted = extractDetailsSpill(details);
  if (extracted.hasErrorKey || extracted.hasInvalidPath) {
    state.sawSpillError = true;
  }
  if (extracted.pathValue === undefined) {
    return;
  }
  state.sawSpill = true;
  state.observedSpillPaths.push(extracted.pathValue);
  if (
    state.firstSpillPath !== undefined &&
    state.firstSpillPath !== extracted.pathValue
  ) {
    state.sawConflict = true;
  } else {
    state.firstSpillPath = extracted.pathValue;
  }
}

/**
 * Creates a same-call `onUpdate` observer for spill and conflict tracking.
 *
 * Called by `runChecks` for each check execution call ID.
 */
export function createCallUpdateTracker(): CallUpdateTracker {
  const state: CallUpdateState = {
    sawTruncation: false,
    sawSpill: false,
    sawSpillError: false,
    sawConflict: false,
    firstSpillPath: undefined,
    observedSpillPaths: [],
  };
  return {
    observe: (partialResult: unknown): void => {
      _observePartialUpdate({ state, partialResult });
    },
    snapshot: (): CallUpdateState => {
      return {
        ...state,
        observedSpillPaths: [...state.observedSpillPaths],
      };
    },
  };
}

/** Validates structuredContent exit_code and optional metadata fields. */
function _parseStructuredExitMetadata(
  structuredContent: unknown,
): ParsedStructuredExit | undefined {
  if (!isPlainRecord(structuredContent)) {
    return undefined;
  }
  const exitCode = structuredContent["exit_code"];
  if (
    typeof exitCode !== "number" ||
    !Number.isSafeInteger(exitCode) ||
    exitCode < 0 ||
    Object.is(exitCode, -0)
  ) {
    return undefined;
  }
  const rawOutput = structuredContent["output"];
  if (rawOutput !== undefined && typeof rawOutput !== "string") {
    return undefined;
  }
  const rawTruncated = structuredContent["truncated"];
  if (rawTruncated !== undefined && typeof rawTruncated !== "boolean") {
    return undefined;
  }
  const rawPath = structuredContent["full_output_path"];
  const rawError = structuredContent["full_output_error"];
  return {
    exitCode,
    output: rawOutput,
    truncated: rawTruncated === true,
    spillPath:
      typeof rawPath === "string" && rawPath.length > 0 ? rawPath : undefined,
    hasSpillKey: rawPath !== undefined || rawError !== undefined,
  };
}

/** Computes whether any spill or truncation metadata requires retention. */
function _isSpillRequiredForResult(
  options: Readonly<{
    rawDetails: unknown;
    detailsSpill: ExtractedDetailsSpill;
    structured: ParsedStructuredExit;
    updateState: Readonly<CallUpdateState>;
  }>,
): boolean {
  const { rawDetails, detailsSpill, structured, updateState } = options;
  return (
    _hasDetailsTruncationFlag(rawDetails) ||
    detailsSpill.hasPathKey ||
    detailsSpill.hasErrorKey ||
    structured.truncated ||
    structured.hasSpillKey ||
    updateState.sawTruncation ||
    updateState.sawSpill ||
    updateState.sawSpillError ||
    updateState.sawConflict
  );
}

/** Builds a `BashResultEvent` from a structurally validated tool result. */
function _createBashResultEvent(
  options: Readonly<{
    typedResult: AgentToolResult<BashToolDetails | undefined>;
    toolCallId: string;
    command: string;
    isError: boolean;
  }>,
): BashResultEvent {
  const { typedResult, toolCallId, command, isError } = options;
  return {
    type: "tool_result",
    toolName: "bash",
    toolCallId,
    input: { command },
    content: typedResult.content,
    details: typedResult.details,
    structuredContent: typedResult.structuredContent,
    isError,
    ...(typedResult.usage !== undefined ? { usage: typedResult.usage } : {}),
  };
}

/** Collects unique non-empty spill paths from update, details, and struct. */
function _collectSourceSpillPaths(
  options: Readonly<{
    updateState: Readonly<CallUpdateState>;
    detailsPath: string | undefined;
    structuredPath: string | undefined;
  }>,
): string[] {
  return [
    ...options.updateState.observedSpillPaths,
    ...(options.detailsPath !== undefined ? [options.detailsPath] : []),
    ...(options.structuredPath !== undefined ? [options.structuredPath] : []),
  ];
}

/** Validates envelope fields (`content`, `details`, `isError`, `exit_code`). */
function _parseValidatedBashEnvelope(rawResult: unknown):
  | {
      typedResult: AgentToolResult<BashToolDetails | undefined>;
      rawDetails: unknown;
      isError: boolean;
      structured: ParsedStructuredExit;
    }
  | undefined {
  if (!isPlainRecord(rawResult) || !Array.isArray(rawResult["content"])) {
    return undefined;
  }
  const rawDetails = rawResult["details"];
  const rawIsError = rawResult["isError"];
  if (
    (rawDetails !== undefined && !isPlainRecord(rawDetails)) ||
    (rawIsError !== undefined && typeof rawIsError !== "boolean")
  ) {
    return undefined;
  }
  const structured = _parseStructuredExitMetadata(
    rawResult["structuredContent"],
  );
  if (
    structured === undefined ||
    (structured.exitCode === 0 && rawIsError === true) ||
    (structured.exitCode > 0 && rawIsError !== true)
  ) {
    return undefined;
  }
  return {
    typedResult: rawResult as unknown as AgentToolResult<
      BashToolDetails | undefined
    >,
    rawDetails,
    isError: rawIsError === true,
    structured,
  };
}

/**
 * Validates resolved `createBashTool.execute` output strictly against
 * `structuredContent.exit_code` and `isError` consistency.
 *
 * Returns `undefined` when metadata is missing, malformed, or contradictory.
 */
export function validateResolvedBashResult(
  options: Readonly<ValidateResolvedBashOptions>,
): ValidatedResolvedBash | undefined {
  const envelope = _parseValidatedBashEnvelope(options.rawResult);
  if (envelope === undefined) {
    return undefined;
  }
  const { typedResult, rawDetails, isError, structured } = envelope;
  const detailsSpill = extractDetailsSpill(rawDetails);
  return {
    exitCode: structured.exitCode,
    isError,
    wasSilent: structured.output === "",
    isSpillRequired: _isSpillRequiredForResult({
      rawDetails,
      detailsSpill,
      structured,
      updateState: options.updateState,
    }),
    detailsSpillPath: detailsSpill.pathValue,
    sourceSpillPaths: _collectSourceSpillPaths({
      updateState: options.updateState,
      detailsPath: detailsSpill.pathValue,
      structuredPath: structured.spillPath,
    }),
    bashEvent: _createBashResultEvent({
      typedResult,
      toolCallId: options.toolCallId,
      command: options.command,
      isError,
    }),
  };
}

/** Classifies a thrown error that did not match timeout or abort status. */
function _classifyOtherThrownError(rawMessage: string): ClassifiedThrownError {
  const hasNoExitCode =
    rawMessage === _NO_EXIT_CODE_STATUS ||
    rawMessage.endsWith(`\n\n${_NO_EXIT_CODE_STATUS}`);
  if (hasNoExitCode) {
    return {
      failureKind: "invalid-status",
      reason: "Check terminated without an exit code.",
      rawMessage,
      hasParsedBody: true,
      hasFailedFooter: false,
    };
  }
  return {
    failureKind: "execution-error",
    reason: "Check execution failed unexpectedly.",
    rawMessage,
    hasParsedBody: false,
    hasFailedFooter: false,
  };
}

/**
 * Classifies a thrown `createBashTool.execute` error using M4's terminal
 * status helper and signal state. Never turns an exception into a pass.
 */
export function classifyThrownBashError(
  options: Readonly<{ error: unknown; isSignalAborted: boolean }>,
): ClassifiedThrownError {
  const rawMessage =
    options.error instanceof Error ? options.error.message : "";
  const parsed = parseTerminalStatus({ rawText: rawMessage, isError: true });
  if (parsed.kind === "timeout") {
    return {
      failureKind: "timeout",
      reason: `Check timed out after ${parsed.timeoutSeconds}s.`,
      rawMessage,
      hasParsedBody: true,
      hasFailedFooter:
        matchFailedTerminalFooter({ body: parsed.body }) !== undefined,
    };
  }
  if (parsed.kind === "abort" || options.isSignalAborted) {
    return {
      failureKind: "aborted",
      reason: "Check execution was aborted.",
      rawMessage,
      hasParsedBody: parsed.kind === "abort",
      hasFailedFooter:
        parsed.kind === "abort" &&
        matchFailedTerminalFooter({ body: parsed.body }) !== undefined,
    };
  }
  return _classifyOtherThrownError(rawMessage);
}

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

/** Verifies every retained spill in `results` matches identity, size, hash. */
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

/** Computes final `CheckSpillStatus` from retained metadata & expectation. */
async function _resolveSpillStatus(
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

/** Bridges a resolved check into `checkShell.finish` and sanitizes output. */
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
  const spill = await _resolveSpillStatus({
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

/** Bridges a thrown check into `checkShell.finish` and sanitizes output. */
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
  const spill = await _resolveSpillStatus({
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
