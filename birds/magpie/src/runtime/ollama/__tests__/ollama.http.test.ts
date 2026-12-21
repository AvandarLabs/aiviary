import { describe, expect, it } from "vitest";
import { createObservedTagsPayload } from "../../__tests__/observations.ts";
import { createOllama } from "../ollama.ts";
import type { CreateDeadlineSignal } from "../ollama.ts";
import {
  createHangingBodyResponse,
  createJsonResponse,
  createScriptedFetch,
} from "./ollamaTestHelpers.ts";

describe("HTTP semantics, timeouts, body cancellation, and abort propagation", () => {
  it("rejects 3xx responses and cancels unread bodies", async () => {
    let cancelled = false;
    const scripted = createScriptedFetch([
      () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode("SECRET_REDIRECT_BODY"),
            );
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, {
          status: 302,
          headers: { location: "http://127.0.0.1:9999/evil" },
        });
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.installed();
    await ollama.close();

    expect(cancelled).toBe(true);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.available).toBe(false);
      expect(result.failure.message.toLowerCase()).toContain("redirect");
      expect(result.failure.message).not.toContain("SECRET_REDIRECT_BODY");
      expect(result.failure.message).not.toContain("127.0.0.1:9999");
    }
  });

  it("rejects redirected and opaqueredirect responses before reading JSON", async () => {
    let bodyRead = false;
    const redirectedResponse = createJsonResponse(createObservedTagsPayload());
    Object.defineProperty(redirectedResponse, "redirected", { value: true });

    // Synthetic opaqueredirect Response cannot be built via new Response().
    const opaqueResponse = {
      ok: false,
      status: 0,
      redirected: false,
      type: "opaqueredirect",
      bodyUsed: false,
      body: {
        cancel: async () => {},
      },
      json: async () => {
        bodyRead = true;
        return {};
      },
    } as unknown as Response;

    const scripted = createScriptedFetch([
      () => {
        return redirectedResponse;
      },
      () => {
        return opaqueResponse;
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const first = await ollama.installed();
    const second = await ollama.residents();
    await ollama.close();

    expect(bodyRead).toBe(false);
    expect(first.ok).toBe(false);
    expect(second.ok).toBe(false);
    if (!first.ok && !second.ok) {
      expect(first.failure.message.toLowerCase()).toContain("redirect");
      expect(second.failure.message.toLowerCase()).toContain("redirect");
    }
  });

  it("maps fetch redirect:error rejections to redirect failures with preserved cause", async () => {
    const redirectCause = new Error("unexpected redirect");
    const fetchError = new TypeError("fetch failed", { cause: redirectCause });
    const scripted = createScriptedFetch([
      () => {
        throw fetchError;
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.installed();
    await ollama.close();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.message.toLowerCase()).toContain("redirect");
      expect(result.cause).toBe(fetchError);
    }
  });

  it("rejects non-2xx responses without echoing raw bodies and cancels unread streams", async () => {
    let cancelled = false;
    const scripted = createScriptedFetch([
      () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode("SECRET_HTTP_500_BODY"),
            );
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(body, { status: 500 });
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.configuration();
    await ollama.close();

    expect(cancelled).toBe(true);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.available).toBe(false);
      expect(result.failure.message).toContain("500");
      expect(result.failure.message).not.toContain("SECRET_HTTP_500_BODY");
      expect(result.failure.fix).not.toContain("SECRET_HTTP_500_BODY");
    }
  });

  it("rejects invalid JSON and non-record JSON without leaking raw body text", async () => {
    const scripted = createScriptedFetch([
      () => {
        return new Response("SECRET_MALFORMED_JSON{{{", { status: 200 });
      },
      () => {
        return createJsonResponse(["not", "a", "record"]);
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const invalidJson = await ollama.installed();
    const nonRecord = await ollama.residents();
    await ollama.close();

    expect(invalidJson.ok).toBe(false);
    if (!invalidJson.ok) {
      expect(invalidJson.failure.message).not.toContain(
        "SECRET_MALFORMED_JSON",
      );
      expect(invalidJson.failure.fix).not.toContain("SECRET_MALFORMED_JSON");
      expect(invalidJson.cause).toBeInstanceOf(Error);
    }
    expect(nonRecord.ok).toBe(false);
  });

  it("times out with a short real deadline while reading a slow body and cancels the stream", async () => {
    let cancelled = false;
    const scripted = createScriptedFetch([
      () => {
        return createHangingBodyResponse(() => {
          cancelled = true;
        });
      },
    ]);
    const ollama = createOllama({
      fetcher: scripted.fetcher,
      deadlines: { tagsMs: 25 },
    });

    const result = await ollama.installed();
    await ollama.close();

    expect(cancelled).toBe(true);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.available).toBe(false);
      expect(result.failure.message).toContain("http://127.0.0.1:11434");
      expect(result.failure.message).toContain("GET /api/tags");
      expect(result.failure.message).toContain("25 ms");
      expect(result.failure.fix).toContain("ollama serve");
      expect(result.cause).toBeInstanceOf(Error);
    }
  });

  it("times out deterministically via an injected deadline factory during fetch", async () => {
    let deadlineController: AbortController | undefined;
    let cleanedUp = false;
    const deadlineFactory: CreateDeadlineSignal = () => {
      deadlineController = new AbortController();
      return {
        signal: deadlineController.signal,
        cleanup: () => {
          cleanedUp = true;
        },
      };
    };
    const scripted = createScriptedFetch([
      (request) => {
        return new Promise<Response>((_resolve, reject) => {
          request.signal?.addEventListener(
            "abort",
            () => {
              reject(request.signal?.reason ?? new Error("aborted"));
            },
            { once: true },
          );
          deadlineController?.abort(new Error("deadline expired"));
        });
      },
    ]);
    const ollama = createOllama({
      fetcher: scripted.fetcher,
      createDeadlineSignal: deadlineFactory,
    });

    const result = await ollama.acquire();
    await ollama.close();

    expect(cleanedUp).toBe(true);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.message).toContain("POST /api/generate");
      expect(result.failure.message).toContain("60000 ms");
      expect(result.failure.fix).toContain("ollama serve");
    }
  });

  it("propagates owner AbortSignal cancellation separately before fetch and during slow body reads", async () => {
    const preAborted = new AbortController();
    const preReason = new Error("caller cancelled early");
    preAborted.abort(preReason);

    let bodyCancelled = false;
    let cancelFinished = false;
    const scripted = createScriptedFetch([
      () => {
        return createHangingBodyResponse(async () => {
          bodyCancelled = true;
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 15);
          });
          cancelFinished = true;
        });
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    await expect(ollama.installed(preAborted.signal)).rejects.toBe(preReason);
    expect(scripted.requests).toHaveLength(0);

    const midBodyController = new AbortController();
    const midReason = new Error("caller cancelled mid-body");
    const pending = ollama.installed(midBodyController.signal);
    setTimeout(() => {
      midBodyController.abort(midReason);
    }, 10);

    await expect(pending).rejects.toBe(midReason);
    expect(bodyCancelled).toBe(true);
    expect(cancelFinished).toBe(true);

    const stringAbort = new AbortController();
    stringAbort.abort("cancelled-by-owner");
    await expect(ollama.residents(stringAbort.signal)).rejects.toMatchObject({
      name: "AbortError",
      cause: "cancelled-by-owner",
    });
    await ollama.close();
  });

  it("propagates owner AbortSignal instead of swallowing it on non-2xx and redirect responses", async () => {
    const abortOnErrorController = new AbortController();
    const errorAbortReason = new Error("abort during 500 response");
    let errorBodyCancelled = false;

    const abortDuringCancelController = new AbortController();
    const redirectAbortReason = new Error("abort during 302 body cancel");

    const scripted = createScriptedFetch([
      () => {
        abortOnErrorController.abort(errorAbortReason);
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("SECRET_500"));
          },
          cancel() {
            errorBodyCancelled = true;
          },
        });
        return new Response(body, { status: 500 });
      },
      () => {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("SECRET_302"));
          },
          async cancel() {
            abortDuringCancelController.abort(redirectAbortReason);
          },
        });
        return new Response(body, {
          status: 302,
          headers: { location: "http://127.0.0.1:9999/other" },
        });
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    await expect(ollama.installed(abortOnErrorController.signal)).rejects.toBe(
      errorAbortReason,
    );
    expect(errorBodyCancelled).toBe(true);

    await expect(
      ollama.residents(abortDuringCancelController.signal),
    ).rejects.toBe(redirectAbortReason);
    await ollama.close();
  });
});
