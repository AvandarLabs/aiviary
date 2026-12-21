import { getGlobalDispatcher } from "undici";
import type { Dispatcher } from "undici";
import { describe, expect, it } from "vitest";
import {
  FIXED_NOW_MS,
  OBSERVED_CONTEXT_LENGTH,
  OBSERVED_INSTALLED_SIZE,
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  SYNTHETIC_LOADED_SIZE,
  createObservedShowPayload,
  createObservedTagsPayload,
  createSyntheticAcquirePayload,
  createSyntheticPsPayload,
} from "../../__tests__/observations.ts";
import {
  OLLAMA_DEADLINES,
  createDirectDispatcher,
  createOllama,
} from "../ollama.ts";
import type { CreateDeadlineSignal } from "../ollama.ts";
import {
  createJsonResponse,
  createScriptedFetch,
} from "./ollamaTestHelpers.ts";

describe("createOllama", () => {
  it("executes the four bounded loopback operations with exact request contracts", async () => {
    const dispatcher = createDirectDispatcher();
    const globalBefore = getGlobalDispatcher();
    const recordedDeadlines: number[] = [];
    const deadlineFactory: CreateDeadlineSignal = (timeoutMs) => {
      recordedDeadlines.push(timeoutMs);
      const controller = new AbortController();
      return { signal: controller.signal, cleanup: () => {} };
    };
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(createObservedTagsPayload());
      },
      () => {
        return createJsonResponse(createObservedShowPayload());
      },
      () => {
        return createJsonResponse(createSyntheticPsPayload());
      },
      () => {
        return createJsonResponse(createSyntheticAcquirePayload());
      },
    ]);

    const ollama = createOllama({
      fetcher: scripted.fetcher,
      dispatcher,
      createDeadlineSignal: deadlineFactory,
    });

    const installed = await ollama.installed();
    const configuration = await ollama.configuration();
    const residents = await ollama.residents();
    const acquire = await ollama.acquire();
    await ollama.close();

    expect(installed).toEqual({
      ok: true,
      value: {
        name: `${OBSERVED_MODEL_ID}:latest`,
        digest: OBSERVED_PINNED_DIGEST,
        installedBytes: OBSERVED_INSTALLED_SIZE,
      },
    });
    expect(configuration).toEqual({
      ok: true,
      value: {
        architecture: "inkling2_loop",
        family: "inkling2_loop",
        quantizationLevel: "nvfp4",
        runner: "mlx",
        capabilities: ["completion", "vision", "tools", "thinking"],
        thinkingDefault: "high",
        configuredContextLength: OBSERVED_CONTEXT_LENGTH,
      },
    });
    expect(residents).toEqual({
      ok: true,
      value: {
        target: {
          name: `${OBSERVED_MODEL_ID}:latest`,
          digest: OBSERVED_PINNED_DIGEST,
          size: SYNTHETIC_LOADED_SIZE,
          sizeVram: SYNTHETIC_LOADED_SIZE,
          contextLength: OBSERVED_CONTEXT_LENGTH,
          expiresAtMs: FIXED_NOW_MS + 600_000,
          isIndefiniteLease: false,
          runner: "mlx",
        },
        foreignCount: 0,
        foreignIdentities: [],
      },
    });
    expect(acquire).toEqual({
      ok: true,
      value: {
        model: OBSERVED_MODEL_ID,
        done: true,
        doneReason: "load",
      },
    });

    expect(
      scripted.requests.map(({ path }) => {
        return path;
      }),
    ).toEqual(["/api/tags", "/api/show", "/api/ps", "/api/generate"]);
    expect(
      scripted.requests.map(({ method }) => {
        return method;
      }),
    ).toEqual(["GET", "POST", "GET", "POST"]);
    expect(
      scripted.requests.map(({ url }) => {
        return url;
      }),
    ).toEqual([
      "http://127.0.0.1:11434/api/tags",
      "http://127.0.0.1:11434/api/show",
      "http://127.0.0.1:11434/api/ps",
      "http://127.0.0.1:11434/api/generate",
    ]);
    expect(scripted.requests[0]?.body).toBeUndefined();
    expect(scripted.requests[1]?.body).toEqual({ model: OBSERVED_MODEL_ID });
    expect(scripted.requests[2]?.body).toBeUndefined();
    expect(scripted.requests.at(-1)?.body).toEqual({
      model: OBSERVED_MODEL_ID,
      stream: false,
      keep_alive: "10m",
    });
    scripted.requests.forEach((request) => {
      expect(request.dispatcher).toBe(dispatcher);
      expect(request.redirect).toBe("error");
      expect(request.signal).toBeInstanceOf(AbortSignal);
    });
    expect(recordedDeadlines).toEqual([
      OLLAMA_DEADLINES.tagsMs,
      OLLAMA_DEADLINES.showMs,
      OLLAMA_DEADLINES.psMs,
      OLLAMA_DEADLINES.generateMs,
    ]);
    expect(recordedDeadlines).toEqual([3000, 3000, 3000, 60000]);
    expect(getGlobalDispatcher()).toBe(globalBefore);

    // Caller owns injected dispatcher; ollama.close() must not close it.
    await dispatcher.close();
  });

  it("creates and closes an owned direct dispatcher without mutating global dispatcher", async () => {
    const globalBefore = getGlobalDispatcher();
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(createObservedTagsPayload());
      },
    ]);

    const ollama = createOllama({ fetcher: scripted.fetcher });
    const result = await ollama.installed();

    expect(result.ok).toBe(true);
    const attached = scripted.requests[0]?.dispatcher as Dispatcher | undefined;
    expect(attached).toBeDefined();
    expect(typeof attached?.dispatch).toBe("function");
    expect(typeof attached?.close).toBe("function");
    expect(getGlobalDispatcher()).toBe(globalBefore);

    await ollama.close();
    await ollama.close();
  });

  it("awaits the same in-flight owned dispatcher.close() across concurrent close() calls", async () => {
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(createObservedTagsPayload());
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });
    await ollama.installed();

    const attached = scripted.requests[0]?.dispatcher as Dispatcher | undefined;
    expect(attached).toBeDefined();
    const originalClose = attached!.close.bind(attached);
    let closeCalls = 0;
    let resolveClose: (() => void) | undefined;
    attached!.close = () => {
      closeCalls += 1;
      return new Promise<void>((resolve) => {
        resolveClose = resolve;
      });
    };

    let firstSettled = false;
    let secondSettled = false;
    const firstClose = ollama.close().then(() => {
      firstSettled = true;
    });
    const secondClose = ollama.close().then(() => {
      secondSettled = true;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(closeCalls).toBe(1);
    expect(firstSettled).toBe(false);
    expect(secondSettled).toBe(false);

    resolveClose?.();
    await Promise.all([firstClose, secondClose]);
    expect(firstSettled).toBe(true);
    expect(secondSettled).toBe(true);
    await originalClose();
  });

  it("accepts globalThis.fetch directly without casts and closes owned dispatcher cleanly", async () => {
    const ollama = createOllama({ fetcher: fetch });
    await ollama.close();
  });

  it("rejects unexpected extra fetch calls in test harnesses", async () => {
    const scripted = createScriptedFetch([]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.installed();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.available).toBe(false);
      expect(result.cause).toBeInstanceOf(Error);
    }
    await ollama.close();
  });
});
