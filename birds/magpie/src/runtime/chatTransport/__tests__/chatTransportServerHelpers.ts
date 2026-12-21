import { Buffer } from "node:buffer";
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Dispatcher } from "undici";
import { expect } from "vitest";
import { createAccounting } from "../../inputIntegrity/inputIntegrity.ts";
import type { InputAccounting } from "../../inputIntegrity/inputIntegrity.ts";
import { createDirectDispatcher } from "../../ollama/ollama.ts";
import type { ReadinessResult } from "../../readiness/readiness.ts";
import { createSession, createSessionOwner } from "../../session/session.ts";
import type { SessionCheckRequest } from "../../session/session.ts";
import {
  createPassiveClock,
  healthyReadiness,
  writeSseResponse,
} from "./chatTransportClockHelpers.ts";
import type {
  HarnessSession,
  ProviderResponder,
  RecordedHttpHit,
  StartHttpServerOptions,
  StartedServer,
  TestHarness,
} from "./chatTransportFixture.types.ts";

/** Original Node global fetch preserved across transport tests. */
export const NATIVE_FETCH = globalThis.fetch;

const cleanupTasks: Array<() => Promise<void> | void> = [];

async function _startHttpServer(
  options: Readonly<StartHttpServerOptions>,
): Promise<StartedServer> {
  const server = createServer(options.onRequest);
  if (options.onConnect !== undefined) {
    server.on("connect", options.onConnect);
  }
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  cleanupTasks.push(() => {
    return new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });
  return {
    server,
    port: address.port,
    url: `http://127.0.0.1:${address.port}`,
  };
}

async function _readIncomingBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  await new Promise<void>((resolve, reject) => {
    request.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    request.on("end", () => {
      resolve();
    });
    request.on("error", (error) => {
      reject(error);
    });
  });
  return Buffer.concat(chunks).toString("utf8");
}

function _startRecordingServer(
  options: Readonly<{
    hits: RecordedHttpHit[];
    getResponder: () => ProviderResponder;
  }>,
): Promise<StartedServer> {
  return _startHttpServer({
    onRequest: (request, response) => {
      void _readIncomingBody(request)
        .then(async (bodyText) => {
          const hit: RecordedHttpHit = {
            method: request.method ?? "GET",
            url: request.url ?? "/",
            headers: request.headers,
            bodyText,
          };
          options.hits.push(hit);
          await options.getResponder()(hit, response);
        })
        .catch(() => {});
    },
  });
}

function _startProxyServer(
  proxyRequests: RecordedHttpHit[],
): Promise<StartedServer> {
  return _startHttpServer({
    onRequest: (request, response) => {
      void _readIncomingBody(request)
        .then((bodyText) => {
          proxyRequests.push({
            method: request.method ?? "GET",
            url: request.url ?? "/",
            headers: request.headers,
            bodyText,
          });
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("PROXY_HTTP_HIT");
        })
        .catch(() => {});
    },
    onConnect: (request, clientSocket) => {
      proxyRequests.push({
        method: request.method ?? "CONNECT",
        url: request.url ?? "",
        headers: request.headers,
        bodyText: "",
      });
      clientSocket.write("HTTP/1.1 502 Proxy Intercepted\r\n\r\n");
      clientSocket.end();
    },
  });
}

function _createDefaultResponders(): {
  getProvider: () => ProviderResponder;
  setProvider: (responder: ProviderResponder) => void;
  getUnrelated: () => ProviderResponder;
  setUnrelated: (responder: ProviderResponder) => void;
} {
  let providerResponder: ProviderResponder = (_hit, response) => {
    writeSseResponse({ response });
  };
  let unrelatedResponder: ProviderResponder = (hit, response) => {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true, path: hit.url }));
  };
  return {
    getProvider: () => {
      return providerResponder;
    },
    setProvider: (responder) => {
      providerResponder = responder;
    },
    getUnrelated: () => {
      return unrelatedResponder;
    },
    setUnrelated: (responder) => {
      unrelatedResponder = responder;
    },
  };
}

function _startSinkServer(
  sinkRequests: RecordedHttpHit[],
): Promise<StartedServer> {
  return _startRecordingServer({
    hits: sinkRequests,
    getResponder: () => {
      return (_hit, response) => {
        response.writeHead(200, { "content-type": "text/plain" });
        response.end("SINK_REACHED");
      };
    },
  });
}

/** Registers a teardown callback run in reverse order during afterEach. */
export function registerCleanup(task: () => Promise<void> | void): void {
  cleanupTasks.push(task);
}

