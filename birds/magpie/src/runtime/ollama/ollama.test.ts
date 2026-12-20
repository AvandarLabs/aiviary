import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { getGlobalDispatcher } from "undici";
import type { Dispatcher } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import {
  FIXED_NOW_MS,
  FOREIGN_DIGEST_ALPHA,
  FOREIGN_DIGEST_BETA,
  OBSERVED_CONTEXT_LENGTH,
  OBSERVED_INSTALLED_SIZE,
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  SYNTHETIC_LOADED_SIZE,
  WRONG_BUILD_DIGEST,
  createObservedShowPayload,
  createObservedTagRow,
  createObservedTagsPayload,
  createSyntheticAcquirePayload,
  createSyntheticForeignResidentRow,
  createSyntheticPsPayload,
  createSyntheticResidentRow,
} from "../__tests__/observations.ts";
import {
  MAX_RESPONSE_BYTES,
  OLLAMA_DEADLINES,
  createDirectDispatcher,
  createOllama,
} from "./ollama.ts";
import type {
  CreateDeadlineSignal,
  OllamaFetcher,
  OllamaRequestInit,
} from "./ollama.ts";

type RecordedRequest = {
  method: string;
  url: string;
  path: string;
  body: unknown;
  dispatcher: unknown;
  redirect: RequestInit["redirect"];
  signal: AbortSignal | undefined;
};

type ScriptedResponseHandler = (
  request: RecordedRequest,
) => Promise<Response> | Response;

type ScriptedFetch = {
  fetcher: OllamaFetcher;
  requests: RecordedRequest[];
};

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

function _parseRequestBody(rawBody: OllamaRequestInit["body"]): unknown {
  if (typeof rawBody !== "string") {
    return rawBody;
  }
  return JSON.parse(rawBody) as unknown;
}

function _createScriptedFetch(
  handlers: readonly ScriptedResponseHandler[],
): ScriptedFetch {
  const requests: RecordedRequest[] = [];
  let callIndex = 0;

  const fetcher: OllamaFetcher = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const parsedUrl = new URL(url);
    const recorded: RecordedRequest = {
      method: init?.method ?? "GET",
      url,
      path: parsedUrl.pathname,
      body: _parseRequestBody(init?.body),
      dispatcher: init?.dispatcher,
      redirect: init?.redirect,
      signal: init?.signal ?? undefined,
    };
    requests.push(recorded);
    const handler = handlers[callIndex];
    callIndex += 1;
    if (handler === undefined) {
      throw new Error(
        `Unexpected Ollama fetch call #${callIndex}: ${recorded.method} ${recorded.path}`,
      );
    }
    return await handler(recorded);
  };

  return { fetcher, requests };
}

