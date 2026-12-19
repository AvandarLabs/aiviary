import { chmod, lstat, unlink } from "node:fs/promises";
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http";
import type {
  IncomingMessage,
  Server as HttpServer,
  ServerResponse,
} from "node:http";
import { createConnection, createServer as createNetServer } from "node:net";
import type { Server as NetServer, Socket } from "node:net";
import { isAbsolute, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  assertSafeRequestHeaders,
  RELAY_AUTH_TOKEN_HEADER,
} from "./headers.ts";

const DEFAULT_LISTEN_HOST = "127.0.0.1" as const;
const DEFAULT_LISTEN_PORT = 11434 as const;
const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);
const ALLOWED_UPSTREAM_HOSTS = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "[::1]",
  "host.docker.internal",
]);

/** Configuration for starting a container-side relay forwarder (Unix or authenticated HTTP TCP). */
export type LoopbackForwarderOptions = {
  socketPath?: string;
  listenSocketPath?: string;
  upstreamUrl?: string;
  authToken?: string;
  listenHost?: string;
  listenPort?: number;
};

/** Running forwarder handle exposing bound endpoint details and idempotent `close()`. */
export type LoopbackForwarder = {
  readonly host: string;
  readonly port: number;
  readonly url: URL;
  readonly socketPath: string | undefined;
  close: () => Promise<void>;
};

const FORWARDER_OPTIONS_SCHEMA = z.strictObject({
  socketPath: z.string().min(1).optional(),
  listenSocketPath: z.string().min(1).optional(),
  upstreamUrl: z.string().min(1).optional(),
  authToken: z.string().min(1).optional(),
  listenHost: z.enum(["127.0.0.1", "::1"]).default(DEFAULT_LISTEN_HOST),
  listenPort: z.number().int().min(0).max(65535).default(DEFAULT_LISTEN_PORT),
});

/** Validates that a Unix socket path is absolute with no traversal or NUL bytes. */
function _assertCleanSocketPath(socketPath: string): void {
  if (
    socketPath === "" ||
    socketPath.includes("\0") ||
    !isAbsolute(socketPath)
  ) {
    throw new Error("Forwarder socketPath must be a non-empty absolute path.");
  }
  if (socketPath.split(/[/\\]/).includes("..")) {
    throw new Error("Forwarder socketPath must not contain '..' segments.");
  }
}

/** Rejects a symlink or non-socket at `socketPath` if it already exists. */
async function _assertSocketPathNotSymlink(socketPath: string): Promise<void> {
  try {
    const stats = await lstat(socketPath);
    if (stats.isSymbolicLink()) {
      throw new Error("Forwarder refuses symlink socketPath.");
    }
    if (!stats.isSocket()) {
      throw new Error("Forwarder socketPath is not a Unix domain socket.");
    }
  } catch (error: unknown) {
    const code =
      typeof error === "object" && error !== null && "code" in error
        ? (error as { code?: unknown }).code
        : undefined;
    if (code === "ENOENT") {
      return;
    }
    throw error;
  }
}

