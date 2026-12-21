import type { Dispatcher } from "undici";
import { describe, expect, it, vi } from "vitest";
import { checkMagpieModel } from "../MagpieModelHelpers.ts";
import {
  FIXED_NOW_MS,
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  createObservedShowPayload,
  createObservedTagRow,
  createObservedTagsPayload,
  createSyntheticAcquirePayload,
  createSyntheticPsPayload,
  createSyntheticResidentRow,
} from "../../../runtime/__tests__/observations.ts";

const GIB = 2 ** 30;

function _createFakeDispatcher(): {
  dispatcher: Dispatcher;
  closeSpy: ReturnType<typeof vi.fn<() => Promise<void>>>;
} {
  const closeSpy = vi.fn(async () => {});
  // Undici Dispatcher defines internal members unused by checkMagpieModel.
  const dispatcher = {
    close: closeSpy,
  } as unknown as Dispatcher;
  return { dispatcher, closeSpy };
}

function _createWarmSequenceFetcher(options: {
  tagName: string;
  recordedPaths?: string[];
}): typeof fetch {
  return async (input) => {
    const path = new URL(String(input)).pathname;
    options.recordedPaths?.push(path);
    if (path === "/api/tags") {
      return Response.json(
        createObservedTagsPayload([
          createObservedTagRow({
            name: options.tagName,
            model: options.tagName,
          }),
        ]),
      );
    }
    if (path === "/api/show") {
      return Response.json(createObservedShowPayload());
    }
    if (path === "/api/ps") {
      return Response.json(
        createSyntheticPsPayload([
          createSyntheticResidentRow({
            name: options.tagName,
            model: options.tagName,
            expires_at: new Date(FIXED_NOW_MS + 15 * 60_000).toISOString(),
          }),
        ]),
      );
    }
    return new Response("unexpected", { status: 404 });
  };
}

