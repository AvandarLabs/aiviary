import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { createServer as createNetServer, connect } from "node:net";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  buildSterileArmEnv,
  EVAL_CWD,
  EVAL_HOME_DIR,
} from "../barePi/barePi.ts";
import { probeLaunch } from "../launchProbe/launchProbe.ts";
import { parseForwarderArgs, startLoopbackForwarder } from "./forwarder.ts";
import {
  parseStrictUniqueJson,
  RELAY_AUTH_TOKEN_HEADER,
  resolveLocalUpstream,
  startRelay,
} from "./relay.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const CANONICAL_PACKAGE_DIR = `${EVAL_HOME_DIR}/launch/package`;

type RecordedUpstreamRequest = {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
};

type FakeUpstream = {
  url: URL;
  requests: RecordedUpstreamRequest[];
  close: () => Promise<void>;
};

/** Reads the entire body of an incoming HTTP message. */
function _readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on("end", () => {
      resolvePromise(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

/** Starts a local fake Ollama upstream server with custom handler support. */
async function _startFakeUpstream(
  handler: (
    req: IncomingMessage,
    body: Buffer,
    res: ServerResponse,
  ) => void | Promise<void>,
): Promise<FakeUpstream> {
  const requests: RecordedUpstreamRequest[] = [];
  const server: Server = createServer((req, res) => {
    void _readBody(req)
      .then((body) => {
        requests.push({
          method: req.method ?? "",
          url: req.url ?? "",
          headers: { ...req.headers },
          body,
        });
        return handler(req, body, res);
      })
      .catch((error: unknown) => {
        if (!res.headersSent) {
          res.writeHead(500);
        }
        res.end(String(error));
      });
  });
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
  return {
    url: new URL(`http://127.0.0.1:${address.port}`),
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

/** Sends a raw HTTP/1.1 request over TCP to test exact request lines & headers. */
function _sendRawHttp(options: {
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

describe("Ollama supervisor relay and loopback forwarder", () => {
  let probeRoot = "";
  let validBareRequest: Record<string, unknown> = {};

  beforeAll(async () => {
    probeRoot = await realpath(await mkdtemp(join(tmpdir(), "magpie-relay-")));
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
    expect(probe.exitCode, `bare-pi probe stderr: ${probe.stderr}`).toBe(0);
    const chat = probe.requests.find((req) => {
      return req.method === "POST" && req.url === "/v1/chat/completions";
    });
    expect(chat).toBeDefined();
    const packageDir = probe.childEnv["PI_PACKAGE_DIR"] ?? "";
    const cloned = structuredClone(chat?.body) as Record<string, unknown>;
    const messages = cloned["messages"] as Array<{
      role: string;
      content: unknown;
    }>;
    if (messages[0] !== undefined && typeof messages[0].content === "string") {
      messages[0].content = messages[0].content
        .replaceAll(packageDir, CANONICAL_PACKAGE_DIR)
        .replaceAll(cwd, EVAL_CWD);
    }
    validBareRequest = cloned;
  }, 30_000);

  afterAll(async () => {
    if (probeRoot !== "") {
      await rm(probeRoot, { recursive: true, force: true });
    }
  });

  it("passes only pinned local chat and filtered tags", async () => {
    let releaseFirstUpstream: (() => void) | undefined;
    let firstUpstreamStarted: (() => void) | undefined;
    const firstStartedPromise = new Promise<void>((resolvePromise) => {
      firstUpstreamStarted = resolvePromise;
    });
    let deniedUpstreamCalls = 0;
    let forwardedBody: Buffer | undefined;

    const upstream = await _startFakeUpstream(async (req, body, res) => {
      if (req.method === "GET" && req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [
              { name: "llama3:latest", model: "llama3:latest", size: 123 },
              {
                name: "inkling-2-mini-128k:latest",
                model: "inkling-2-mini-128k:latest",
                digest: "fdc42efcde0f",
              },
              {
                name: "inkling-2-mini-128k:experimental",
                model: "inkling-2-mini-128k:experimental",
              },
            ],
          }),
        );
        return;
      }
      if (req.method === "POST" && req.url === "/v1/chat/completions") {
        if (forwardedBody === undefined) {
          forwardedBody = Buffer.from(body);
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n');
          firstUpstreamStarted?.();
          await new Promise<void>((resolvePromise) => {
            releaseFirstUpstream = resolvePromise;
          });
          res.write(
            'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
          );
          res.end();
          return;
        }
        // Second turn (compaction / follow-up)
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(
          'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
        );
        return;
      }
      deniedUpstreamCalls += 1;
      res.writeHead(404);
      res.end("unexpected");
    });

    const begunBodies: Buffer[] = [];
    const observedChunks: Buffer[] = [];
    const relay = await startRelay({
      upstream: upstream.url,
      arm: "bare-pi",
      begin: (body) => {
        begunBodies.push(Buffer.from(body));
      },
      observe: (chunk) => {
        observedChunks.push(Buffer.from(chunk));
      },
    });

    try {
      expect(relay.url).toBeDefined();
      const base = relay.url!.origin;
      const port = Number(relay.url!.port);

      // 1. Filtered GET /api/tags returns only the pinned local model record.
      const tagsRes = await fetch(`${base}/api/tags`);
      expect(tagsRes.status).toBe(200);
      const tagsJson = (await tagsRes.json()) as {
        models: Array<{ name: string }>;
      };
      expect(tagsJson.models).toHaveLength(1);
      expect(tagsJson.models[0]?.name).toBe("inkling-2-mini-128k:latest");

      const upstreamCountBeforeDenials = upstream.requests.length;

      // 2. Reject wrong model, duplicate model keys (both orders), upstream option, omitted field, malformed JSON.
      const wrongModel = structuredClone(validBareRequest);
      wrongModel["model"] = "llama3";
      const dupModelFirst = JSON.stringify(validBareRequest).replace(
        '"model":"inkling-2-mini-128k"',
        '"model":"inkling-2-mini-128k","model":"other"',
      );
      const dupModelSecond = JSON.stringify(validBareRequest).replace(
        '"model":"inkling-2-mini-128k"',
        '"model":"other","model":"inkling-2-mini-128k"',
      );
      const withUpstreamOption = {
        ...structuredClone(validBareRequest),
        base_url: "http://evil.example/v1",
      };
      const withOmittedField = {
        ...structuredClone(validBareRequest),
        temperature: 0.2,
      };
      const driftedPrompt = structuredClone(validBareRequest);
      (driftedPrompt["messages"] as Array<{ content: string }>)[0]!.content +=
        "\nextra";

      const deniedBodies = [
        JSON.stringify(wrongModel),
        dupModelFirst,
        dupModelSecond,
        JSON.stringify(withUpstreamOption),
        JSON.stringify(withOmittedField),
        JSON.stringify(driftedPrompt),
        "{not valid json",
      ];
      for (const payload of deniedBodies) {
        const res = await fetch(`${base}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: payload,
        });
        expect(res.status).toBeGreaterThanOrEqual(400);
      }

      // 3. Reject wrong methods, queries, absolute URLs, alternate Host, override headers.
      const rawDenials = [
        `POST /api/tags HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
        `GET /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
        `GET /api/tags?all=1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
        `POST /v1/chat/completions?foo=1 HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
        `POST http://evil.example/v1/chat/completions HTTP/1.1\r\nHost: evil.example\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
        `GET http://127.0.0.1:${port}/api/tags HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`,
        `GET /api/tags HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n`,
        `GET /api/tags HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nX-Forwarded-Host: evil.example\r\nConnection: close\r\n\r\n`,
        `POST /api/pull HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
      ];
      for (const rawRequest of rawDenials) {
        const rawRes = await _sendRawHttp({ port, rawRequest });
        expect(rawRes.statusCode).toBeGreaterThanOrEqual(400);
      }

      expect(upstream.requests.length).toBe(upstreamCountBeforeDenials);
      expect(deniedUpstreamCalls).toBe(0);
      expect(begunBodies).toHaveLength(0);

      // 4. Valid first chat request preserves exact bytes and rejects parallel call while in-flight.
      const originalBytes = Buffer.from(
        `  ${JSON.stringify(validBareRequest)}  `,
        "utf8",
      );
      const firstChatPromise = fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: originalBytes,
      });
      await firstStartedPromise;
      expect(begunBodies).toHaveLength(1);
      expect(begunBodies[0]).toEqual(originalBytes);

      const parallelRes = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: originalBytes,
      });
      expect(parallelRes.status).toBe(409);

      releaseFirstUpstream?.();
      const firstRes = await firstChatPromise;
      expect(firstRes.status).toBe(200);
      const firstStreamText = await firstRes.text();
      expect(firstStreamText).toContain("[DONE]");
      expect(forwardedBody).toEqual(originalBytes);
      expect(Buffer.concat(observedChunks).toString("utf8")).toBe(
        firstStreamText,
      );

      // 5. Later turn (including compaction without tools and reasoning replay) is bound to the pinned model.
      const reasoningTurnBody = Buffer.from(
        JSON.stringify({
          model: "inkling-2-mini-128k",
          stream: true,
          stream_options: { include_usage: true },
          store: false,
          max_tokens: 4096,
          messages: [
            { role: "user", content: "Explain why." },
            {
              role: "assistant",
              content: "Done.",
              reasoning: "Step-by-step reasoning",
              reasoning_content: "Step-by-step reasoning",
              reasoning_text: "Step-by-step reasoning",
              reasoning_details: [{ type: "reasoning.text", text: "step" }],
            },
            { role: "user", content: "Summarize this session." },
          ],
        }),
        "utf8",
      );
      const reasoningRes = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: reasoningTurnBody,
      });
      expect(reasoningRes.status).toBe(200);
      await reasoningRes.text();
      expect(upstream.requests[upstream.requests.length - 1]?.body).toEqual(
        reasoningTurnBody,
      );
      expect(deniedUpstreamCalls).toBe(0);
    } finally {
      releaseFirstUpstream?.();
      await relay.close();
      await upstream.close();
    }
  });

  it("refuses upstream redirects and non-local upstream targets", async () => {
    let redirectTargetsHit = 0;
    const targetServer = await _startFakeUpstream((_req, _body, res) => {
      redirectTargetsHit += 1;
      res.writeHead(200);
      res.end("{}");
    });
    const redirectingUpstream = await _startFakeUpstream((_req, _body, res) => {
      res.writeHead(302, { location: `${targetServer.url.origin}/api/tags` });
      res.end();
    });

    const relay = await startRelay({
      upstream: redirectingUpstream.url,
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
    });

    try {
      const tagsRes = await fetch(`${relay.url!.origin}/api/tags`);
      expect(tagsRes.status).toBe(502);
      const chatRes = await fetch(`${relay.url!.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(validBareRequest),
      });
      expect(chatRes.status).toBe(502);
      expect(redirectTargetsHit).toBe(0);

      await expect(
        resolveLocalUpstream(new URL("http://8.8.8.8:11434")),
      ).rejects.toThrow();
      await expect(
        resolveLocalUpstream(new URL("http://host.docker.internal:11434"), {
          lookup: async () => {
            return [{ address: "93.184.216.34", family: 4 }];
          },
        }),
      ).rejects.toThrow();
      const pinnedDockerGateway = await resolveLocalUpstream(
        new URL("http://host.docker.internal:11434"),
        {
          lookup: async () => {
            return [{ address: "192.168.5.2", family: 4 }];
          },
        },
      );
      expect(pinnedDockerGateway.address).toBe("192.168.5.2");
      expect(pinnedDockerGateway.port).toBe(11434);
      await expect(
        resolveLocalUpstream(new URL("https://127.0.0.1:11434")),
      ).rejects.toThrow();
      await expect(
        resolveLocalUpstream(new URL("http://user:pass@127.0.0.1:11434")),
      ).rejects.toThrow();
      await expect(
        resolveLocalUpstream(new URL("http://169.254.169.254:11434")),
      ).rejects.toThrow();
      await expect(
        resolveLocalUpstream(new URL("http://0.0.0.0:11434")),
      ).rejects.toThrow();
      await expect(
        resolveLocalUpstream(new URL("http://[fe80::1]:11434")),
      ).rejects.toThrow();
      await expect(
        resolveLocalUpstream(new URL("http://[fc0::1]:11434")),
      ).rejects.toThrow();
      const validUla = await resolveLocalUpstream(
        new URL("http://[fd12::1]:11434"),
      );
      expect(validUla.address).toBe("fd12::1");
    } finally {
      await relay.close();
      await redirectingUpstream.close();
      await targetServer.close();
    }
  });

  it("rejects shared Unix sockets and fails drain cleanly on timeout", async () => {
    const slotDir = await mkdtemp(join(probeRoot, "slot-drain-"));
    const socketPath = join(slotDir, "shared.sock");
    let holdUpstream: (() => void) | undefined;
    let started: (() => void) | undefined;
    const startedPromise = new Promise<void>((resolvePromise) => {
      started = resolvePromise;
    });
    const hangingUpstream = await _startFakeUpstream(
      async (_req, _body, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"choices":[{"delta":{"content":"hang"}}]}\n\n');
        started?.();
        await new Promise<void>((resolvePromise) => {
          holdUpstream = resolvePromise;
        });
        res.end();
      },
    );

    const firstRelay = await startRelay({
      upstream: hangingUpstream.url,
      arm: "bare-pi",
      socketPath,
      drainTimeoutMs: 60,
      begin: () => {},
      observe: () => {},
    });
    const forwarder = await startLoopbackForwarder({
      socketPath,
      listenHost: "127.0.0.1",
      listenPort: 0,
    });
    try {
      await expect(
        startRelay({
          upstream: hangingUpstream.url,
          arm: "bare-pi",
          socketPath,
          begin: () => {},
          observe: () => {},
        }),
      ).rejects.toThrow(/Refusing to reuse/);

      const clientPromise = fetch(
        `${forwarder.url.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(validBareRequest),
        },
      ).catch(() => {});
      await startedPromise;
      firstRelay.cutDelivery();
      await clientPromise;
      await expect(firstRelay.drain()).rejects.toThrow(/timed out/i);
    } finally {
      holdUpstream?.();
      await forwarder.close();
      await firstRelay.close();
      await hangingUpstream.close();
    }
  });

  it("cuts loopback forwarder delivery while draining late bytes to observe and revoking the socket", async () => {
    const slotDir = await mkdtemp(join(probeRoot, "slot-sock-"));
    const socketPath = join(slotDir, "relay.sock");
    let releaseTail: (() => void) | undefined;
    let chunkOneSent: (() => void) | undefined;
    const chunkOnePromise = new Promise<void>((resolvePromise) => {
      chunkOneSent = resolvePromise;
    });

    const upstream = await _startFakeUpstream(async (_req, _body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"early"}}]}\n\n');
      chunkOneSent?.();
      await new Promise<void>((resolvePromise) => {
        releaseTail = resolvePromise;
      });
      res.write(
        'data: {"choices":[{"delta":{"content":"LATE_BYTE_AFTER_CUT"}}],"usage":{"prompt_tokens":10,"completion_tokens":9}}\n\ndata: [DONE]\n\n',
      );
      res.end();
    });

    const observed: Buffer[] = [];
    const relay = await startRelay({
      upstream: upstream.url,
      arm: "bare-pi",
      socketPath,
      begin: () => {},
      observe: (chunk) => {
        observed.push(Buffer.from(chunk));
      },
    });
    const forwarder = await startLoopbackForwarder({
      socketPath,
      listenHost: "127.0.0.1",
      listenPort: 0,
    });

    try {
      const receivedByAgent: Buffer[] = [];
      const agentDone = new Promise<void>((resolvePromise) => {
        const reqBody = Buffer.from(JSON.stringify(validBareRequest), "utf8");
        const socket = connect({
          host: forwarder.host,
          port: forwarder.port,
        });
        socket.on("connect", () => {
          socket.write(
            `POST /v1/chat/completions HTTP/1.1\r\nHost: localhost:${forwarder.port}\r\nContent-Type: application/json\r\nContent-Length: ${reqBody.byteLength}\r\nConnection: close\r\n\r\n`,
          );
          socket.write(reqBody);
        });
        socket.on("data", (chunk: Buffer) => {
          receivedByAgent.push(chunk);
        });
        socket.on("close", () => {
          resolvePromise();
        });
        socket.on("error", () => {
          resolvePromise();
        });
      });

      await chunkOnePromise;
      await new Promise((resolvePromise) => {
        setTimeout(resolvePromise, 40);
      });

      // Cut delivery independently of upstream measurement; revoke task endpoint.
      relay.cutDelivery();
      await agentDone;

      // Release late upstream bytes AFTER cutDelivery.
      releaseTail?.();
      await relay.drain();

      const agentText = Buffer.concat(receivedByAgent).toString("utf8");
      const observedText = Buffer.concat(observed).toString("utf8");
      expect(agentText).not.toContain("LATE_BYTE_AFTER_CUT");
      expect(observedText).toContain("LATE_BYTE_AFTER_CUT");

      // Revoked Unix socket cannot be reached anymore even via forwarder.
      await expect(fetch(`${forwarder.url.origin}/api/tags`)).rejects.toThrow();
    } finally {
      releaseTail?.();
      await forwarder.close();
      await relay.close();
      await upstream.close();
    }
  });

  it("enforces supervisor-only Unix socket permissions (0600 or 0660, never world-accessible)", async () => {
    const slotDir = await mkdtemp(join(probeRoot, "slot-perms-"));
    const upstream = await _startFakeUpstream((_req, _body, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"models":[]}');
    });
    const groupSocket = join(slotDir, "group.sock");
    const badSocket = join(slotDir, "world.sock");
    const groupRelay = await startRelay({
      upstream: upstream.url,
      arm: "bare-pi",
      socketPath: groupSocket,
      socketMode: 0o660,
      begin: () => {},
      observe: () => {},
    });
    try {
      const stats = await lstat(groupSocket);
      expect(stats.mode & 0o777).toBe(0o660);
      await expect(
        startRelay({
          upstream: upstream.url,
          arm: "bare-pi",
          socketPath: badSocket,
          socketMode: 0o666 as unknown as 0o600,
          begin: () => {},
          observe: () => {},
        }),
      ).rejects.toThrow(/socketMode|permission/i);
    } finally {
      await groupRelay.close();
      await upstream.close();
    }
  });

  it("flushes backpressured SSE responses after upstream end without destroying downstream", async () => {
    const slotDir = await mkdtemp(join(probeRoot, "slot-flush-"));
    const socketPath = join(slotDir, "flush.sock");
    const fullSse = `data: {"choices":[{"delta":{"content":"${"x".repeat(12 * 1024)}"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":5}}\n\ndata: [DONE]\n\n`;
    const upstream = await _startFakeUpstream((_req, _body, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(fullSse);
    });
    const relay = await startRelay({
      upstream: upstream.url,
      arm: "bare-pi",
      socketPath,
      begin: () => {},
      observe: () => {},
    });
    try {
      const reqBody = Buffer.from(JSON.stringify(validBareRequest), "utf8");
      const received = await new Promise<string>((resolvePromise, reject) => {
        const socket = connect({ path: socketPath });
        const chunks: Buffer[] = [];
        socket.on("connect", () => {
          socket.write(
            `POST /v1/chat/completions HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: ${reqBody.byteLength}\r\nConnection: close\r\n\r\n`,
          );
          socket.write(reqBody);
          socket.pause();
          setTimeout(() => {
            socket.resume();
          }, 80);
        });
        socket.on("data", (chunk: Buffer) => {
          chunks.push(chunk);
        });
        socket.on("end", () => {
          resolvePromise(Buffer.concat(chunks).toString("utf8"));
        });
        socket.on("error", reject);
      });
      const bodyStart = received.indexOf("\r\n\r\n");
      expect(bodyStart).toBeGreaterThan(0);
      expect(received).toContain("[DONE]");
      expect(received.length).toBeGreaterThan(fullSse.length);
    } finally {
      await relay.close();
      await upstream.close();
    }
  });

  it("does not throw ERR_HTTP_HEADERS_SENT or lock slot when upstream errors after headers sent", async () => {
    let reqCount = 0;
    let firstClientGotHead: (() => void) | undefined;
    const firstClientGotHeadPromise = new Promise<void>((resolvePromise) => {
      firstClientGotHead = resolvePromise;
    });
    const rawUpstream = createNetServer((socket) => {
      reqCount += 1;
      if (reqCount === 1) {
        socket.once("data", () => {
          socket.pause();
          const firstChunk =
            'data: {"choices":[{"delta":{"content":"a"}}]}\n\n';
          const hexLen = Buffer.byteLength(firstChunk, "utf8").toString(16);
          socket.write(
            `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n${hexLen}\r\n${firstChunk}\r\n`,
          );
          void firstClientGotHeadPromise.then(() => {
            socket.resetAndDestroy();
          });
        });
        socket.on("error", () => {});
        return;
      }
      socket.on("data", () => {});
      const okBody =
        'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":1}}\n\ndata: [DONE]\n\n';
      setTimeout(() => {
        if (!socket.destroyed) {
          socket.end(
            `HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: ${Buffer.byteLength(okBody, "utf8")}\r\nConnection: close\r\n\r\n${okBody}`,
          );
        }
      }, 20);
    });
    await new Promise<void>((resolvePromise) => {
      rawUpstream.listen(0, "127.0.0.1", () => {
        resolvePromise();
      });
    });
    const addr = rawUpstream.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }
    const relay = await startRelay({
      upstream: new URL(`http://127.0.0.1:${addr.port}`),
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
    });
    try {
      const largeReq = structuredClone(validBareRequest);
      (largeReq["messages"] as Array<{ content: string }>)[1]!.content =
        "A".repeat(2 * 1024 * 1024);
      const largeBody = Buffer.from(JSON.stringify(largeReq), "utf8");
      const port = Number(relay.url!.port);
      await new Promise<void>((resolvePromise) => {
        const client = connect({ host: "127.0.0.1", port });
        client.on("connect", () => {
          client.write(
            `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${largeBody.byteLength}\r\nConnection: close\r\n\r\n`,
          );
          client.write(largeBody);
        });
        client.once("data", () => {
          firstClientGotHead?.();
        });
        client.on("close", () => {
          resolvePromise();
        });
        client.on("error", () => {
          resolvePromise();
        });
      });

      // Serial chat slot must be unlocked so a subsequent request succeeds (never 409).
      const secondRes = await fetch(
        `${relay.url!.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(validBareRequest),
        },
      );
      expect(secondRes.status).toBe(200);
      expect(await secondRes.text()).toContain("[DONE]");
    } finally {
      await relay.close();
      await new Promise<void>((resolvePromise) => {
        rawUpstream.close(() => {
          resolvePromise();
        });
      });
    }
  });

  it("parses flat 12,000-item JSON arrays and objects iteratively without stack overflow and rejects invalid forwarder ports", () => {
    const flatArray = Array.from({ length: 12_000 }, (_unused, index) => {
      return index;
    });
    const parsedArr = parseStrictUniqueJson(
      Buffer.from(JSON.stringify(flatArray), "utf8"),
    ) as number[];
    expect(parsedArr).toHaveLength(12_000);
    expect(parsedArr[11_999]).toBe(11_999);

    const flatObj: Record<string, number> = {};
    for (let index = 0; index < 12_000; index += 1) {
      flatObj[`k${index}`] = index;
    }
    const parsedObj = parseStrictUniqueJson(
      Buffer.from(JSON.stringify(flatObj), "utf8"),
    ) as Record<string, number>;
    expect(parsedObj["k11999"]).toBe(11_999);

    const dupTail = `${JSON.stringify(flatObj).slice(0, -1)},"k0":99}`;
    expect(() => {
      parseStrictUniqueJson(Buffer.from(dupTail, "utf8"));
    }).toThrow(/Duplicate JSON key/);

    expect(() => {
      parseForwarderArgs(["--socket", "/tmp/relay.sock", "--port", ""]);
    }).toThrow();
    expect(() => {
      parseForwarderArgs(["--socket", "/tmp/relay.sock", "--port", "   "]);
    }).toThrow();
    expect(() => {
      parseForwarderArgs(["--socket", "/tmp/relay.sock", "--port", "12abc"]);
    }).toThrow();
    expect(
      parseForwarderArgs(["--socket", "/tmp/relay.sock", "--port", "0"])
        .listenPort,
    ).toBe(0);
  });

  it("enforces X-Magpie-Relay-Token on TCP host relay and bridges authenticated TCP and in-VM forwarder hops", async () => {
    const slotDir = await mkdtemp(join(probeRoot, "slot-tcp-auth-"));
    const upstream = await _startFakeUpstream((req, _body, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [{ name: "inkling-2-mini-128k:latest" }],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
      );
    });
    const authToken = "c".repeat(48);

    // 1. Binding 0.0.0.0 without authToken must fail closed.
    await expect(
      startRelay({
        upstream: upstream.url,
        arm: "bare-pi",
        listenHost: "0.0.0.0",
        begin: () => {},
        observe: () => {},
      }),
    ).rejects.toThrow(/authToken/i);

    // 2. Authenticated TCP relay rejects missing/wrong tokens with 403 and accepts valid token.
    const relay = await startRelay({
      upstream: upstream.url,
      arm: "bare-pi",
      listenHost: "127.0.0.1",
      listenPort: 0,
      authToken,
      begin: () => {},
      observe: () => {},
    });
    const directFwd = await startLoopbackForwarder({
      upstreamUrl: relay.url!.origin,
      authToken,
      listenHost: "127.0.0.1",
      listenPort: 0,
    });
    const vmSock = join(slotDir, "vm.sock");
    const vmBridge = await startLoopbackForwarder({
      listenSocketPath: vmSock,
      upstreamUrl: relay.url!.origin,
      authToken,
    });
    const loBridge = await startLoopbackForwarder({
      socketPath: vmSock,
      listenHost: "127.0.0.1",
      listenPort: 0,
    });
    try {
      const noTokenRes = await fetch(`${relay.url!.origin}/api/tags`);
      expect(noTokenRes.status).toBe(403);
      const badTokenRes = await fetch(`${relay.url!.origin}/api/tags`, {
        headers: { [RELAY_AUTH_TOKEN_HEADER]: "d".repeat(48) },
      });
      expect(badTokenRes.status).toBe(403);

      // Direct TCP forwarder -> authenticated TCP host relay works and strips token before upstream.
      const directTags = await fetch(`${directFwd.url.origin}/api/tags`);
      expect(directTags.status).toBe(200);
      expect(await directTags.json()).toEqual({
        models: [{ name: "inkling-2-mini-128k:latest" }],
      });
      expect(upstream.requests.at(-1)?.headers[RELAY_AUTH_TOKEN_HEADER]).toBe(
        undefined,
      );

      // 2-hop (loopback -> in-VM Unix socket -> forwarder -> authenticated TCP host relay) streams chat.
      const chatRes = await fetch(
        `${loBridge.url.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(validBareRequest),
        },
      );
      expect(chatRes.status).toBe(200);
      expect(await chatRes.text()).toContain("[DONE]");

      // CLI arg parsing for TCP upstream + env-provided token + listen-socket mode.
      const parsedCli = parseForwarderArgs(
        [
          "--listen-socket",
          "/run/m2/relay/slot.sock",
          "--upstream-url",
          "http://host.docker.internal:43123",
          "--auth-token-env",
          "MAGPIE_RELAY_TOKEN",
        ],
        { MAGPIE_RELAY_TOKEN: authToken },
      );
      expect(parsedCli).toMatchObject({
        listenSocketPath: "/run/m2/relay/slot.sock",
        upstreamUrl: "http://host.docker.internal:43123",
        authToken,
      });
    } finally {
      await loBridge.close();
      await vmBridge.close();
      await directFwd.close();
      await relay.close();
      await upstream.close();
    }
  });

  it("rejects disallowed Host and forbidden override headers on outer HTTP forwarder and aborts cleanly on mid-response cutoff", async () => {
    const slotDir = await mkdtemp(join(probeRoot, "slot-fwd-hardening-"));
    let releaseTail: (() => void) | undefined;
    let firstChunkSent: (() => void) | undefined;
    const firstChunkPromise = new Promise<void>((resolvePromise) => {
      firstChunkSent = resolvePromise;
    });
    const upstream = await _startFakeUpstream(async (req, _body, res) => {
      if (req.url === "/api/tags") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            models: [{ name: "inkling-2-mini-128k:latest" }],
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
      firstChunkSent?.();
      await new Promise<void>((resolvePromise) => {
        releaseTail = resolvePromise;
      });
      res.write(
        'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
      );
      res.end();
    });
    const authToken = "e".repeat(48);
    const relay = await startRelay({
      upstream: upstream.url,
      arm: "bare-pi",
      listenHost: "127.0.0.1",
      listenPort: 0,
      authToken,
      begin: () => {},
      observe: () => {},
    });
    const directFwd = await startLoopbackForwarder({
      upstreamUrl: relay.url!.origin,
      authToken,
      listenHost: "127.0.0.1",
      listenPort: 0,
    });
    const vmSock = join(slotDir, "vm-hardening.sock");
    const vmBridge = await startLoopbackForwarder({
      listenSocketPath: vmSock,
      upstreamUrl: relay.url!.origin,
      authToken,
    });
    const loBridge = await startLoopbackForwarder({
      socketPath: vmSock,
      listenHost: "127.0.0.1",
      listenPort: 0,
    });
    try {
      const targetPorts = [directFwd.port, loBridge.port];
      for (const port of targetPorts) {
        // 1. Disallowed Host headers must be rejected with 400 (never laundered to 200).
        const badHosts = [
          "evil.example",
          "169.254.169.254",
          "api.openai.com:443",
        ];
        for (const badHost of badHosts) {
          const rawRes = await _sendRawHttp({
            port,
            rawRequest: `GET /api/tags HTTP/1.1\r\nHost: ${badHost}\r\nConnection: close\r\n\r\n`,
          });
          expect(rawRes.statusCode).toBe(400);
          expect(rawRes.body).toContain("disallowed_headers");
        }

        // 2. FORBIDDEN_REQUEST_HEADERS must be rejected with 400 before forwarding.
        const forbiddenHeaders = [
          "X-Upstream: http://evil.example",
          "X-Ollama-Host: http://evil.example:11434",
          "X-Forwarded-Host: evil.example",
          "Proxy-Authorization: Basic dXNlcjpwYXNz",
          "X-Forwarded-For: 1.2.3.4",
          "Forwarded: for=1.2.3.4",
          "Via: 1.1 proxy.evil.example",
          "X-Host: evil.example",
        ];
        for (const headerLine of forbiddenHeaders) {
          const rawRes = await _sendRawHttp({
            port,
            rawRequest: `GET /api/tags HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${headerLine}\r\nConnection: close\r\n\r\n`,
          });
          expect(rawRes.statusCode).toBe(400);
          expect(rawRes.body).toContain("disallowed_headers");
        }

        // POST /v1/chat/completions with forbidden override header also returns 400.
        const chatBody = JSON.stringify(validBareRequest);
        const postHostile = await _sendRawHttp({
          port,
          rawRequest: `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(chatBody, "utf8")}\r\nX-Upstream: http://evil.example\r\nConnection: close\r\n\r\n${chatBody}`,
        });
        expect(postHostile.statusCode).toBe(400);
        expect(postHostile.body).toContain("disallowed_headers");
      }
      expect(upstream.requests).toHaveLength(0);

      // 3. Mid-response relay.cutDelivery() aborts downstream cleanly without crashing forwarder.
      const uncaught: unknown[] = [];
      const onUncaught = (err: unknown): void => {
        uncaught.push(err);
      };
      process.on("uncaughtException", onUncaught);
      process.on("unhandledRejection", onUncaught);
      try {
        const res = await fetch(`${loBridge.url.origin}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(validBareRequest),
        });
        expect(res.status).toBe(200);
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        await firstChunkPromise;
        const firstRead = await reader.read();
        expect(firstRead.done).toBe(false);
        const firstText = decoder.decode(firstRead.value);
        expect(firstText).toContain("first");

        // Cut delivery mid-stream; downstream read must terminate without receiving [DONE].
        relay.cutDelivery();
        let tailText = "";
        let sawStreamError = false;
        try {
          while (true) {
            const nextRead = await reader.read();
            if (nextRead.done) {
              break;
            }
            tailText += decoder.decode(nextRead.value);
          }
        } catch {
          sawStreamError = true;
        }
        expect(tailText).not.toContain("[DONE]");
        expect(sawStreamError).toBe(true);

        // Release upstream so relay drain completes cleanly after cutoff.
        releaseTail?.();
        await relay.drain();
        expect(uncaught).toHaveLength(0);
      } finally {
        process.off("uncaughtException", onUncaught);
        process.off("unhandledRejection", onUncaught);
      }
    } finally {
      releaseTail?.();
      await loBridge.close();
      await vmBridge.close();
      await directFwd.close();
      await relay.close();
      await upstream.close();
    }
  });
});
