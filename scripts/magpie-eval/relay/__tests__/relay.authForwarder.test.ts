import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseForwarderArgs, startLoopbackForwarder } from "../forwarder.ts";
import type { LoopbackForwarder } from "../forwarder.ts";
import {
  parseStrictUniqueJson,
  RELAY_AUTH_TOKEN_HEADER,
  startRelay,
} from "../relay.ts";
import type { Relay } from "../relay.ts";
import {
  createBareProbeFixture,
  sendRawHttp,
  startFakeUpstream,
} from "./relayTestHelpers.ts";
import type { BareProbeFixture, FakeUpstream } from "./relayTestHelpers.ts";

const BAD_HOSTS = ["evil.example", "169.254.169.254", "api.openai.com:443"];

const FORBIDDEN_HEADER_LINES = [
  "X-Upstream: http://evil.example",
  "X-Ollama-Host: http://evil.example:11434",
  "X-Forwarded-Host: evil.example",
  "Proxy-Authorization: Basic dXNlcjpwYXNz",
  "X-Forwarded-For: 1.2.3.4",
  "Forwarded: for=1.2.3.4",
  "Via: 1.1 proxy.evil.example",
  "X-Host: evil.example",
];

/** Verifies bad Host and forbidden override headers return 400 on `port`. */
async function _assertHostileHeadersRejected(
  port: number,
  chatBody: string,
): Promise<void> {
  for (const badHost of BAD_HOSTS) {
    const rawRes = await sendRawHttp({
      port,
      rawRequest: `GET /api/tags HTTP/1.1\r\nHost: ${badHost}\r\nConnection: close\r\n\r\n`,
    });
    expect(rawRes.statusCode).toBe(400);
    expect(rawRes.body).toContain("disallowed_headers");
  }
  for (const headerLine of FORBIDDEN_HEADER_LINES) {
    const rawRes = await sendRawHttp({
      port,
      rawRequest: `GET /api/tags HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n${headerLine}\r\nConnection: close\r\n\r\n`,
    });
    expect(rawRes.statusCode).toBe(400);
    expect(rawRes.body).toContain("disallowed_headers");
  }
  const postHostile = await sendRawHttp({
    port,
    rawRequest: `POST /v1/chat/completions HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(chatBody, "utf8")}\r\nX-Upstream: http://evil.example\r\nConnection: close\r\n\r\n${chatBody}`,
  });
  expect(postHostile.statusCode).toBe(400);
  expect(postHostile.body).toContain("disallowed_headers");
}

/** Reads an SSE response stream after cutoff and returns tail & error state. */
async function _drainReaderAfterCutoff(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<{ tailText: string; sawStreamError: boolean }> {
  const decoder = new TextDecoder();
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
  return { tailText, sawStreamError };
}

/** Starts an authenticated TCP relay + direct and 2-hop VM forwarders. */
async function _startAuthBridgeStack(options: {
  upstream: FakeUpstream;
  slotDir: string;
  authToken: string;
}): Promise<{
  relay: Relay;
  directFwd: LoopbackForwarder;
  loBridge: LoopbackForwarder;
  closeAll: () => Promise<void>;
}> {
  const relay = await startRelay({
    upstream: options.upstream.url,
    arm: "bare-pi",
    listenHost: "127.0.0.1",
    listenPort: 0,
    authToken: options.authToken,
    begin: () => {},
    observe: () => {},
  });
  const origin = relay.url!.origin;
  const directFwd = await startLoopbackForwarder({
    upstreamUrl: origin,
    authToken: options.authToken,
    listenHost: "127.0.0.1",
    listenPort: 0,
  });
  const vmSock = join(options.slotDir, "vm.sock");
  const vmBridge = await startLoopbackForwarder({
    listenSocketPath: vmSock,
    upstreamUrl: origin,
    authToken: options.authToken,
  });
  const loBridge = await startLoopbackForwarder({
    socketPath: vmSock,
    listenHost: "127.0.0.1",
    listenPort: 0,
  });
  const closeAll = async (): Promise<void> => {
    await loBridge.close();
    await vmBridge.close();
    await directFwd.close();
    await relay.close();
  };
  return { relay, directFwd, loBridge, closeAll };
}

/** Starts a fake upstream serving tags and a single SSE chat completion. */
function _startSimpleAuthUpstream(): Promise<FakeUpstream> {
  return startFakeUpstream((request, _body, response) => {
    if (request.url === "/api/tags") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ models: [{ name: "inkling-2-mini-128k:latest" }] }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      'data: {"choices":[{"delta":{"content":"OK"}}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
    );
  });
}