function _createJsonResponse(payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function _createHangingBodyResponse(
  onCancel: () => Promise<void> | void,
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start() {
      // Never enqueues or closes until cancelled or aborted.
    },
    cancel() {
      return onCancel();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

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
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(createObservedTagsPayload());
      },
      () => {
        return _createJsonResponse(createObservedShowPayload());
      },
      () => {
        return _createJsonResponse(createSyntheticPsPayload());
      },
      () => {
        return _createJsonResponse(createSyntheticAcquirePayload());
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
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(createObservedTagsPayload());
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
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(createObservedTagsPayload());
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
    const scripted = _createScriptedFetch([]);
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

describe("installed (GET /api/tags) validation", () => {
  it("accepts blank tag family/quantization, uppercase sha256 digest, and unrelated installed entries", async () => {
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(
          createObservedTagsPayload([
            {
              name: "gemma3:4b",
              model: "gemma3:4b",
              digest: FOREIGN_DIGEST_ALPHA,
              size: 1024,
            },
            createObservedTagRow({
              name: OBSERVED_MODEL_ID,
              model: `${OBSERVED_MODEL_ID}:latest`,
              digest: `sha256:${OBSERVED_PINNED_DIGEST.toUpperCase()}`,
              details: { family: "", quantization_level: "" },
            }),
          ]),
        );
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.installed();
    await ollama.close();

    expect(result).toEqual({
      ok: true,
      value: {
        name: OBSERVED_MODEL_ID,
        digest: OBSERVED_PINNED_DIGEST,
        installedBytes: OBSERVED_INSTALLED_SIZE,
      },
    });
  });

  it("returns actionable Modelfile recovery when the prescribed tag is absent", async () => {
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(
          createObservedTagsPayload([
            { name: "inkling-2-mini", digest: FOREIGN_DIGEST_ALPHA, size: 100 },
          ]),
        );
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.installed();
    await ollama.close();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.available).toBe(false);
      expect(result.failure.message).toContain(OBSERVED_MODEL_ID);
      expect(result.failure.fix).toContain("FROM inkling-2-mini");
      expect(result.failure.fix).toContain("PARAMETER num_ctx 131072");
      expect(result.failure.fix).toContain(
        `ollama create ${OBSERVED_MODEL_ID} -f Modelfile`,
      );
      expect(result.failure.fix).toContain(OBSERVED_PINNED_DIGEST);
    }
  });

  it("reports observed and expected digest when the installed build does not match", async () => {
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(
          createObservedTagsPayload([
            createObservedTagRow({ digest: WRONG_BUILD_DIGEST }),
          ]),
        );
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.installed();
    await ollama.close();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.available).toBe(false);
      expect(result.failure.message).toContain(WRONG_BUILD_DIGEST);
      expect(result.failure.message).toContain(OBSERVED_PINNED_DIGEST);
      expect(result.failure.fix).toContain("ollama --version");
      expect(result.failure.fix).toContain(`ollama show ${OBSERVED_MODEL_ID}`);
    }
  });

  it.each([
    ["missing models array", {}],
    ["non-array models", { models: "invalid" }],
    ["HTTP 200 error field", { error: "SECRET_TAG_ERROR", models: [] }],
    [
      "duplicate target rows",
      createObservedTagsPayload([
        createObservedTagRow({ name: OBSERVED_MODEL_ID }),
        createObservedTagRow({ name: `${OBSERVED_MODEL_ID}:latest` }),
      ]),
    ],
    [
      "conflicting name/model alias",
      createObservedTagsPayload([
        createObservedTagRow({ model: "other-model" }),
      ]),
    ],
    [
      "remote target candidate",
      createObservedTagsPayload([
        createObservedTagRow({ remote_host: "https://ollama.com:443" }),
      ]),
    ],
    [
      "missing size",
      createObservedTagsPayload([createObservedTagRow({ size: undefined })]),
    ],
    [
      "zero size",
      createObservedTagsPayload([createObservedTagRow({ size: 0 })]),
    ],
    [
      "negative size",
      createObservedTagsPayload([createObservedTagRow({ size: -10 })]),
    ],
    [
      "non-integer size",
      createObservedTagsPayload([createObservedTagRow({ size: 1234.5 })]),
    ],
    [
      "unsafe integer size",
      createObservedTagsPayload([
        createObservedTagRow({ size: Number.MAX_SAFE_INTEGER + 1 }),
      ]),
    ],
    [
      "string size",
      createObservedTagsPayload([
        createObservedTagRow({ size: String(OBSERVED_INSTALLED_SIZE) }),
      ]),
    ],
    [
      "non-object details",
      createObservedTagsPayload([createObservedTagRow({ details: "bad" })]),
    ],
  ])("rejects invalid /api/tags payload: %s", async (_label, payload) => {
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(payload);
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.installed();
    await ollama.close();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.available).toBe(false);
      expect(result.failure.message).not.toContain("SECRET_TAG_ERROR");
      expect(result.failure.fix).not.toContain("SECRET_TAG_ERROR");
    }
  });

  it("reports details rather than size when /api/tags details is malformed", async () => {
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(
          createObservedTagsPayload([createObservedTagRow({ details: "bad" })]),
        );
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.installed();
    await ollama.close();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.message).toContain("details");
      expect(result.failure.message).not.toContain("invalid size");
    }
  });
});