/** Validates an HTTP TCP host-relay URL targeting only local/Docker host-gateway. */
function _parseSafeUpstreamUrl(rawUrl: string): {
  hostname: string;
  port: number;
  hostHeader: string;
} {
  const parsed = new URL(rawUrl);
  if (
    parsed.protocol !== "http:" ||
    parsed.username !== "" ||
    parsed.password !== "" ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new Error(
      "Forwarder upstreamUrl must be a plain http://host:port origin.",
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  if (!ALLOWED_UPSTREAM_HOSTS.has(hostname)) {
    throw new Error(`Disallowed forwarder upstream host: ${hostname}`);
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(
      "Forwarder upstreamUrl requires an explicit port (1..65535).",
    );
  }
  return { hostname, port, hostHeader: parsed.host };
}

/** Bridges one loopback TCP socket to a Unix domain socket with clean teardown. */
function _bridgeTcpToUnix(
  client: Socket,
  socketPath: string,
  tracked: Set<Socket>,
): void {
  const upstream = createConnection({ path: socketPath });
  tracked.add(client);
  tracked.add(upstream);
  const cleanup = (): void => {
    tracked.delete(client);
    tracked.delete(upstream);
    if (!client.destroyed) {
      client.destroy();
    }
    if (!upstream.destroyed) {
      upstream.destroy();
    }
  };
  client.on("error", cleanup);
  upstream.on("error", cleanup);
  client.on("close", cleanup);
  upstream.on("close", cleanup);
  client.pipe(upstream);
  upstream.pipe(client);
}

/** Builds clean outbound headers for authenticated host-relay forwarding. */
function _buildForwardHeaders(
  req: IncomingMessage,
  hostHeader: string,
  authToken: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {
    host: hostHeader,
    connection: "close",
  };
  const copyKeys = [
    "content-type",
    "content-length",
    "accept",
    "transfer-encoding",
  ] as const;
  copyKeys.forEach((key) => {
    const value = req.headers[key];
    if (typeof value === "string" && value !== "") {
      headers[key] = value;
    }
  });
  if (authToken !== undefined) {
    headers[RELAY_AUTH_TOKEN_HEADER] = authToken;
  }
  return headers;
}

/** Sends a minimal JSON error response from the outer HTTP forwarder. */
function _sendForwarderError(
  res: ServerResponse,
  statusCode: number,
  code: string,
): void {
  if (res.destroyed || res.writableEnded) {
    return;
  }
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const payload = Buffer.from(JSON.stringify({ error: code }), "utf8");
  res.writeHead(statusCode, {
    "content-type": "application/json",
    "content-length": String(payload.byteLength),
    connection: "close",
  });
  res.end(payload);
}

/** Streams an upstream response to `res` and aborts cleanly on cutoff/error. */
function _pipeUpstreamResponse(
  upstreamRes: IncomingMessage,
  res: ServerResponse,
): void {
  if (res.destroyed) {
    upstreamRes.destroy();
    return;
  }
  const abortDownstream = (): void => {
    if (!res.destroyed) {
      res.destroy();
    }
  };
  upstreamRes.once("aborted", abortDownstream);
  upstreamRes.once("close", () => {
    if (!upstreamRes.complete) {
      abortDownstream();
    }
  });
  res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
  void pipeline(upstreamRes, res).catch(() => {
    if (!res.destroyed) {
      res.destroy();
    }
    if (!upstreamRes.destroyed) {
      upstreamRes.destroy();
    }
  });
}

/** Proxies one HTTP request to the authenticated host TCP relay without buffering. */
function _forwardHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  target: Readonly<{ hostname: string; port: number; hostHeader: string }>,
  authToken: string | undefined,
): void {
  try {
    assertSafeRequestHeaders(req);
  } catch {
    _sendForwarderError(res, 400, "disallowed_headers");
    return;
  }
  const upstreamReq = httpRequest({
    hostname: target.hostname,
    port: target.port,
    method: req.method ?? "GET",
    path: req.url ?? "/",
    agent: false,
    headers: _buildForwardHeaders(req, target.hostHeader, authToken),
  });
  upstreamReq.on("response", (upstreamRes) => {
    _pipeUpstreamResponse(upstreamRes, res);
  });
  upstreamReq.on("error", () => {
    req.unpipe(upstreamReq);
    _sendForwarderError(res, 502, "relay_unreachable");
  });
  const abortUpstream = (): void => {
    upstreamReq.destroy();
  };
  req.on("aborted", abortUpstream);
  req.on("error", abortUpstream);
  res.once("error", abortUpstream);
  res.once("close", () => {
    if (!res.writableEnded) {
      abortUpstream();
    }
  });
  req.pipe(upstreamReq);
}

/** Listens on a validated loopback host and port, returning the bound port. */
async function _listenTcpServer(
  server: NetServer | HttpServer,
  host: string,
  port: number,
): Promise<number> {
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Expected TCP bind address for loopback forwarder.");
  }
  return address.port;
}

