import { z } from "zod";
import type { Arm } from "../barePi/barePi.ts";
import type {
  OMITTED_REQUEST_FIELDS,
  SectionFingerprint,
} from "../baseline/baseline.ts";
import type {
  Execution,
  ObservedCount,
  ReasonCode,
} from "../evidence/schemas.ts";
import type {
  RelayRequestByteEvent,
  RelayRequestEndEvent,
  RelayRequestStartEvent,
} from "../relay/relay.ts";

/** Zod schema validating allowed tool names on initial requests. */
export const TOOL_NAME_SCHEMA = z.enum([
  "read",
  "bash",
  "edit",
  "write",
  "vcc_recall",
]);

/** Zod schema validating POSIX signal names reported on process exit. */
export const SIGNAL_SCHEMA = z.enum([
  "SIGINT",
  "SIGTERM",
  "SIGKILL",
  "SIGHUP",
  "SIGABRT",
]);

export type ToolName = z.infer<typeof TOOL_NAME_SCHEMA>;
export type OmittedField = (typeof OMITTED_REQUEST_FIELDS)[number];
export type SignalName = z.infer<typeof SIGNAL_SCHEMA>;

/** Options accepted by `measureInitial` and `createMeter`. */
export type MeasureInitialOptions = {
  arm?: Arm;
  packageDir?: string;
  cwd?: string;
};

/** Fingerprint of one serialized tool schema on the first request. */
export type InitialToolFingerprint = {
  name: ToolName;
  sha256: string;
  bytes: number;
};

/** Content-free first-request measurements matching `Resource` fields. */
export type InitialInput = {
  systemPromptSha256: string;
  systemPromptBytes: number;
  toolsSha256: string;
  toolsTotalBytes: number;
  sectionFingerprints: SectionFingerprint[];
  toolFingerprints: InitialToolFingerprint[];
  resourceByteCounts: {
    systemPromptBytes: number;
    toolsTotalBytes: number;
    addendumBytes: number;
    totalBytes: number;
  };
  effectiveRequestDefaults: {
    model: "inkling-2-mini-128k";
    stream: true;
    streamIncludeUsage: true;
    store: false;
    maxTokens: 32768;
  };
  omittedRequestFields: OmittedField[];
  taskBytes: number;
};

/** Process lifecycle facts reported by the supervisor before `finish()`. */
export type ProcessExitInfo = {
  exitCode: number | null;
  signal: SignalName | null;
  supervisorTimeout: boolean;
  nativeTimeout: boolean;
  stopConfirmed: boolean;
  drainFailed?: boolean;
  transportError?: boolean;
  launchError?: boolean;
};

/** Authoritative per-slot relay and pi JSON event accounting meter. */
export type Meter = {
  begin: (body: Uint8Array) => void;
  observe: (chunk: Uint8Array) => void;
  onRequestStart: (event: Readonly<RelayRequestStartEvent>) => void;
  onRequestBytes: (event: Readonly<RelayRequestByteEvent>) => void;
  onRequestEnd: (event: Readonly<RelayRequestEndEvent>) => void;
  markDeliveryCut: () => void;
  event: (line: string) => void;
  recordProcessExit: (info: Readonly<ProcessExitInfo>) => void;
  initial: () => InitialInput;
  finish: () => Execution;
  isComplete: () => boolean;
  getFailureReasons: () => ReasonCode[];
};

/** Extracted final upstream usage counts for one chat request. */
export type UpstreamUsageRecord = {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number | undefined;
  cacheWriteTokens: number | undefined;
};

/** Extracted pi `message_end` assistant usage counts. */
export type PiUsageRecord = {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  stopReason: string | undefined;
  afterDeliveryCut: boolean;
};

/** Per-request SSE/JSON stream parser and completion state. */
export type RequestTracker = {
  ordinal: number;
  isCompaction: boolean;
  decoder: TextDecoder;
  lineBuffer: string;
  sseDataLines: string[];
  currentSseEvent: string | undefined;
  rawJsonChunks: string[];
  sawSsePrefix: boolean;
  sawDoneMarker: boolean;
  sawMalformedFrame: boolean;
  sawStreamError: boolean;
  finalUsage: UpstreamUsageRecord | undefined;
  statusCode: number | undefined;
  interrupted: boolean;
  drained: boolean;
  drainFailed: boolean;
  error: boolean;
  closed: boolean;
};

/** Internal mutable accounting state backing a `Meter` instance. */
export type MeterState = {
  arm: Arm;
  options: Readonly<MeasureInitialOptions>;
  initialInput: InitialInput | undefined;
  initialError: boolean;
  deliveryCut: boolean;
  requests: RequestTracker[];
  activeRequest: RequestTracker | undefined;
  deliveredBytes: number;
  sawPiEvents: boolean;
  streamCorrupted: boolean;
  droppedEvents: boolean;
  turnOrdinal: number;
  turnStarts: number;
  compactionStarts: number;
  compactionEnds: number;
  compactionInProgress: boolean;
  seenAssistantKeys: Set<string>;
  assistantTurns: number;
  lastStopReason: string | undefined;
  sawGuardAbort: boolean;
  sawTerminalAgentEvent: boolean;
  sawAgentSettledAborted: boolean;
  agentEndAssistantCount: number | undefined;
  piAssistantUsages: PiUsageRecord[];
  requestedCallKeys: Set<string>;
  startedCallKeys: Set<string>;
  endedCallKeys: Set<string>;
  blockedCallKeys: Set<string>;
  failedCallKeys: Set<string>;
  guardCallKeys: Set<string>;
  editCallKeys: Set<string>;
  toolAccountingInconsistent: boolean;
  errors: number;
  lastBeginBodyRef: Uint8Array | undefined;
  lastObserveChunkRef: Uint8Array | undefined;
  lastObserveDelivered: boolean;
  processExit: ProcessExitInfo | undefined;
  lastFailureReasons: ReasonCode[];
};

/** Reconciled token counters and stream fault flags across all requests. */
export type TokenAccountingSummary = {
  firstPromptTokens: ObservedCount;
  inputTokens: ObservedCount;
  cacheReadTokens: ObservedCount;
  cacheWriteTokens: ObservedCount;
  outputTokens: ObservedCount;
  hasConflict: boolean;
  missingUsage: boolean;
  anyDrainFailed: boolean;
  anyTransportError: boolean;
  anyMalformedFrame: boolean;
};

/** Returns a valid non-negative integer or `undefined`. */
export function asNonNegInt(value: unknown): number | undefined {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    Number.isFinite(value) &&
    value >= 0
    ? value
    : undefined;
}