describe("configuration (POST /api/show) validation", () => {
  it("accepts required capabilities without vision and flexible num_ctx whitespace", async () => {
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(
          createObservedShowPayload({
            capabilities: ["completion", "tools", "thinking"],
            parameters: "temperature 0.7\r\n\tnum_ctx\t131072  \r\nstop <end>",
          }),
        );
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.configuration();
    await ollama.close();

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.configuredContextLength).toBe(131_072);
      expect(result.value.capabilities).toEqual([
        "completion",
        "tools",
        "thinking",
      ]);
    }
  });

  it.each([
    [
      "HTTP 200 error field",
      createObservedShowPayload({ error: "SECRET_SHOW_ERROR" }),
    ],
    [
      "missing model_info",
      createObservedShowPayload({ model_info: undefined }),
    ],
    [
      "wrong architecture",
      createObservedShowPayload({
        model_info: {
          "general.architecture": "llama",
          "inkling2_loop.context_length": 1_048_576,
        },
      }),
    ],
    [
      "missing architecture",
      createObservedShowPayload({
        model_info: { "inkling2_loop.context_length": 1_048_576 },
      }),
    ],
    [
      "zero architecture context ceiling",
      createObservedShowPayload({
        model_info: {
          "general.architecture": "inkling2_loop",
          "inkling2_loop.context_length": 0,
        },
      }),
    ],
    [
      "non-integer architecture context ceiling",
      createObservedShowPayload({
        model_info: {
          "general.architecture": "inkling2_loop",
          "inkling2_loop.context_length": 1048576.5,
        },
      }),
    ],
    [
      "unsafe architecture context ceiling",
      createObservedShowPayload({
        model_info: {
          "general.architecture": "inkling2_loop",
          "inkling2_loop.context_length": Number.MAX_SAFE_INTEGER + 1,
        },
      }),
    ],
    ["missing details", createObservedShowPayload({ details: undefined })],
    [
      "wrong details.family",
      createObservedShowPayload({
        details: {
          family: "qwen3",
          quantization_level: "nvfp4",
          runner: "mlx",
        },
      }),
    ],
    [
      "wrong details.quantization_level",
      createObservedShowPayload({
        details: {
          family: "inkling2_loop",
          quantization_level: "Q8_0",
          runner: "mlx",
        },
      }),
    ],
    [
      "wrong details.runner",
      createObservedShowPayload({
        details: {
          family: "inkling2_loop",
          quantization_level: "nvfp4",
          runner: "llama.cpp",
        },
      }),
    ],
    [
      "missing details.runner",
      createObservedShowPayload({
        details: {
          family: "inkling2_loop",
          quantization_level: "nvfp4",
        },
      }),
    ],
    [
      "conflicting top-level runner",
      createObservedShowPayload({ runner: "llama.cpp" }),
    ],
    [
      "conflicting model identity",
      createObservedShowPayload({ model: "inkling-2-mini-128k:dev" }),
    ],
    [
      "conflicting name identity",
      createObservedShowPayload({ name: "other-model" }),
    ],
    [
      "conflicting digest",
      createObservedShowPayload({ digest: WRONG_BUILD_DIGEST }),
    ],
    [
      "remote host indicator",
      createObservedShowPayload({ remote_host: "https://ollama.com:443" }),
    ],
    [
      "missing completion capability",
      createObservedShowPayload({
        capabilities: ["vision", "tools", "thinking"],
      }),
    ],
    [
      "missing tools capability",
      createObservedShowPayload({
        capabilities: ["completion", "vision", "thinking"],
      }),
    ],
    [
      "missing thinking capability",
      createObservedShowPayload({
        capabilities: ["completion", "vision", "tools"],
      }),
    ],
    [
      "non-string capability entry",
      createObservedShowPayload({
        capabilities: ["completion", "tools", "thinking", 42],
      }),
    ],
    [
      "missing thinking object",
      createObservedShowPayload({ thinking: undefined }),
    ],
    [
      "wrong thinking.default",
      createObservedShowPayload({ thinking: { default: "medium" } }),
    ],
    [
      "missing parameters even when architecture context_length is 1048576",
      createObservedShowPayload({ parameters: undefined }),
    ],
    [
      "empty parameters even when architecture context_length is 1048576",
      createObservedShowPayload({ parameters: "" }),
    ],
    [
      "wrong num_ctx value",
      createObservedShowPayload({ parameters: "num_ctx 4096" }),
    ],
    [
      "leading zero num_ctx value",
      createObservedShowPayload({ parameters: "num_ctx 0131072" }),
    ],
    [
      "trailing tokens on num_ctx line",
      createObservedShowPayload({ parameters: "num_ctx 131072 extra" }),
    ],
    [
      "duplicate valid num_ctx lines",
      createObservedShowPayload({
        parameters: "num_ctx 131072\nnum_ctx 131072",
      }),
    ],
    [
      "valid num_ctx line plus conflicting directive",
      createObservedShowPayload({
        parameters: "num_ctx 131072\nnum_ctx 4096",
      }),
    ],
    [
      "valid num_ctx line plus extra malformed directive",
      createObservedShowPayload({
        parameters: "num_ctx 131072\nnum_ctx bogus",
      }),
    ],
    [
      "valid num_ctx line plus bare num_ctx directive",
      createObservedShowPayload({
        parameters: "num_ctx 131072\nnum_ctx",
      }),
    ],
  ])("rejects mutated /api/show payload: %s", async (_label, payload) => {
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(payload);
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.configuration();
    await ollama.close();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.available).toBe(false);
      expect(result.failure.message).toContain("http://127.0.0.1:11434");
      expect(result.failure.message).not.toContain("SECRET_SHOW_ERROR");
      expect(result.failure.fix).toContain("ollama --version");
      expect(result.failure.fix).toContain(`ollama show ${OBSERVED_MODEL_ID}`);
    }
  });
});

