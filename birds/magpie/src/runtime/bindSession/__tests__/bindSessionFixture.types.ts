import type {
  ExtensionAPI,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import type { vi } from "vitest";
import type { LockedModelCandidate } from "../../../model/restoreMagpieModel/restoreMagpieModel.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import type {
  SessionCheckRequest,
  SessionOwner,
} from "../../session/session.ts";
import type {
  BoundExtensionHandle,
  ReportRuntimeError,
} from "../bindSession.ts";

export type FakeEventHandler = (event: unknown, ctx: unknown) => unknown;

export type Deferred<TValue> = {
  promise: Promise<TValue>;
  resolve: (value: TValue) => void;
  reject: (reason?: unknown) => void;
};

export type FakeExtensionHarness = {
  pi: ExtensionAPI;
  handlers: Map<string, FakeEventHandler>;
  setModel: ReturnType<typeof vi.fn<(model: unknown) => Promise<boolean>>>;
  emit: (event: string, payload: unknown, ctx: unknown) => Promise<unknown>;
};

export type FakeContextOptions = {
  mode?: "tui" | "rpc" | "json" | "print";
  initialModel?: LockedModelCandidate | undefined;
  scopedModels?: ReadonlyArray<Readonly<{ model: LockedModelCandidate }>>;
  sessionDir?: string;
  signal?: AbortSignal;
};

export type FakeContextHandle = {
  ctx: Record<string, unknown>;
  getModel: () => LockedModelCandidate | undefined;
  setActiveModel: (nextModel: LockedModelCandidate | undefined) => void;
  setSignal: (nextSignal: AbortSignal | undefined) => void;
  abort: ReturnType<typeof vi.fn<() => void>>;
  shutdown: ReturnType<typeof vi.fn<() => void>>;
  notify: ReturnType<typeof vi.fn<(message: string, type?: string) => void>>;
  setStatus: ReturnType<
    typeof vi.fn<(key: string, text: string | undefined) => void>
  >;
};

export type RecordedFetchRequest = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
};

export type StartedHarnessOptions = {
  mode?: "tui" | "rpc" | "json" | "print";
  check?: (request: Readonly<SessionCheckRequest>) => Promise<ReadinessResult>;
};

export type StartedBindHarness = {
  owner: SessionOwner;
  ext: FakeExtensionHarness;
  ctxHandle: FakeContextHandle;
  handle: BoundExtensionHandle;
  requests: RecordedFetchRequest[];
  check: ReturnType<
    typeof vi.fn<
      (request: Readonly<SessionCheckRequest>) => Promise<ReadinessResult>
    >
  >;
  reportError: ReturnType<typeof vi.fn<ReportRuntimeError>>;
  onOneShotFailure: ReturnType<typeof vi.fn<() => void>>;
};

export type StartedSessionCore = Omit<StartedBindHarness, "requests">;

export type EmitVerifiedTurnOptions = {
  ext: Readonly<FakeExtensionHarness>;
  ctx: Record<string, unknown>;
  content?: string;
  payload?: Readonly<Record<string, unknown>>;
  outgoingPayload?: Readonly<Record<string, unknown>>;
  stripHeader?: boolean;
  promptTokens?: number;
  chunkModels?: ReadonlyArray<string | undefined>;
  messageOverrides?: Readonly<Record<string, unknown>>;
};

export type RealProviderHarness = StartedSessionCore & {
  modelRuntime: ModelRuntime;
  model: NonNullable<ReturnType<ModelRuntime["getModel"]>>;
  baseFetchCalls: number[];
};

export type RealProviderAttemptOptions = {
  harness: Readonly<RealProviderHarness>;
  prompt: string;
  headers?: Readonly<Record<string, string>>;
  maxRetries?: number;
  signal?: AbortSignal;
  onStreamChunk?: (data: unknown) => void;
};

export type RealProviderCallbacks = {
  onPayload: (payload: unknown) => Promise<undefined>;
  onResponse: (response: {
    status: number;
    headers: Record<string, string>;
  }) => Promise<void>;
  onProviderStreamEvent: (
    data: unknown,
    currentModel: { provider: string; api: string; id: string },
  ) => Promise<void>;
};

export type RealProviderMessage = Awaited<
  ReturnType<ModelRuntime["completeSimple"]>
>;

export type FinalAssistantOutcome = {
  stopReason?: string;
  content?: readonly unknown[];
  errorMessage?: string;
};

export type GatedFinishScenarioResult = {
  harness: RealProviderHarness;
  runAbort: AbortController;
  providerMessage: RealProviderMessage;
  finalAssistant: FinalAssistantOutcome;
  deliveredChunks: number;
};

export type GatedSseOptions = {
  finishChunk: string;
  usageChunk: string | undefined;
  releaseUsage: Promise<void>;
  signal: AbortSignal | undefined;
  onChunkDelivered: () => void;
};

export type GatedFinishHarnessOptions = {
  finishChunk: string;
  usageChunk?: string;
  followUpPromptTokens?: number;
};

export type GatedFinishScenarioOptions = {
  finishChunk: string;
  usageChunk?: string;
  prompt: string;
  signalMode?: "omitted" | "linked";
  shouldAbortOnChunk?: boolean;
  shouldLinkContextAbort?: boolean;
  aborted?: boolean;
};
