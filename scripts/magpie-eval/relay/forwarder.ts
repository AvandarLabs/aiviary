import { lstat } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import type { Server, Socket } from "node:net";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { z } from "zod";

const DEFAULT_LISTEN_HOST = "127.0.0.1" as const;
const DEFAULT_LISTEN_PORT = 11434 as const;
const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1"]);

/** Configuration for starting a container-side loopback-to-Unix forwarder. */
export type LoopbackForwarderOptions = {
  socketPath: string;
  listenHost?: string;
  listenPort?: number;
};

/** Running loopback TCP forwarder handle bound to one per-slot Unix socket. */
export type LoopbackForwarder = {
  readonly host: string;
  readonly port: number;
  readonly url: URL;
  close: () => Promise<void>;
};

const FORWARDER_OPTIONS_SCHEMA = z.strictObject({
  socketPath: z.string().min(1),
  listenHost: z.enum(["127.0.0.1", "::1"]).default(DEFAULT_LISTEN_HOST),
  listenPort: z.number().int().min(0).max(65535).default(DEFAULT_LISTEN_PORT),
});

/** Validates that a socket path is absolute with no traversal or NUL bytes. */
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

/** Bridges one loopback TCP socket to the per-slot Unix socket with teardown. */
function _bridgeConnection(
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

/** Listens on the validated loopback host and port, returning the bound port. */
async function _listenForwarderServer(
  server: Server,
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

/** Closes the forwarder server and destroys all tracked sockets idempotently. */
function _createForwarderCloser(
  server: Server,
  tracked: Set<Socket>,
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
        resolvePromise();
      });
    });
  };
}

/**
 * Starts a loopback-only TCP server (default `127.0.0.1:11434`) that bridges
 * connections to a dedicated per-slot Unix domain socket owned by the relay.
 *
 * @param options Socket path and optional loopback bind host and port.
 * @returns Handle exposing the bound host, port, URL, and `close()`.
 */
export async function startLoopbackForwarder(
  options: Readonly<LoopbackForwarderOptions>,
): Promise<LoopbackForwarder> {
  const parsed = FORWARDER_OPTIONS_SCHEMA.parse({
    socketPath: options.socketPath,
    listenHost: options.listenHost ?? DEFAULT_LISTEN_HOST,
    listenPort: options.listenPort ?? DEFAULT_LISTEN_PORT,
  });
  if (!ALLOWED_LOOPBACK_HOSTS.has(parsed.listenHost)) {
    throw new Error("Forwarder may only listen on a loopback address.");
  }
  _assertCleanSocketPath(parsed.socketPath);
  await _assertSocketPathNotSymlink(parsed.socketPath);

  const tracked = new Set<Socket>();
  const server: Server = createServer((client) => {
    _bridgeConnection(client, parsed.socketPath, tracked);
  });
  const boundPort = await _listenForwarderServer(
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
    close: _createForwarderCloser(server, tracked),
  };
}

/**
 * Parses CLI flags (`--socket`, `--host`, `--port`) for standalone container
 * invocation of the loopback forwarder.
 *
 * @param argv CLI arguments excluding Node and script path.
 * @returns Validated `LoopbackForwarderOptions`.
 */
export function parseForwarderArgs(
  argv: readonly string[],
): LoopbackForwarderOptions {
  const parsed = parseArgs({
    args: [...argv],
    options: {
      socket: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
    },
    strict: true,
    allowPositionals: false,
  });
  let portValue: number = DEFAULT_LISTEN_PORT;
  if (parsed.values.port !== undefined) {
    if (!/^[0-9]+$/.test(parsed.values.port)) {
      throw new Error(
        `Forwarder --port must be an integer between 0 and 65535, got '${parsed.values.port}'.`,
      );
    }
    portValue = Number(parsed.values.port);
  }
  return FORWARDER_OPTIONS_SCHEMA.parse({
    socketPath: parsed.values.socket,
    listenHost: parsed.values.host ?? DEFAULT_LISTEN_HOST,
    listenPort: portValue,
  });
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