describe("residents (GET /api/ps) validation", () => {
  it("decodes an empty resident list as absent target with zero foreign residents", async () => {
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(createSyntheticPsPayload([]));
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.residents();
    await ollama.close();

    expect(result).toEqual({
      ok: true,
      value: {
        target: undefined,
        foreignCount: 0,
        foreignIdentities: [],
      },
    });
  });

  it("returns sorted foreignIdentities independent of list order and ignores expiry countdowns", async () => {
    const foreignA = createSyntheticForeignResidentRow({
      name: "alpha:latest",
      digest: `sha256:${FOREIGN_DIGEST_ALPHA.toUpperCase()}`,
      expiresAtMs: FIXED_NOW_MS + 120_000,
    });
    const foreignB = createSyntheticForeignResidentRow({
      name: "beta:latest",
      digest: FOREIGN_DIGEST_BETA,
      expiresAtMs: FIXED_NOW_MS + 500_000,
    });
    const foreignRemote = {
      name: "ollama.com/cloud:latest",
      model: "ollama.com/cloud:latest",
      remote_host: "https://ollama.com:443",
      remote_model: "cloud:latest",
    };
    const target = createSyntheticResidentRow({
      expires_at: "2026-12-20T07:10:00.123456789-05:00",
    });

    const scriptedFirst = _createScriptedFetch([
      () => {
        return _createJsonResponse(
          createSyntheticPsPayload([foreignRemote, foreignB, target, foreignA]),
        );
      },
    ]);
    const scriptedSecond = _createScriptedFetch([
      () => {
        return _createJsonResponse(
          createSyntheticPsPayload([foreignA, target, foreignRemote, foreignB]),
        );
      },
    ]);

    const first = createOllama({ fetcher: scriptedFirst.fetcher });
    const second = createOllama({ fetcher: scriptedSecond.fetcher });
    const firstResult = await first.residents();
    const secondResult = await second.residents();
    await first.close();
    await second.close();

    expect(firstResult).toEqual(secondResult);
    expect(firstResult.ok).toBe(true);
    if (firstResult.ok) {
      expect(firstResult.value.foreignCount).toBe(3);
      expect(firstResult.value.foreignIdentities).toEqual([
        { name: "alpha:latest", digest: FOREIGN_DIGEST_ALPHA },
        { name: "beta:latest", digest: FOREIGN_DIGEST_BETA },
        { name: "ollama.com/cloud:latest", digest: undefined },
      ]);
      expect(firstResult.value.target?.expiresAtMs).toBe(
        Date.parse("2026-12-20T07:10:00.123456789-05:00"),
      );
    }
  });

  it("keeps lease time comparisons out of decoding and allows omitted runner on /api/ps", async () => {
    const pastIso = "2020-01-01T00:00:00Z";
    const row = createSyntheticResidentRow({
      expires_at: pastIso,
      details: undefined,
    });
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(createSyntheticPsPayload([row]));
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.residents();
    await ollama.close();

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.target?.expiresAtMs).toBe(Date.parse(pastIso));
      expect(result.value.target?.runner).toBeUndefined();
    }
  });

  it("decodes positive partial-GPU and non-131072 active lengths for policy admission", async () => {
    const row = createSyntheticResidentRow({
      size: SYNTHETIC_LOADED_SIZE,
      size_vram: Math.floor(SYNTHETIC_LOADED_SIZE / 2),
      context_length: 4096,
    });
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(createSyntheticPsPayload([row]));
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.residents();
    await ollama.close();

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.target?.size).toBe(SYNTHETIC_LOADED_SIZE);
      expect(result.value.target?.sizeVram).toBe(
        Math.floor(SYNTHETIC_LOADED_SIZE / 2),
      );
      expect(result.value.target?.contextLength).toBe(4096);
    }
  });

  it("decodes CPU-only zero size_vram as a valid numeric observation", async () => {
    const row = createSyntheticResidentRow({
      size: SYNTHETIC_LOADED_SIZE,
      size_vram: 0,
    });
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(createSyntheticPsPayload([row]));
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.residents();
    await ollama.close();

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.target?.size).toBe(SYNTHETIC_LOADED_SIZE);
      expect(result.value.target?.sizeVram).toBe(0);
    }
  });

  it.each([
    ["0001-01-01T00:00:00Z", true],
    ["0001-01-01T00:00:00+00:00", true],
    ["0001-01-01T00:00:00.000000000Z", true],
    ["0001-01-01T00:00:00.0005Z", false],
    ["0001-01-01T00:00:00.000000001Z", false],
    ["0001-01-01T00:00:00.0005+00:00", false],
    [new Date(FIXED_NOW_MS + 600_000).toISOString(), false],
  ] as const)(
    "classifies exact zero-instant RFC3339Nano timestamp %s as indefinite=%s",
    async (expiresAt, expectedIndefinite) => {
      const row = createSyntheticResidentRow({ expires_at: expiresAt });
      const scripted = _createScriptedFetch([
        () => {
          return _createJsonResponse(createSyntheticPsPayload([row]));
        },
      ]);
      const ollama = createOllama({ fetcher: scripted.fetcher });

      const result = await ollama.residents();
      await ollama.close();

      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.target?.isIndefiniteLease).toBe(expectedIndefinite);
      }
    },
  );

  it.each([
    ["missing models array", {}],
    ["non-array models", { models: null }],
    ["HTTP 200 error field", { error: "SECRET_PS_ERROR", models: [] }],
    [
      "duplicate target rows",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ name: OBSERVED_MODEL_ID }),
        createSyntheticResidentRow({ name: `${OBSERVED_MODEL_ID}:latest` }),
      ]),
    ],
    [
      "conflicting name/model alias",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ model: "other-model" }),
      ]),
    ],
    [
      "wrong target digest",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ digest: WRONG_BUILD_DIGEST }),
      ]),
    ],
    [
      "remote target indicator",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ remote_host: "https://ollama.com:443" }),
      ]),
    ],
    [
      "non-MLX top-level runner",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ runner: "llama.cpp" }),
      ]),
    ],
    [
      "non-MLX details.runner",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ details: { runner: "llama.cpp" } }),
      ]),
    ],
    [
      "conflicting runner fields",
      createSyntheticPsPayload([
        createSyntheticResidentRow({
          runner: "mlx",
          details: { runner: "llama.cpp" },
        }),
      ]),
    ],
    [
      "zero size",
      createSyntheticPsPayload([createSyntheticResidentRow({ size: 0 })]),
    ],
    [
      "negative size",
      createSyntheticPsPayload([createSyntheticResidentRow({ size: -1 })]),
    ],
    [
      "non-integer size",
      createSyntheticPsPayload([createSyntheticResidentRow({ size: 100.5 })]),
    ],
    [
      "unsafe integer size",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ size: Number.MAX_SAFE_INTEGER + 1 }),
      ]),
    ],
    [
      "negative size_vram",
      createSyntheticPsPayload([createSyntheticResidentRow({ size_vram: -5 })]),
    ],
    [
      "non-integer size_vram",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ size_vram: 42.25 }),
      ]),
    ],
    [
      "unsafe integer size_vram",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ size_vram: Number.MAX_SAFE_INTEGER + 1 }),
      ]),
    ],
    [
      "missing context_length",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ context_length: undefined }),
      ]),
    ],
    [
      "missing context_length even when model_info ceiling is present",
      createSyntheticPsPayload([
        createSyntheticResidentRow({
          context_length: undefined,
          model_info: { "inkling2_loop.context_length": 1_048_576 },
        }),
      ]),
    ],
    [
      "zero context_length",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ context_length: 0 }),
      ]),
    ],
    [
      "negative context_length",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ context_length: -131072 }),
      ]),
    ],
    [
      "non-integer context_length",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ context_length: 131072.5 }),
      ]),
    ],
    [
      "unsafe integer context_length",
      createSyntheticPsPayload([
        createSyntheticResidentRow({
          context_length: Number.MAX_SAFE_INTEGER + 1,
        }),
      ]),
    ],
    [
      "missing expires_at",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ expires_at: undefined }),
      ]),
    ],
    [
      "expires_at without timezone",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ expires_at: "2026-12-20T12:10:00" }),
      ]),
    ],
    [
      "date-only expires_at",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ expires_at: "2026-12-20" }),
      ]),
    ],
    [
      "invalid calendar day expires_at",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ expires_at: "2026-02-30T12:00:00Z" }),
      ]),
    ],
    [
      "garbage expires_at",
      createSyntheticPsPayload([
        createSyntheticResidentRow({ expires_at: "not-a-timestamp" }),
      ]),
    ],
  ])("rejects invalid /api/ps payload: %s", async (_label, payload) => {
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(payload);
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.residents();
    await ollama.close();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.available).toBe(false);
      expect(result.failure.message).not.toContain("SECRET_PS_ERROR");
      expect(result.failure.fix).not.toContain("SECRET_PS_ERROR");
    }
  });
});

