import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Dispatcher } from "undici";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import type {
  ChildSession,
  SessionCheckRequest,
} from "../../session/session.ts";
import type { ChatModelCheckResult } from "../chatTransport.ts";

/** Snapshot of an intercepted provider fetch call in transport tests. */
export type RecordedProviderCall = {
  url: string;
  method: string;
  headers: Record<string, string>;
  bodyText: string;
  redirect: RequestInit["redirect"];
  dispatcher: unknown;
  signal: AbortSignal | undefined;
  requestBodyUsedBeforeFetch: boolean | undefined;
};

/** Snapshot of an HTTP request received by a loopback test server. */
export type RecordedHttpHit = {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  bodyText: string;
};

/** Callback handling one recorded HTTP request on a loopback test server. */
export type ProviderResponder = (
  hit: Readonly<RecordedHttpHit>,
  response: ServerResponse,
) => Promise<void> | void;

/** Running ephemeral loopback HTTP server handle. */
export type StartedServer = {
  server: Server;
  port: number;
  url: string;
};

/** Externally controllable deferred promise for async transport tests. */
export type Deferred<TValue> = {
  promise: Promise<TValue>;
  resolve: (value: TValue) => void;
  reject: (reason?: unknown) => void;
};

/** Started child session wrapped with check-count spies for tests. */
export type HarnessSession = {
  session: ChildSession;
  getChecksBeforeAttempts: () => number;
  getCompleteCalls: () => number;
  setCheckHandler: (
    handler: (
      request: Readonly<SessionCheckRequest>,
    ) => Promise<ReadinessResult> | ReadinessResult,
  ) => void;
};

/** Options for creating a capturing fetch redirecting to a local test port. */
export type CapturingFetchOptions = {
  providerPort: number;
  defaultDispatcher?: Dispatcher;
  overrideProviderCall?: (
    call: Readonly<RecordedProviderCall>,
  ) => Promise<Response> | Response | undefined;
};

/** Four-server loopback test harness for provider, sink, proxy, and ext. */
export type TestHarness = {
  providerServer: StartedServer;
  sinkServer: StartedServer;
  proxyServer: StartedServer;
  unrelatedServer: StartedServer;
  providerHits: RecordedHttpHit[];
  sinkRequests: RecordedHttpHit[];
  proxyRequests: RecordedHttpHit[];
  unrelatedRequests: RecordedHttpHit[];
  setProviderResponder: (responder: ProviderResponder) => void;
  setUnrelatedResponder: (responder: ProviderResponder) => void;
  resetCounters: () => void;
};

/** Options for starting a loopback HTTP server in transport tests. */
export type StartHttpServerOptions = {
  onRequest: (request: IncomingMessage, response: ServerResponse) => void;
  onConnect?: (
    request: IncomingMessage,
    clientSocket: Socket,
    head: Buffer,
  ) => void;
};

/** Options for writing a synthetic OpenAI SSE 200 response. */
export type WriteSseOptions = {
  response: ServerResponse;
  content?: string;
  promptTokens?: number;
};

/** One negative-case input asserted by forbidden-request transport tests. */
export type ForbiddenRequestCase = {
  name: string;
  url: string;
  method?: string;
  body?: RequestInit["body"];
  checkModel?: () => ChatModelCheckResult;
  forbiddenLeak?: string;
};
