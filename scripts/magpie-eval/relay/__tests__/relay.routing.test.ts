import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isRecord } from "../../shared/fsNoFollow.ts";
import { getLocalUpstreamFromUrl, startRelay } from "../relay.ts";
import {
  createBareProbeFixture,
  sendRawHttp,
  startFakeUpstream,
} from "./relayTestHelpers.ts";
import type { BareProbeFixture, FakeUpstream } from "./relayTestHelpers.ts";

/** Builds a list of invalid chat payloads that the relay must reject. */
function _buildDeniedChatBodies(
  validBareRequest: Record<string, unknown>,
): string[] {
  const wrongModel = structuredClone(validBareRequest);
  wrongModel["model"] = "llama3";
  const baseJson = JSON.stringify(validBareRequest);
  const dupModelFirst = baseJson.replace(
    '"model":"inkling-2-mini-128k"',
    '"model":"inkling-2-mini-128k","model":"other"',
  );
  const dupModelSecond = baseJson.replace(
    '"model":"inkling-2-mini-128k"',
    '"model":"other","model":"inkling-2-mini-128k"',
  );
  const driftedPrompt = structuredClone(validBareRequest);
  const messages = driftedPrompt["messages"];
  if (Array.isArray(messages) && isRecord(messages[0])) {
    const content = messages[0]["content"];
    if (typeof content === "string") {
      messages[0]["content"] = `${content}\nextra`;
    }
  }
  return [
    JSON.stringify(wrongModel),
    dupModelFirst,
    dupModelSecond,
    JSON.stringify({
      ...structuredClone(validBareRequest),
      base_url: "http://evil.example/v1",
    }),
    JSON.stringify({ ...structuredClone(validBareRequest), temperature: 0.2 }),
    JSON.stringify(driftedPrompt),
    "{not valid json",
  ];
}