describe("acquire (POST /api/generate) validation", () => {
  it("accepts :latest identity on completed load without generated content", async () => {
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(
          createSyntheticAcquirePayload({
            model: `${OBSERVED_MODEL_ID}:latest`,
            response: "",
            done: true,
            done_reason: "load",
          }),
        );
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.acquire();
    await ollama.close();

    expect(result).toEqual({
      ok: true,
      value: {
        model: `${OBSERVED_MODEL_ID}:latest`,
        done: true,
        doneReason: "load",
      },
    });
  });

  it.each([
    [
      "HTTP 200 error field",
      createSyntheticAcquirePayload({ error: "SECRET_ACQUIRE_ERROR" }),
    ],
    ["missing model", createSyntheticAcquirePayload({ model: undefined })],
    [
      "wrong model tag",
      createSyntheticAcquirePayload({ model: `${OBSERVED_MODEL_ID}:dev` }),
    ],
    [
      "conflicting name",
      createSyntheticAcquirePayload({ name: "other-model" }),
    ],
    [
      "wrong digest",
      createSyntheticAcquirePayload({ digest: WRONG_BUILD_DIGEST }),
    ],
    ["wrong runner", createSyntheticAcquirePayload({ runner: "llama.cpp" })],
    [
      "remote indicator",
      createSyntheticAcquirePayload({ remote_host: "https://ollama.com:443" }),
    ],
    ["done false", createSyntheticAcquirePayload({ done: false })],
    ["missing done", createSyntheticAcquirePayload({ done: undefined })],
    [
      "missing done_reason",
      createSyntheticAcquirePayload({ done_reason: undefined }),
    ],
    [
      "conflicting done_reason unload",
      createSyntheticAcquirePayload({ done_reason: "unload" }),
    ],
    [
      "conflicting done_reason stop",
      createSyntheticAcquirePayload({ done_reason: "stop" }),
    ],
    [
      "conflicting done_reason length",
      createSyntheticAcquirePayload({ done_reason: "length" }),
    ],
    [
      "generated response text",
      createSyntheticAcquirePayload({ response: "hello" }),
    ],
    [
      "non-string response field",
      createSyntheticAcquirePayload({ response: 123 }),
    ],
    [
      "generated thinking text",
      createSyntheticAcquirePayload({ thinking: "reasoning..." }),
    ],
    [
      "generated tool_calls",
      createSyntheticAcquirePayload({ tool_calls: [{ name: "bash" }] }),
    ],
    [
      "generated toolCalls",
      createSyntheticAcquirePayload({ toolCalls: [{ name: "bash" }] }),
    ],
    [
      "empty tool_calls masking non-empty toolCalls",
      createSyntheticAcquirePayload({
        tool_calls: [],
        toolCalls: [{ name: "bash" }],
      }),
    ],
    [
      "empty tool_calls masking non-array toolCalls",
      createSyntheticAcquirePayload({
        tool_calls: [],
        toolCalls: "bad",
      }),
    ],
    [
      "empty toolCalls masking non-empty tool_calls",
      createSyntheticAcquirePayload({
        toolCalls: [],
        tool_calls: [{ name: "bash" }],
      }),
    ],
    [
      "unexpected chat message",
      createSyntheticAcquirePayload({
        message: { role: "assistant", content: "hi" },
      }),
    ],
    [
      "unexpected OpenAI choices",
      createSyntheticAcquirePayload({ choices: [{ text: "hi" }] }),
    ],
    ["nonzero eval_count", createSyntheticAcquirePayload({ eval_count: 1 })],
    [
      "nonzero prompt_eval_count",
      createSyntheticAcquirePayload({ prompt_eval_count: 12 }),
    ],
    [
      "invalid created_at timestamp",
      createSyntheticAcquirePayload({ created_at: "2026-12-20T12:00:00" }),
    ],
  ])("rejects invalid /api/generate payload: %s", async (_label, payload) => {
    const scripted = _createScriptedFetch([
      () => {
        return _createJsonResponse(payload);
      },
    ]);
    const ollama = createOllama({ fetcher: scripted.fetcher });

    const result = await ollama.acquire();
    await ollama.close();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.failure.available).toBe(false);
      expect(result.failure.message).not.toContain("SECRET_ACQUIRE_ERROR");
      expect(result.failure.fix).not.toContain("SECRET_ACQUIRE_ERROR");
    }
  });
});