describe("checkMagpieModel", () => {
  it("accepts the required local model when Ollama reports the bare ID across the full sequence", async () => {
    const recordedPaths: string[] = [];
    const { dispatcher, closeSpy } = _createFakeDispatcher();
    const result = await checkMagpieModel(
      _createWarmSequenceFetcher({
        tagName: OBSERVED_MODEL_ID,
        recordedPaths,
      }),
      {
        now: () => {
          return FIXED_NOW_MS;
        },
        createDispatcher: () => {
          return dispatcher;
        },
      },
    );

    expect(result).toEqual({ available: true });
    expect(recordedPaths).toEqual([
      "/api/tags",
      "/api/show",
      "/api/ps",
      "/api/ps",
    ]);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("accepts the required local model when Ollama reports the latest tag across the full sequence", async () => {
    const recordedPaths: string[] = [];
    const { dispatcher, closeSpy } = _createFakeDispatcher();
    const result = await checkMagpieModel(
      _createWarmSequenceFetcher({
        tagName: `${OBSERVED_MODEL_ID}:latest`,
        recordedPaths,
      }),
      {
        now: () => {
          return FIXED_NOW_MS;
        },
        createDispatcher: () => {
          return dispatcher;
        },
      },
    );

    expect(result).toEqual({ available: true });
    expect(recordedPaths).toEqual([
      "/api/tags",
      "/api/show",
      "/api/ps",
      "/api/ps",
    ]);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("executes cold load admission with progress callback and closes its direct dispatcher", async () => {
    const recordedPaths: string[] = [];
    const progressMessages: string[] = [];
    let isLoaded = false;
    const { dispatcher, closeSpy } = _createFakeDispatcher();
    const result = await checkMagpieModel(
      async (input) => {
        const path = new URL(String(input)).pathname;
        recordedPaths.push(path);
        if (path === "/api/tags") {
          return Response.json(createObservedTagsPayload());
        }
        if (path === "/api/show") {
          return Response.json(createObservedShowPayload());
        }
        if (path === "/api/ps") {
          return Response.json(
            createSyntheticPsPayload(
              isLoaded
                ? [
                    createSyntheticResidentRow({
                      expires_at: new Date(
                        FIXED_NOW_MS + 10 * 60_000,
                      ).toISOString(),
                    }),
                  ]
                : [],
            ),
          );
        }
        if (path === "/api/generate") {
          isLoaded = true;
          return Response.json(createSyntheticAcquirePayload());
        }
        return new Response("unexpected", { status: 404 });
      },
      {
        now: () => {
          return FIXED_NOW_MS;
        },
        availableMemory: () => {
          return 32 * GIB;
        },
        onProgress: (message) => {
          progressMessages.push(message);
        },
        createDispatcher: () => {
          return dispatcher;
        },
      },
    );

    expect(result).toEqual({ available: true });
    expect(recordedPaths).toEqual([
      "/api/tags",
      "/api/show",
      "/api/ps",
      "/api/ps",
      "/api/generate",
      "/api/ps",
    ]);
    expect(progressMessages).toHaveLength(1);
    expect(progressMessages[0]).toContain(OBSERVED_MODEL_ID);
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it.each(["inkling-2-mini-128k:dev", "inkling-2-mini-128k:latest:latest"])(
    "rejects non-prescribed tag %j as missing the prescribed model",
    async (name) => {
      const result = await checkMagpieModel(async () => {
        return Response.json({ models: [{ name }] });
      });

      expect(result).toMatchObject({
        available: false,
        message: expect.stringContaining(OBSERVED_MODEL_ID),
        fix: expect.stringContaining(OBSERVED_PINNED_DIGEST),
      });
    },
  );

  it.each([
    " inkling-2-mini-128k",
    "inkling-2-mini-128k ",
    "inkling-2-mini-128k:latest ",
  ])(
    "rejects whitespace model name variant %j as invalid metadata",
    async (name) => {
      const result = await checkMagpieModel(async () => {
        return Response.json({ models: [{ name }] });
      });

      expect(result).toMatchObject({
        available: false,
        message: expect.stringContaining("GET /api/tags"),
        fix: expect.stringContaining(`ollama show ${OBSERVED_MODEL_ID}`),
      });
    },
  );

  it("names the server fix and closes its direct dispatcher when Ollama is unavailable", async () => {
    const { dispatcher, closeSpy } = _createFakeDispatcher();
    const result = await checkMagpieModel(
      async () => {
        throw new Error("connection refused");
      },
      {
        createDispatcher: () => {
          return dispatcher;
        },
      },
    );

    expect(result).toMatchObject({
      available: false,
      message: expect.stringContaining("Ollama"),
      fix: expect.stringContaining("ollama serve"),
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("names the required model creation fix when the model is missing", async () => {
    const result = await checkMagpieModel(async () => {
      return Response.json({ models: [{ name: "inkling-2-mini" }] });
    });

    expect(result).toMatchObject({
      available: false,
      message: expect.stringContaining("inkling-2-mini-128k"),
      fix: expect.stringContaining("num_ctx 131072"),
    });
    if (!result.available) {
      expect(result.fix).toContain("FROM inkling-2-mini");
      expect(result.fix).toContain(
        `ollama create ${OBSERVED_MODEL_ID} -f Modelfile`,
      );
      expect(result.fix).toContain(OBSERVED_PINNED_DIGEST);
    }
  });

  it("denies HTTP redirects and passes redirect: error with a timeout signal and closes dispatcher", async () => {
    let seenInit: RequestInit | undefined;
    const { dispatcher, closeSpy } = _createFakeDispatcher();
    const result = await checkMagpieModel(
      async (_input, init) => {
        seenInit = init;
        return new Response(null, {
          status: 302,
          headers: { location: "https://evil.invalid/api/tags" },
        });
      },
      {
        createDispatcher: () => {
          return dispatcher;
        },
      },
    );

    expect(seenInit?.redirect).toBe("error");
    expect(seenInit?.signal).toBeInstanceOf(AbortSignal);
    expect(result).toMatchObject({
      available: false,
      message: expect.stringContaining("redirect"),
    });
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("reports endpoint, operation, deadline, and server fix on timeout and closes dispatcher", async () => {
    const { dispatcher, closeSpy } = _createFakeDispatcher();
    const result = await checkMagpieModel(
      (_input, init) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              reject(init.signal?.reason ?? new Error("aborted"));
            },
            { once: true },
          );
        });
      },
      {
        deadlines: { tagsMs: 25 },
        createDispatcher: () => {
          return dispatcher;
        },
      },
    );

    expect(result).toMatchObject({
      available: false,
      message: expect.stringContaining("25 ms"),
      fix: expect.stringContaining("ollama serve"),
    });
    if (!result.available) {
      expect(result.message).toContain("GET /api/tags");
      expect(result.message).toContain("http://127.0.0.1:11434");
      expect(result.fix).toContain("retry");
    }
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });

  it("closes its direct dispatcher even when a caller abort rejects preflight", async () => {
    const controller = new AbortController();
    controller.abort(new Error("caller cancelled"));
    const { dispatcher, closeSpy } = _createFakeDispatcher();

    await expect(
      checkMagpieModel(
        async () => {
          return Response.json(createObservedTagsPayload());
        },
        {
          signal: controller.signal,
          createDispatcher: () => {
            return dispatcher;
          },
        },
      ),
    ).rejects.toThrow("caller cancelled");
    expect(closeSpy).toHaveBeenCalledTimes(1);
  });
});
