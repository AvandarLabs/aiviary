import { describe, expect, it } from "vitest";
import {
  OBSERVED_MODEL_ID,
  WRONG_BUILD_DIGEST,
  createSyntheticAcquirePayload,
} from "../../__tests__/observations.ts";
import { createOllama } from "../ollama.ts";
import {
  createJsonResponse,
  createScriptedFetch,
} from "./ollamaTestHelpers.ts";

describe("acquire (POST /api/generate) validation", () => {
  it("accepts :latest identity on completed load without generated content", async () => {
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(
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
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(payload);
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
