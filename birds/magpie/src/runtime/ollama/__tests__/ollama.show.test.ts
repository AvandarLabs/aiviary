import { describe, expect, it } from "vitest";
import {
  OBSERVED_MODEL_ID,
  WRONG_BUILD_DIGEST,
  createObservedShowPayload,
} from "../../__tests__/observations.ts";
import { createOllama } from "../ollama.ts";
import {
  createJsonResponse,
  createScriptedFetch,
} from "./ollamaTestHelpers.ts";

describe("configuration (POST /api/show) validation", () => {
  it("accepts required capabilities without vision and flexible num_ctx whitespace", async () => {
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(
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
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(payload);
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
