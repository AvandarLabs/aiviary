import type { ClientRequest, IncomingMessage, Server } from "node:http";
import type { Socket } from "node:net";
import type { Arm } from "../barePi/barePi.ts";

/** Pinned, validated local upstream target resolved at preflight. */
export type PinnedLocalUpstream = {
  address: string;
  family: 4 | 6;
  port: number;
  hostHeader: string;
};

/** Injectable DNS lookup function used by `getLocalUpstreamFromUrl`. */
export type LocalLookupFn = (
  hostname: string,
) => Promise<Array<{ address: string; family: number }>>;

/** Notification emitted when an approved chat request starts forwarding. */
export type RelayRequestStartEvent = {
  requestOrdinal: number;
  body: Uint8Array;
  isInitial: boolean;
};

/** Notification emitted for each upstream chat response chunk observed. */
export type RelayRequestByteEvent = {
  requestOrdinal: number;
  chunk: Uint8Array;
  delivered: boolean;
};

/** Typed notification emitted once when an upstream chat request terminates. */
export type RelayRequestEndEvent = {
  requestOrdinal: number;
  statusCode: number;
  interrupted: boolean;
  drained: boolean;
  drainFailed: boolean;
  error: boolean;
};

/** Permitted POSIX modes for the supervisor-owned per-slot Unix socket. */
export type RelaySocketMode = 0o600 | 0o660;

/** Configuration options for `startRelay`. */
export type StartRelayOptions = {
  upstream: URL;
  arm: Arm;
  begin: (body: Uint8Array) => void;
  observe: (chunk: Uint8Array) => void;
  onRequestStart?: (event: Readonly<RelayRequestStartEvent>) => void;
  onRequestBytes?: (event: Readonly<RelayRequestByteEvent>) => void;
  onRequestEnd?: (event: Readonly<RelayRequestEndEvent>) => void;
  socketPath?: string;
  socketMode?: RelaySocketMode;
  listenHost?: "127.0.0.1" | "0.0.0.0";
  listenPort?: number;
  authToken?: string;
  packageDir?: string;
  cwd?: string;
  root?: string;
  drainTimeoutMs?: number;
  lookup?: LocalLookupFn;
  validateInitialRequest?: (request: unknown) => void;
};

/** Supervised Ollama relay handle returned by `startRelay`. */
export type Relay = {
  readonly url: URL | undefined;
  readonly socketPath: string | undefined;
  readonly authToken: string | undefined;
  readonly upstreamHost: string;
  readonly upstreamPort: number;
  cutDelivery: () => void;
  drain: () => Promise<void>;
  close: () => Promise<void>;
  isDeliveryCut: () => boolean;
};

/** Minimal writable HTTP response contract used by relay handlers. */
export type RelayWritableResponse = {
  destroyed: boolean;
  writableEnded: boolean;
  writableFinished?: boolean;
  headersSent: boolean;
  socket: Socket | null;
  writeHead: (
    statusCode: number,
    headers?: Readonly<Record<string, string>>,
  ) => unknown;
  write: (
    chunk: Buffer | string,
    callback?: (error?: Error | null) => void,
  ) => boolean;
  end: (chunk?: Buffer | string) => unknown;
  destroy: () => unknown;
  on: (
    event: "drain" | "close" | "finish" | "error",
    listener: () => void,
  ) => unknown;
  once: (
    event: "drain" | "close" | "finish" | "error",
    listener: () => void,
  ) => unknown;
  off: (
    event: "drain" | "close" | "finish" | "error",
    listener: () => void,
  ) => unknown;
};

/** Single pending post-`[DONE]` waiter awaiting active upstream EOF. */
export type PendingPostDoneWaiter = {
  response: RelayWritableResponse;
  onCut: () => void;
};

/** Internal mutable tracking record for one in-flight upstream chat request. */
export type ActiveChatState = {
  requestOrdinal: number;
  upstreamReq: ClientRequest;
  upstreamRes: IncomingMessage | undefined;
  responseSocket: Socket | undefined;
  donePromise: Promise<void>;
  doneSentinelDelivered: boolean;
  onSettledWake: (() => void) | undefined;
  onCut: () => void;
  onDrainTimeout: () => void;
};

/** Internal mutable runtime state for a running supervised relay server. */
export type RelayState = {
  pinned: PinnedLocalUpstream;
  options: Readonly<StartRelayOptions>;
  server: Server;
  socketPath: string | undefined;
  authToken: string | undefined;
  clientSockets: Set<Socket>;
  activeChat: ActiveChatState | undefined;
  chatClaimed: boolean;
  pendingPostDoneWaiter: PendingPostDoneWaiter | undefined;
  completedChatCount: number;
  nextRequestOrdinal: number;
  deliveryCut: boolean;
  closed: boolean;
  revokePromise: Promise<void> | undefined;
};

/** Internal summary reported when an upstream chat request completes. */
export type FinishChatSummary = {
  statusCode: number;
  interrupted: boolean;
  endedCleanly: boolean;
  drainTimedOut: boolean;
  error: boolean;
};