/** Starts a fake upstream that pauses chat SSE after the first chunk. */
async function _startPausableAuthUpstream(): Promise<{
  upstream: FakeUpstream;
  firstChunkPromise: Promise<void>;
  releaseTail: () => void;
}> {
  let releaseTail: (() => void) | undefined;
  let notifyFirst: (() => void) | undefined;
  const firstChunkPromise = new Promise<void>((resolvePromise) => {
    notifyFirst = resolvePromise;
  });
  const upstream = await startFakeUpstream(async (req, _body, response) => {
    if (req.url === "/api/tags") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({ models: [{ name: "inkling-2-mini-128k:latest" }] }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write('data: {"choices":[{"delta":{"content":"first"}}]}\n\n');
    notifyFirst?.();
    await new Promise<void>((resolvePromise) => {
      releaseTail = resolvePromise;
    });
    response.end(
      'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
    );
  });
  return {
    upstream,
    firstChunkPromise,
    releaseTail: () => {
      releaseTail?.();
    },
  };
}

describe("Relay JSON scanner, TCP auth, and forwarder hardening", () => {
  let fixture: BareProbeFixture;

  beforeAll(async () => {
    fixture = await createBareProbeFixture();
  }, 30_000);

  afterAll(async () => {
    await fixture.cleanup();
  });

  it("parses 12,000-item JSON iteratively and rejects invalid forwarder ports", () => {
    const flatArray = Array.from({ length: 12_000 }, (_unused, index) => {
      return index;
    });
    const parsedArr = parseStrictUniqueJson(
      Buffer.from(JSON.stringify(flatArray), "utf8"),
    ) as number[];
    expect(parsedArr).toHaveLength(12_000);
    expect(parsedArr[11_999]).toBe(11_999);
    const flatObj: Record<string, number> = Object.fromEntries(
      Array.from({ length: 12_000 }, (_unused, idx) => {
        return [`k${idx}`, idx] as const;
      }),
    );
    const parsedObj = parseStrictUniqueJson(
      Buffer.from(JSON.stringify(flatObj), "utf8"),
    ) as Record<string, number>;
    expect(parsedObj["k11999"]).toBe(11_999);
    const dupTail = `${JSON.stringify(flatObj).slice(0, -1)},"k0":99}`;
    expect(() => {
      parseStrictUniqueJson(Buffer.from(dupTail, "utf8"));
    }).toThrow(/Duplicate JSON key/);
    for (const badPort of ["", "   ", "12abc"]) {
      expect(() => {
        parseForwarderArgs(["--socket", "/tmp/relay.sock", "--port", badPort]);
      }).toThrow();
    }
    expect(
      parseForwarderArgs(["--socket", "/tmp/relay.sock", "--port", "0"])
        .listenPort,
    ).toBe(0);
  });

  it("enforces X-Magpie-Relay-Token and bridges 2-hop forwarders", async () => {
    const slotDir = await mkdtemp(join(fixture.probeRoot, "slot-tcp-auth-"));
    const upstream = await _startSimpleAuthUpstream();
    const authToken = "c".repeat(48);
    await expect(
      startRelay({
        upstream: upstream.url,
        arm: "bare-pi",
        listenHost: "0.0.0.0",
        begin: () => {},
        observe: () => {},
      }),
    ).rejects.toThrow(/authToken/i);
    const stack = await _startAuthBridgeStack({ upstream, slotDir, authToken });
    try {
      expect((await fetch(`${stack.relay.url!.origin}/api/tags`)).status).toBe(
        403,
      );
      const badRes = await fetch(`${stack.relay.url!.origin}/api/tags`, {
        headers: { [RELAY_AUTH_TOKEN_HEADER]: "d".repeat(48) },
      });
      expect(badRes.status).toBe(403);
      expect(
        (await fetch(`${stack.directFwd.url.origin}/api/tags`)).status,
      ).toBe(200);
      expect(
        upstream.requests.at(-1)?.headers[RELAY_AUTH_TOKEN_HEADER],
      ).toBeUndefined();
      const chatRes = await fetch(
        `${stack.loBridge.url.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(fixture.validBareRequest),
        },
      );
      expect(chatRes.status).toBe(200);
      expect(await chatRes.text()).toContain("[DONE]");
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
      expect(parsedCli.authToken).toBe(authToken);
    } finally {
      await stack.closeAll();
      await upstream.close();
    }
  });

  it("rejects hostile forwarder headers and aborts cleanly on cutoff", async () => {
    const slotDir = await mkdtemp(join(fixture.probeRoot, "slot-fwd-hard-"));
    const staged = await _startPausableAuthUpstream();
    const stack = await _startAuthBridgeStack({
      upstream: staged.upstream,
      slotDir,
      authToken: "e".repeat(48),
    });
    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown): void => {
      uncaught.push(err);
    };
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUncaught);
    try {
      const chatBody = JSON.stringify(fixture.validBareRequest);
      await _assertHostileHeadersRejected(stack.directFwd.port, chatBody);
      await _assertHostileHeadersRejected(stack.loBridge.port, chatBody);
      expect(staged.upstream.requests).toHaveLength(0);
      const response = await fetch(
        `${stack.loBridge.url.origin}/v1/chat/completions`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: chatBody,
        },
      );
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      await staged.firstChunkPromise;
      expect(new TextDecoder().decode((await reader.read()).value)).toContain(
        "first",
      );
      stack.relay.cutDelivery();
      const { tailText, sawStreamError } =
        await _drainReaderAfterCutoff(reader);
      expect(tailText).not.toContain("[DONE]");
      expect(sawStreamError).toBe(true);
      staged.releaseTail();
      await stack.relay.drain();
      expect(uncaught).toHaveLength(0);
    } finally {
      process.off("uncaughtException", onUncaught);
      process.off("unhandledRejection", onUncaught);
      staged.releaseTail();
      await stack.closeAll();
      await staged.upstream.close();
    }
  });
});
