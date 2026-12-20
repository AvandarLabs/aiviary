import { timingSafeEqual } from "node:crypto";
import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { isAbsolute } from "node:path";
import { getErrorCode } from "../shared/fsNoFollow.ts";
import { handleChatRequest } from "./chatStream/chatStream.ts";
import {
  assertSafeRequestHeaders,
  RELAY_AUTH_TOKEN_HEADER,
} from "./headers.ts";
import type {
  PinnedLocalUpstream,
  Relay,
  RelayState,
  StartRelayOptions,
} from "./relayTypes.ts";
import {
  getLocalUpstreamFromUrl,
  handleTagsRequest,
  sendJsonError,
} from "./upstream.ts";

const DEFAULT_DRAIN_TIMEOUT_MS = 600_000 as const;
const MIN_AUTH_TOKEN_LENGTH = 32;
const ALLOWED_LISTEN_HOSTS = new Set(["127.0.0.1", "0.0.0.0"]);
const ALLOWED_SOCKET_MODES = new Set([0o600, 0o660]);

/** Checks per-slot `X-Magpie-Relay-Token` header in constant time. */
function _hasValidRelayToken(
  state: RelayState,
  request: IncomingMessage,
): boolean {
  if (state.authToken === undefined) {
    return true;
  }
  const rawHeader = request.headers[RELAY_AUTH_TOKEN_HEADER];
  if (typeof rawHeader !== "string" || rawHeader === "") {
    return false;
  }
  const actual = Buffer.from(rawHeader, "utf8");
  const expected = Buffer.from(state.authToken, "utf8");
  if (actual.byteLength !== expected.byteLength) {
    return false;
  }
  return timingSafeEqual(actual, expected);
}

/** Routes incoming relay HTTP requests, rejecting unapproved targets. */
async function _handleIncomingRequest(
  state: RelayState,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  if (state.deliveryCut || state.closed) {
    sendJsonError(response, 503, "relay_closed");
    return;
  }
  if (!_hasValidRelayToken(state, request)) {
    sendJsonError(response, 403, "invalid_relay_token");
    return;
  }
  try {
    assertSafeRequestHeaders(request);
  } catch {
    sendJsonError(response, 400, "disallowed_headers");
    return;
  }
  if (request.method === "GET" && request.url === "/api/tags") {
    await handleTagsRequest(state, request, response);
    return;
  }
  if (request.method === "POST" && request.url === "/v1/chat/completions") {
    await handleChatRequest(state, request, response);
    return;
  }
  sendJsonError(response, 403, "route_or_method_denied");
}