/** Builds raw HTTP requests with disallowed routes, methods, or headers. */
function _buildDeniedRawRequests(port: number): string[] {
  return [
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
}

/** Builds a valid follow-up compaction/reasoning chat request body. */
function _buildReasoningTurnBody(): Buffer {
  return Buffer.from(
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
}

/** Starts a fake upstream returning 3 models on `/api/tags`. */
async function _startTagsUpstream(): Promise<{
  upstream: FakeUpstream;
  getDeniedCount: () => number;
}> {
  let deniedCalls = 0;
  const upstream = await startFakeUpstream((request, _body, response) => {
    if (request.method === "GET" && request.url === "/api/tags") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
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
    deniedCalls += 1;
    response.writeHead(404);
    response.end("unexpected");
  });
  return {
    upstream,
    getDeniedCount: () => {
      return deniedCalls;
    },
  };
}

/** Starts a fake upstream that pauses the first chat call until released. */
async function _startPausableChatUpstream(): Promise<{
  upstream: FakeUpstream;
  firstStartedPromise: Promise<void>;
  releaseFirst: () => void;
  getForwardedBody: () => Buffer | undefined;
}> {
  let releaseFirst: (() => void) | undefined;
  let firstStarted: (() => void) | undefined;
  const firstStartedPromise = new Promise<void>((resolvePromise) => {
    firstStarted = resolvePromise;
  });
  let forwardedBody: Buffer | undefined;
  const upstream = await startFakeUpstream(async (_request, body, response) => {
    if (forwardedBody === undefined) {
      forwardedBody = Buffer.from(body);
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write('data: {"choices":[{"delta":{"content":"OK"}}]}\n\n');
      firstStarted?.();
      await new Promise<void>((resolvePromise) => {
        releaseFirst = resolvePromise;
      });
      response.end(
        'data: {"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2}}\n\ndata: [DONE]\n\n',
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(
      'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":1}}\n\ndata: [DONE]\n\n',
    );
  });
  return {
    upstream,
    firstStartedPromise,
    releaseFirst: () => {
      releaseFirst?.();
    },
    getForwardedBody: () => {
      return forwardedBody;
    },
  };
}

describe("Relay routing, filtering, and upstream validation", () => {
  let fixture: BareProbeFixture;

  beforeAll(async () => {
    fixture = await createBareProbeFixture();
  }, 30_000);

  afterAll(async () => {
    await fixture.cleanup();
  });

  it("filters GET /api/tags to the pinned model and rejects disallowed requests", async () => {
    const { upstream, getDeniedCount } = await _startTagsUpstream();
    const begunBodies: Buffer[] = [];
    const relay = await startRelay({
      upstream: upstream.url,
      arm: "bare-pi",
      begin: (body) => {
        begunBodies.push(Buffer.from(body));
      },
      observe: () => {},
    });
    try {
      const base = relay.url!.origin;
      const port = Number(relay.url!.port);
      const tagsRes = await fetch(`${base}/api/tags`);
      expect(tagsRes.status).toBe(200);
      const tagsJson = (await tagsRes.json()) as {
        models: Array<{ name: string }>;
      };
      expect(tagsJson.models).toHaveLength(1);
      expect(tagsJson.models[0]?.name).toBe("inkling-2-mini-128k:latest");
      const countBeforeDenials = upstream.requests.length;
      for (const payload of _buildDeniedChatBodies(fixture.validBareRequest)) {
        const response = await fetch(`${base}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: payload,
        });
        expect(response.status).toBeGreaterThanOrEqual(400);
      }
      for (const rawRequest of _buildDeniedRawRequests(port)) {
        const rawResponse = await sendRawHttp({ port, rawRequest });
        expect(rawResponse.statusCode).toBeGreaterThanOrEqual(400);
      }
      expect(upstream.requests.length).toBe(countBeforeDenials);
      expect(getDeniedCount()).toBe(0);
      expect(begunBodies).toHaveLength(0);
    } finally {
      await relay.close();
      await upstream.close();
    }
  });

  it("preserves exact chat bytes, denies parallel calls, and allows reasoning replay", async () => {
    const chat = await _startPausableChatUpstream();
    const begunBodies: Buffer[] = [];
    const observedChunks: Buffer[] = [];
    const relay = await startRelay({
      upstream: chat.upstream.url,
      arm: "bare-pi",
      begin: (body) => {
        return begunBodies.push(Buffer.from(body));
      },
      observe: (chunk) => {
        return observedChunks.push(Buffer.from(chunk));
      },
    });
    try {
      const base = relay.url!.origin;
      const originalBytes = Buffer.from(
        `  ${JSON.stringify(fixture.validBareRequest)}  `,
        "utf8",
      );
      const postChat = (body: Buffer) => {
        return fetch(`${base}/v1/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        });
      };
      const firstChat = postChat(originalBytes);
      await chat.firstStartedPromise;
      expect(begunBodies).toEqual([originalBytes]);
      expect((await postChat(originalBytes)).status).toBe(409);
      chat.releaseFirst();
      const firstText = await (await firstChat).text();
      expect(firstText).toContain("[DONE]");
      expect(chat.getForwardedBody()).toEqual(originalBytes);
      expect(Buffer.concat(observedChunks).toString("utf8")).toBe(firstText);
      const reasoningBody = _buildReasoningTurnBody();
      const reasoningRes = await postChat(reasoningBody);
      expect(reasoningRes.status).toBe(200);
      await reasoningRes.text();
      expect(chat.upstream.requests.at(-1)?.body).toEqual(reasoningBody);
    } finally {
      chat.releaseFirst();
      await relay.close();
      await chat.upstream.close();
    }
  });

  it("refuses upstream redirects without following them", async () => {
    let redirectTargetsHit = 0;
    const targetServer = await startFakeUpstream(
      (_request, _body, response) => {
        redirectTargetsHit += 1;
        response.writeHead(200);
        response.end("{}");
      },
    );
    const redirectingUpstream = await startFakeUpstream(
      (_request, _body, response) => {
        response.writeHead(302, {
          location: `${targetServer.url.origin}/api/tags`,
        });
        response.end();
      },
    );
    const relay = await startRelay({
      upstream: redirectingUpstream.url,
      arm: "bare-pi",
      begin: () => {},
      observe: () => {},
    });
    try {
      expect((await fetch(`${relay.url!.origin}/api/tags`)).status).toBe(502);
      const chatRes = await fetch(`${relay.url!.origin}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(fixture.validBareRequest),
      });
      expect(chatRes.status).toBe(502);
      expect(redirectTargetsHit).toBe(0);
    } finally {
      await relay.close();
      await redirectingUpstream.close();
      await targetServer.close();
    }
  });

  it("rejects non-local, non-http, and credentialed upstream URLs", async () => {
    const disallowedUrls = [
      "http://8.8.8.8:11434",
      "https://127.0.0.1:11434",
      "http://user:pass@127.0.0.1:11434",
      "http://169.254.169.254:11434",
      "http://0.0.0.0:11434",
      "http://[fe80::1]:11434",
      "http://[fc0::1]:11434",
    ];
    for (const rawUrl of disallowedUrls) {
      await expect(getLocalUpstreamFromUrl(new URL(rawUrl))).rejects.toThrow();
    }
    await expect(
      getLocalUpstreamFromUrl(new URL("http://host.docker.internal:11434"), {
        lookup: async () => {
          return [{ address: "93.184.216.34", family: 4 }];
        },
      }),
    ).rejects.toThrow();
    const pinnedDocker = await getLocalUpstreamFromUrl(
      new URL("http://host.docker.internal:11434"),
      {
        lookup: async () => {
          return [{ address: "192.168.5.2", family: 4 }];
        },
      },
    );
    expect(pinnedDocker.address).toBe("192.168.5.2");
    expect(pinnedDocker.port).toBe(11434);
    const validUla = await getLocalUpstreamFromUrl(
      new URL("http://[fd12::1]:11434"),
    );
    expect(validUla.address).toBe("fd12::1");
  });
});