/** Restores `globalThis.fetch` and runs all registered teardown tasks. */
export async function runCleanups(): Promise<void> {
  globalThis.fetch = NATIVE_FETCH;
  const tasks = cleanupTasks.splice(0).reverse();
  await tasks.reduce<Promise<void>>(async (chain, task) => {
    await chain;
    await task();
  }, Promise.resolve());
}

/** Starts independent provider, redirect sink, decoy proxy, and ext servers. */
export async function createTestHarness(): Promise<TestHarness> {
  const providerHits: RecordedHttpHit[] = [];
  const sinkRequests: RecordedHttpHit[] = [];
  const proxyRequests: RecordedHttpHit[] = [];
  const unrelatedRequests: RecordedHttpHit[] = [];
  const responders = _createDefaultResponders();
  const [providerServer, sinkServer, proxyServer, unrelatedServer] =
    await Promise.all([
      _startRecordingServer({
        hits: providerHits,
        getResponder: responders.getProvider,
      }),
      _startSinkServer(sinkRequests),
      _startProxyServer(proxyRequests),
      _startRecordingServer({
        hits: unrelatedRequests,
        getResponder: responders.getUnrelated,
      }),
    ]);
  return {
    providerServer,
    sinkServer,
    proxyServer,
    unrelatedServer,
    providerHits,
    sinkRequests,
    proxyRequests,
    unrelatedRequests,
    setProviderResponder: responders.setProvider,
    setUnrelatedResponder: responders.setUnrelated,
    resetCounters: () => {
      providerHits.length = 0;
      sinkRequests.length = 0;
      proxyRequests.length = 0;
      unrelatedRequests.length = 0;
    },
  };
}

/** Creates a started child session with controllable check behavior. */
export async function createReadySession(): Promise<HarnessSession> {
  const owner = createSessionOwner();
  let checksBeforeAttempts = 0;
  let completeCalls = 0;
  let checkHandler: (
    request: Readonly<SessionCheckRequest>,
  ) => Promise<ReadinessResult> | ReadinessResult = () => {
    return healthyReadiness();
  };

  const session = createSession({
    owner,
    clock: createPassiveClock(),
    publish: () => {},
    check: async (request) => {
      if (request.phase === "request") {
        checksBeforeAttempts += 1;
      }
      if (request.phase === "complete") {
        completeCalls += 1;
      }
      return await checkHandler(request);
    },
  });
  registerCleanup(() => {
    return session.dispose();
  });

  const started = await session.start();
  expect(started.ok).toBe(true);

  return {
    session,
    getChecksBeforeAttempts: () => {
      return checksBeforeAttempts;
    },
    getCompleteCalls: () => {
      return completeCalls;
    },
    setCheckHandler: (handler) => {
      checkHandler = handler;
    },
  };
}

/** Wraps `createAccounting()` to count `begin` and `resetAttempt` calls. */
export function createTrackedAccounting(): {
  accounting: InputAccounting;
  getBeginCalls: () => number;
  getResetCalls: () => number;
} {
  const base = createAccounting();
  let beginCalls = 0;
  let resetCalls = 0;
  const accounting: InputAccounting = {
    begin: (payload) => {
      beginCalls += 1;
      return base.begin(payload);
    },
    resetAttempt: () => {
      resetCalls += 1;
      base.resetAttempt();
    },
    observe: (data) => {
      base.observe(data);
    },
    finish: (usage) => {
      return base.finish(usage);
    },
    clear: () => {
      base.clear();
    },
  };
  return {
    accounting,
    getBeginCalls: () => {
      return beginCalls;
    },
    getResetCalls: () => {
      return resetCalls;
    },
  };
}

/** Creates a direct dispatcher automatically closed in `afterEach`. */
export function createManagedDispatcher(): Dispatcher {
  const dispatcher = createDirectDispatcher();
  registerCleanup(() => {
    return dispatcher.close();
  });
  return dispatcher;
}

/** Temporarily overrides proxy env vars and restores them after the test. */
export function setProxyEnv(proxyUrl: string): void {
  const keys = [
    "HTTP_PROXY",
    "http_proxy",
    "HTTPS_PROXY",
    "https_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
  ] as const;
  const previous = new Map<string, string | undefined>(
    keys.map((key) => {
      return [key, process.env[key]];
    }),
  );
  process.env["HTTP_PROXY"] = proxyUrl;
  process.env["http_proxy"] = proxyUrl;
  process.env["HTTPS_PROXY"] = proxyUrl;
  process.env["https_proxy"] = proxyUrl;
  process.env["ALL_PROXY"] = proxyUrl;
  process.env["all_proxy"] = proxyUrl;
  delete process.env["NO_PROXY"];
  delete process.env["no_proxy"];
  registerCleanup(() => {
    keys.forEach((key) => {
      const value = previous.get(key);
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    });
  });
}