describe("HTTP semantics, timeouts, body cancellation, and abort propagation", () => {
  it("rejects 3xx responses and cancels unread bodies", async () => {
    let cancelled = false;
    const scripted = _createScriptedFetch([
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
    const redirectedResponse = _createJsonResponse(createObservedTagsPayload());
    Object.defineProperty(redirectedResponse, "redirected", { value: true });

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

    const scripted = _createScriptedFetch([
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
    const scripted = _createScriptedFetch([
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
    const scripted = _createScriptedFetch([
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
    const scripted = _createScriptedFetch([
      () => {
        return new Response("SECRET_MALFORMED_JSON{{{", { status: 200 });
      },
      () => {
        return _createJsonResponse(["not", "a", "record"]);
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
    const scripted = _createScriptedFetch([
      () => {
        return _createHangingBodyResponse(() => {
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
    const scripted = _createScriptedFetch([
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
    const scripted = _createScriptedFetch([
      () => {
        return _createHangingBodyResponse(async () => {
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

    const scripted = _createScriptedFetch([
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

    const scripted = _createScriptedFetch([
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

    const scripted = _createScriptedFetch([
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

    const scripted = _createScriptedFetch([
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

  it("works with real Node 24 fetch over loopback and denies real HTTP redirects", async () => {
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