/** Ensures a per-slot Unix socket path is clean and unoccupied. */
async function _assertFreshSocketPath(socketPath: string): Promise<void> {
  if (
    socketPath === "" ||
    socketPath.includes("\0") ||
    !isAbsolute(socketPath)
  ) {
    throw new Error("Relay socketPath must be a non-empty absolute path.");
  }
  if (socketPath.split(/[/\\]/).includes("..")) {
    throw new Error("Relay socketPath must not contain '..' segments.");
  }
  try {
    await lstat(socketPath);
    throw new Error(
      `Refusing to reuse existing relay socket path: ${socketPath}`,
    );
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
}

/** Closes the listening endpoint and unlinks the Unix socket if present. */
function _revokeListeningEndpoint(state: RelayState): Promise<void> {
  if (state.revokePromise !== undefined) {
    return state.revokePromise;
  }
  state.revokePromise = new Promise<void>((resolvePromise) => {
    state.server.close(() => {
      resolvePromise();
    });
  }).then(async () => {
    if (state.socketPath !== undefined) {
      await unlink(state.socketPath).catch(() => {});
    }
  });
  return state.revokePromise;
}

/** Validates that `socketMode` is strictly `0o600` or `0o660`. */
function _assertSafeSocketMode(socketMode: number | undefined): number {
  const mode = socketMode ?? 0o600;
  if (!ALLOWED_SOCKET_MODES.has(mode)) {
    throw new Error(
      `Disallowed relay socketMode ${mode.toString(8)}; only 0600 or 0660 permissions are permitted.`,
    );
  }
  return mode;
}

/** Validates TCP host/port/authToken options, failing closed on 0.0.0.0. */
function _buildTcpListenOptions(options: Readonly<StartRelayOptions>): {
  host: "127.0.0.1" | "0.0.0.0";
  port: number;
  authToken: string | undefined;
} {
  const host = options.listenHost ?? "127.0.0.1";
  if (!ALLOWED_LISTEN_HOSTS.has(host)) {
    throw new Error(`Disallowed relay listenHost: ${host}`);
  }
  const port = options.listenPort ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid relay listenPort: ${port}`);
  }
  const authToken = options.authToken;
  if (authToken !== undefined && authToken.length < MIN_AUTH_TOKEN_LENGTH) {
    throw new Error(
      `Relay authToken must be at least ${MIN_AUTH_TOKEN_LENGTH} characters.`,
    );
  }
  if (host === "0.0.0.0" && authToken === undefined) {
    throw new Error("Binding relay to 0.0.0.0 requires authToken.");
  }
  return { host, port, authToken };
}

/** Binds the relay HTTP server to a per-slot Unix socket or TCP endpoint. */
async function _listenRelayServer(
  server: Server,
  options: Readonly<StartRelayOptions>,
): Promise<URL | undefined> {
  if (options.socketPath !== undefined) {
    const mode = _assertSafeSocketMode(options.socketMode);
    await _assertFreshSocketPath(options.socketPath);
    await new Promise<void>((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(options.socketPath, () => {
        server.off("error", reject);
        resolvePromise();
      });
    });
    await chmod(options.socketPath, mode);
    return undefined;
  }
  const tcp = _buildTcpListenOptions(options);
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(tcp.port, tcp.host, () => {
      server.off("error", reject);
      resolvePromise();
    });
  });
  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    throw new Error("Expected TCP address for host relay.");
  }
  return new URL(`http://127.0.0.1:${addr.port}`);
}

/** Cuts downstream delivery immediately and revokes the task endpoint. */
function _cutRelayDelivery(
  state: RelayState,
  options: Readonly<{ forceDestroyWaiter?: boolean }> = {},
): void {
  const alreadyCut = state.deliveryCut;
  state.deliveryCut = true;
  const activeSocket = state.activeChat?.responseSocket;
  if (!alreadyCut) {
    state.activeChat?.onCut();
  }
  const waiter = state.pendingPostDoneWaiter;
  state.pendingPostDoneWaiter = undefined;
  const waiterSocket = waiter?.response.socket ?? undefined;
  const preservedSocket =
    options.forceDestroyWaiter !== true &&
    waiterSocket !== undefined &&
    waiterSocket !== activeSocket
      ? waiterSocket
      : undefined;
  if (waiter !== undefined) {
    waiter.onCut();
  }
  [...state.clientSockets].forEach((socket) => {
    if (socket !== preservedSocket && !socket.destroyed) {
      socket.destroy();
    }
  });
  if (options.forceDestroyWaiter === true) {
    state.clientSockets.clear();
  }
  void _revokeListeningEndpoint(state);
}

/** Waits for any in-flight upstream stream to drain within the cap. */
async function _drainActiveChat(state: RelayState): Promise<void> {
  const active = state.activeChat;
  if (active === undefined) {
    return;
  }
  const timeoutMs = state.options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      active.donePromise,
      new Promise<never>((_resolvePromise, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Upstream drain timed out after ${timeoutMs} ms.`));
          active.onDrainTimeout();
          active.upstreamReq.destroy();
          active.upstreamRes?.destroy();
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

/** Creates the initial mutable `RelayState` for a bound relay server. */
function _createInitialRelayState(
  pinned: Readonly<PinnedLocalUpstream>,
  options: Readonly<StartRelayOptions>,
  server: Server,
): RelayState {
  return {
    pinned,
    options,
    server,
    socketPath: options.socketPath,
    authToken: options.authToken,
    clientSockets: new Set<Socket>(),
    activeChat: undefined,
    chatClaimed: false,
    pendingPostDoneWaiter: undefined,
    completedChatCount: 0,
    nextRequestOrdinal: 0,
    deliveryCut: false,
    closed: false,
    revokePromise: undefined,
  };
}

/** Builds the public `Relay` control handle backed by `state`. */
function _createRelayHandle(state: RelayState, url: URL | undefined): Relay {
  return {
    url,
    socketPath: state.options.socketPath,
    authToken: state.authToken,
    upstreamHost: state.pinned.address,
    upstreamPort: state.pinned.port,
    cutDelivery: () => {
      _cutRelayDelivery(state);
    },
    drain: () => {
      return _drainActiveChat(state);
    },
    close: async () => {
      state.closed = true;
      _cutRelayDelivery(state, { forceDestroyWaiter: true });
      state.activeChat?.upstreamReq.destroy();
      state.activeChat?.upstreamRes?.destroy();
      await _revokeListeningEndpoint(state);
    },
    isDeliveryCut: () => {
      return state.deliveryCut;
    },
  };
}

/**
 * Starts the supervised Ollama relay pinned to a verified local upstream.
 * Exposes only filtered `GET /api/tags` and strictly validated serial
 * `POST /v1/chat/completions`, preserving exact forwarded bytes and supporting
 * independent delivery cutoff (`cutDelivery`) and upstream measurement drain.
 *
 * @param options Upstream URL, arm identity, callbacks, and socket options.
 * @returns Running `Relay` control handle.
 */
export async function startRelay(
  options: Readonly<StartRelayOptions>,
): Promise<Relay> {
  const pinned = await getLocalUpstreamFromUrl(options.upstream, {
    lookup: options.lookup,
  });
  const server = createServer();
  const state = _createInitialRelayState(pinned, options, server);
  server.on("connection", (socket) => {
    state.clientSockets.add(socket);
    socket.once("close", () => {
      state.clientSockets.delete(socket);
    });
  });
  server.on("request", (request, response) => {
    void _handleIncomingRequest(state, request, response).catch(() => {
      sendJsonError(response, 500, "relay_internal_error");
    });
  });
  const url = await _listenRelayServer(server, options);
  return _createRelayHandle(state, url);
}