/** Listens on a clean private Unix socket path (`0600`) inside the container VM. */
async function _listenUnixHttpServer(
  server: HttpServer,
  listenSocketPath: string,
): Promise<void> {
  _assertCleanSocketPath(listenSocketPath);
  await _assertSocketPathNotSymlink(listenSocketPath);
  await unlink(listenSocketPath).catch(() => {});
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(listenSocketPath, () => {
      server.off("error", reject);
      resolvePromise();
    });
  });
  await chmod(listenSocketPath, 0o600);
}

/** Closes the server, destroys tracked sockets, and unlinks any owned listen socket. */
function _createForwarderCloser(
  server: NetServer | HttpServer,
  tracked: Set<Socket>,
  listenSocketPath?: string,
): () => Promise<void> {
  let closed = false;
  return () => {
    if (closed) {
      return Promise.resolve();
    }
    closed = true;
    tracked.forEach((socket) => {
      if (!socket.destroyed) {
        socket.destroy();
      }
    });
    tracked.clear();
    return new Promise<void>((resolvePromise) => {
      server.close(() => {
        if (listenSocketPath !== undefined) {
          void unlink(listenSocketPath)
            .catch(() => {})
            .finally(resolvePromise);
          return;
        }
        resolvePromise();
      });
    });
  };
}

/** Starts an HTTP forwarder targeting an authenticated host TCP relay. */
async function _startHttpForwarder(
  parsed: Readonly<z.infer<typeof FORWARDER_OPTIONS_SCHEMA>>,
): Promise<LoopbackForwarder> {
  const target = _parseSafeUpstreamUrl(parsed.upstreamUrl ?? "");
  const tracked = new Set<Socket>();
  const server = createHttpServer((req, res) => {
    _forwardHttpRequest(req, res, target, parsed.authToken);
  });
  server.on("connection", (socket) => {
    tracked.add(socket);
    socket.once("close", () => {
      tracked.delete(socket);
    });
  });
  if (parsed.listenSocketPath !== undefined) {
    await _listenUnixHttpServer(server, parsed.listenSocketPath);
    return {
      host: "unix",
      port: 0,
      url: new URL("http://127.0.0.1"),
      socketPath: parsed.listenSocketPath,
      close: _createForwarderCloser(server, tracked, parsed.listenSocketPath),
    };
  }
  const boundPort = await _listenTcpServer(
    server,
    parsed.listenHost,
    parsed.listenPort,
  );
  const hostLiteral = parsed.listenHost.includes(":")
    ? `[${parsed.listenHost}]`
    : parsed.listenHost;
  return {
    host: parsed.listenHost,
    port: boundPort,
    url: new URL(`http://${hostLiteral}:${boundPort}`),
    socketPath: undefined,
    close: _createForwarderCloser(server, tracked),
  };
}

/**
 * Starts a container-side loopback or in-VM Unix forwarder bridging either
 * loopback TCP to a per-slot Unix socket or to an authenticated host TCP relay
 * (injecting `X-Magpie-Relay-Token`).
 *
 * @param options Forwarder target (`socketPath` or `upstreamUrl`) and bind options.
 * @returns Running `LoopbackForwarder` handle.
 */
