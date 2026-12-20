import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { connect } from "node:net";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_HOME_DIR,
} from "../../barePi/barePi.ts";
import { probeLaunch } from "../../launchProbe/launchProbe.ts";
import { isRecord } from "../../shared/fsNoFollow.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..", "..");
const CANONICAL_PACKAGE_DIR = `${EVAL_HOME_DIR}/launch/package`;

/** Captured request received by a local fake Ollama upstream server. */
export type RecordedUpstreamRequest = {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
};

/** Running fake Ollama upstream server handle for relay tests. */
export type FakeUpstream = {
  url: URL;
  requests: RecordedUpstreamRequest[];
  close: () => Promise<void>;
};

/** Probed bare-pi request fixture shared by relay test suites. */
export type BareProbeFixture = {
  probeRoot: string;
  validBareRequest: Record<string, unknown>;
  cleanup: () => Promise<void>;
};

/** Reads the entire body of an incoming HTTP message. */
function _readBody(request: IncomingMessage): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    request.on("end", () => {
      resolvePromise(Buffer.concat(chunks));
    });
    request.on("error", reject);
  });
}

/** Listens on 127.0.0.1:0 and returns the assigned TCP port. */
async function _listenLocalTcp(server: Server): Promise<number> {
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolvePromise();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("Expected TCP address for fake upstream.");
  }
  return address.port;
}

/** Starts a local fake Ollama upstream server with custom handler support. */
export async function startFakeUpstream(
  handler: (
    request: IncomingMessage,
    body: Buffer,
    response: ServerResponse,
  ) => void | Promise<void>,
): Promise<FakeUpstream> {
  const requests: RecordedUpstreamRequest[] = [];
  const server: Server = createServer((request, response) => {
    void _readBody(request)
      .then((body) => {
        requests.push({
          method: request.method ?? "",
          url: request.url ?? "",
          headers: { ...request.headers },
          body,
        });
        return handler(request, body, response);
      })
      .catch((error: unknown) => {
        if (!response.headersSent) {
          response.writeHead(500);
        }
        response.end(String(error));
      });
  });
  const port = await _listenLocalTcp(server);
  return {
    url: new URL(`http://127.0.0.1:${port}`),
    requests,
    close: () => {
      return new Promise<void>((resolvePromise) => {
        server.closeAllConnections();
        server.close(() => {
          resolvePromise();
        });
      });
    },
  };
}

/** Sends a raw HTTP/1.1 request over TCP to test exact request lines. */
export function sendRawHttp(options: {
  port: number;
  rawRequest: string;
}): Promise<{ statusCode: number; headers: string; body: string }> {
  return new Promise((resolvePromise, reject) => {
    const socket = connect({ host: "127.0.0.1", port: options.port });
    const chunks: Buffer[] = [];
    socket.on("connect", () => {
      socket.write(options.rawRequest);
    });
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    socket.on("end", () => {
      const full = Buffer.concat(chunks).toString("utf8");
      const splitIdx = full.indexOf("\r\n\r\n");
      const head = splitIdx === -1 ? full : full.slice(0, splitIdx);
      const body = splitIdx === -1 ? "" : full.slice(splitIdx + 4);
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/.exec(head);
      resolvePromise({
        statusCode: statusMatch ? Number(statusMatch[1]) : 0,
        headers: head,
        body,
      });
    });
    socket.on("error", reject);
  });
}

/** Replaces probe-specific paths with canonical evaluation paths. */
function _normalizeProbedBody(
  body: Record<string, unknown>,
  packageDir: string,
  cwd: string,
): Record<string, unknown> {
  const cloned = structuredClone(body);
  const messages = cloned["messages"];
  if (Array.isArray(messages) && isRecord(messages[0])) {
    const content = messages[0]["content"];
    if (typeof content === "string") {
      messages[0]["content"] = content
        .replaceAll(packageDir, CANONICAL_PACKAGE_DIR)
        .replaceAll(cwd, EVAL_CWD);
    }
  }
  return cloned;
}

/** Creates a temporary directory and probes a valid canonical bare-pi call. */
export async function createBareProbeFixture(): Promise<BareProbeFixture> {
  const probeRoot = await realpath(
    await mkdtemp(join(tmpdir(), "magpie-relay-")),
  );
  const cwd = join(probeRoot, "app");
  const home = join(probeRoot, "bare-home");
  await mkdir(cwd, { recursive: true });
  const baseEnv = buildSterileArmEnv({ arm: "bare-pi", home });
  const env = { ...baseEnv, PATH: process.env["PATH"] ?? baseEnv["PATH"] };
  const probe = await probeLaunch({
    entry: join(REPO_ROOT, "scripts", "magpie-eval", "barePi", "main.ts"),
    args: [],
    cwd,
    env,
    input: "Reply with OK.",
    birdHome: home,
    home,
    fakeOllama: true,
  });
  if (probe.exitCode !== 0) {
    throw new Error(`bare-pi probe failed: ${probe.stderr}`);
  }
  const chat = probe.requests.find((request) => {
    return request.method === "POST" && request.url === "/v1/chat/completions";
  });
  if (chat === undefined || !isRecord(chat.body)) {
    throw new Error("bare-pi probe did not capture a chat request.");
  }
  const validBareRequest = _normalizeProbedBody(
    chat.body,
    probe.childEnv["PI_PACKAGE_DIR"] ?? "",
    cwd,
  );
  return {
    probeRoot,
    validBareRequest,
    cleanup: async () => {
      await rm(probeRoot, { recursive: true, force: true });
    },
  };
}
