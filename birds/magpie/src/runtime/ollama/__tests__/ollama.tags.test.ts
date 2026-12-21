import { describe, expect, it } from "vitest";
import {
  FOREIGN_DIGEST_ALPHA,
  OBSERVED_INSTALLED_SIZE,
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  WRONG_BUILD_DIGEST,
  createObservedTagRow,
  createObservedTagsPayload,
} from "../../__tests__/observations.ts";
import { createOllama } from "../ollama.ts";
import {
  createJsonResponse,
  createScriptedFetch,
} from "./ollamaTestHelpers.ts";

describe("installed (GET /api/tags) validation", () => {
  it("accepts blank tag family/quantization, uppercase sha256 digest, and unrelated installed entries", async () => {
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(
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
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(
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
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(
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
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(payload);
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
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(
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