export async function startLoopbackForwarder(
  options: Readonly<LoopbackForwarderOptions>,
): Promise<LoopbackForwarder> {
  const parsed = FORWARDER_OPTIONS_SCHEMA.parse({
    socketPath: options.socketPath,
    listenSocketPath: options.listenSocketPath,
    upstreamUrl: options.upstreamUrl,
    authToken: options.authToken,
    listenHost: options.listenHost ?? DEFAULT_LISTEN_HOST,
    listenPort: options.listenPort ?? DEFAULT_LISTEN_PORT,
  });
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.listenHost)) {
    throw new Error("Forwarder may only listen on a loopback address.");
  }
  if (parsed.upstreamUrl !== undefined) {
    return _startHttpForwarder(parsed);
  }
  if (parsed.socketPath === undefined) {
    throw new Error("Forwarder requires either socketPath or upstreamUrl.");
  }
  _assertCleanSocketPath(parsed.socketPath);
  await _assertSocketPathNotSymlink(parsed.socketPath);
  const tracked = new Set<Socket>();
  const server = createNetServer((client) => {
    _bridgeTcpToUnix(client, parsed.socketPath ?? "", tracked);
  });
  const boundPort = await _listenTcpServer(
    server,
    parsed.listenHost,
    parsed.listenPort,
  );
  const hostLiteral = parsed.listenHost.includes(":")
    ? `[${parsed.listenHost}]`
    : parsed.listenHost;
  return {
    host: parsed.listenHost,
    port: boundPort,
    url: new URL(`http://${hostLiteral}:${boundPort}`),
    socketPath: undefined,
    close: _createForwarderCloser(server, tracked),
  };
}

/** Parses an optional `--port` string as an integer in 0..65535. */
function _parsePortFlag(rawPort: string | undefined): number {
  if (rawPort === undefined) {
    return DEFAULT_LISTEN_PORT;
  }
  if (!/^[0-9]+$/.test(rawPort)) {
    throw new Error(
      `Forwarder --port must be an integer between 0 and 65535, got '${rawPort}'.`,
    );
  }
  return Number(rawPort);
}

/** Resolves an optional `--auth-token-env` secret strictly from `env`. */
function _resolveAuthTokenFromEnv(
  envName: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (envName === undefined) {
    return undefined;
  }
  const value = env[envName];
  if (value === undefined || value === "") {
    throw new Error(`Forwarder missing required env var ${envName}.`);
  }
  return value;
}

/**
 * Parses CLI flags (`--socket`, `--listen-socket`, `--upstream-url`,
 * `--auth-token-env`, `--host`, `--port`) for standalone container invocation.
 *
 * @param argv CLI arguments excluding Node and script path.
 * @param env Environment record used to resolve `--auth-token-env`.
 * @returns Validated `LoopbackForwarderOptions`.
 */
export function parseForwarderArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): LoopbackForwarderOptions {
  const parsed = parseArgs({
    args: [...argv],
    options: {
      socket: { type: "string" },
      "listen-socket": { type: "string" },
      "upstream-url": { type: "string" },
      "auth-token-env": { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  const result = FORWARDER_OPTIONS_SCHEMA.parse({
    socketPath: parsed.values.socket,
    listenSocketPath: parsed.values["listen-socket"],
    upstreamUrl: parsed.values["upstream-url"],
    authToken: _resolveAuthTokenFromEnv(parsed.values["auth-token-env"], env),
    listenHost: parsed.values.host ?? DEFAULT_LISTEN_HOST,
    listenPort: _parsePortFlag(parsed.values.port),
  });
  if (result.socketPath === undefined && result.upstreamUrl === undefined) {
    throw new Error("Forwarder requires --socket or --upstream-url.");
  }
  return result;
}

/** Runs the forwarder until SIGTERM or SIGINT when invoked directly. */
async function _runForwarderMain(): Promise<void> {
  const options = parseForwarderArgs(process.argv.slice(2));
  const forwarder = await startLoopbackForwarder(options);
  await new Promise<void>((resolvePromise) => {
    const onStop = (): void => {
      process.off("SIGTERM", onStop);
      process.off("SIGINT", onStop);
      void forwarder.close().finally(() => {
        resolvePromise();
      });
    };
    process.on("SIGTERM", onStop);
    process.on("SIGINT", onStop);
  });
}

const ENTRY_PATH = process.argv[1];
if (
  ENTRY_PATH !== undefined &&
  resolve(ENTRY_PATH) === fileURLToPath(import.meta.url)
) {
  void _runForwarderMain().catch((error: unknown) => {
    process.stderr.write(
      `forwarder error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
