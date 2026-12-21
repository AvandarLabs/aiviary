import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createObservedTagsPayload } from "../../__tests__/observations.ts";
import {
  MAX_RESPONSE_BYTES,
  createDirectDispatcher,
  createOllama,
} from "../ollama.ts";
import { createScriptedFetch } from "./ollamaTestHelpers.ts";

const activeServers: Array<ReturnType<typeof createServer>> = [];

afterEach(async () => {
  const servers = activeServers.splice(0);
  await Promise.all(
    servers.map((server) => {
      return new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    }),
  );
});

describe("HTTP response size caps, stream cleanup, fallback text, and loopback", () => {
  it("cancels and rejects oversized streaming bodies and content-length headers without leaking raw text", async () => {
    expect(MAX_RESPONSE_BYTES).toBeGreaterThanOrEqual(8 * 1024 * 1024);
    let pulledChunks = 0;
    let streamCancelled = false;
    let streamCancelFinished = false;
    let headerBodyCancelled = false;

    const oversizedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulledChunks += 1;
        controller.enqueue(
          new TextEncoder().encode("SECRET_OVERSIZED_CHUNK!!"),
        );
      },
      async cancel() {
        streamCancelled = true;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 10);
        });
        streamCancelFinished = true;
      },
    });
    const oversizedHeaderBody = new ReadableStream<Uint8Array>({
      start() {},
      cancel() {
        headerBodyCancelled = true;
      },
    });

    const scripted = createScriptedFetch([
      () => {
        return new Response(oversizedStream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      () => {
        return new Response(oversizedHeaderBody, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-length": "256",
          },
        });
      },
    ]);
    const ollama = createOllama({
      fetcher: scripted.fetcher,
      maxResponseBytes: 64,
    });

    const streamedResult = await ollama.installed();
    const headerResult = await ollama.residents();
    await ollama.close();

    expect(streamCancelled).toBe(true);
    expect(streamCancelFinished).toBe(true);
    expect(oversizedStream.locked).toBe(false);
    expect(pulledChunks).toBeLessThanOrEqual(5);
    expect(streamedResult.ok).toBe(false);
    if (!streamedResult.ok) {
      expect(streamedResult.failure.available).toBe(false);
      expect(streamedResult.failure.message).toContain("64 bytes");
      expect(streamedResult.failure.message).toContain("GET /api/tags");
      expect(streamedResult.failure.message).not.toContain(
        "SECRET_OVERSIZED_CHUNK",
      );
      expect(streamedResult.cause).toBeInstanceOf(Error);
    }

    expect(headerBodyCancelled).toBe(true);
    expect(headerResult.ok).toBe(false);
    if (!headerResult.ok) {
      expect(headerResult.failure.message).toContain("64 bytes");
      expect(headerResult.failure.message).toContain("GET /api/ps");
    }
  });

  it("reads many small chunks iteratively and cleans up streams on mid-stream read errors", async () => {
    const encoded = new TextEncoder().encode(
      JSON.stringify(createObservedTagsPayload()),
    );
    let offset = 0;
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (offset >= encoded.length) {
          controller.close();
          return;
        }
        controller.enqueue(encoded.subarray(offset, offset + 1));
        offset += 1;
      },
    });

    const streamFailure = new Error("mid-stream socket reset");
    let emitted = false;
    const failingStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!emitted) {
          emitted = true;
          controller.enqueue(new TextEncoder().encode('{"models":'));
          return;
        }
        controller.error(streamFailure);
      },
    });

    const scripted = createScriptedFetch([
      () => {
        return new Response(chunkedStream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
      () => {
        return new Response(failingStream, {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const okResult = await ollama.installed();
    const errorResult = await ollama.residents();
    await ollama.close();

    expect(okResult.ok).toBe(true);
    expect(chunkedStream.locked).toBe(false);
    expect(failingStream.locked).toBe(false);
    expect(errorResult.ok).toBe(false);
    if (!errorResult.ok) {
      expect(errorResult.cause).toBe(streamFailure);
    }
  });

  it("guards fallback response.text() reads against abort signals and maxResponseBytes", async () => {
    const abortController = new AbortController();
    const abortReason = new Error("fallback abort");
    // Minimal Response stub forces the non-ReadableStream text() fallback.
    const hangingTextResponse = {
      ok: true,
      status: 200,
      redirected: false,
      type: "basic",
      headers: new Headers(),
      bodyUsed: false,
      body: {},
      text: () => {
        return new Promise<string>(() => {
          // Never settles until guarded abort triggers.
        });
      },
    } as unknown as Response;

    // Minimal Response stub forces the non-ReadableStream text() fallback.
    const largeTextResponse = {
      ok: true,
      status: 200,
      redirected: false,
      type: "basic",
      headers: new Headers(),
      bodyUsed: false,
      body: {},
      text: async () => {
        return "SECRET_FALLBACK_".repeat(10);
      },
    } as unknown as Response;

    const scripted = createScriptedFetch([
      () => {
        return hangingTextResponse;
      },
      () => {
        return largeTextResponse;
      },
    ]);
    const ollama = createOllama({
      fetcher: scripted.fetcher,
      maxResponseBytes: 32,
    });

    const pending = ollama.installed(abortController.signal);
    setTimeout(() => {
      abortController.abort(abortReason);
    }, 10);
    await expect(pending).rejects.toBe(abortReason);

    const largeResult = await ollama.residents();
    await ollama.close();

    expect(largeResult.ok).toBe(false);
    if (!largeResult.ok) {
      expect(largeResult.failure.message).toContain("32 bytes");
      expect(largeResult.failure.message).not.toContain("SECRET_FALLBACK_");
    }
  });

  it("completes loopback requests with real Node 24 fetch and rejects real HTTP redirects", async () => {
    const server = createServer((request, response) => {
      if (request.url === "/redirect") {
        response.writeHead(302, { Location: "/ok" });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ ok: true }));
    });
    activeServers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => {
        resolve();
      });
    });
    const address = server.address() as AddressInfo;
    const dispatcher = createDirectDispatcher();

    try {
      const okResponse = await fetch(`http://127.0.0.1:${address.port}/ok`, {
        dispatcher: dispatcher as RequestInit["dispatcher"],
        redirect: "error",
      });
      expect(okResponse.ok).toBe(true);
      expect(await okResponse.json()).toEqual({ ok: true });

      await expect(
        fetch(`http://127.0.0.1:${address.port}/redirect`, {
          dispatcher: dispatcher as RequestInit["dispatcher"],
          redirect: "error",
        }),
      ).rejects.toThrow();
    } finally {
      await dispatcher.close();
    }
  });
});
