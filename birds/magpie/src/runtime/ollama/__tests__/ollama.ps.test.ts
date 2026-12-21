import { describe, expect, it } from "vitest";
import {
  FIXED_NOW_MS,
  FOREIGN_DIGEST_ALPHA,
  FOREIGN_DIGEST_BETA,
  OBSERVED_MODEL_ID,
  SYNTHETIC_LOADED_SIZE,
  WRONG_BUILD_DIGEST,
  createSyntheticForeignResidentRow,
  createSyntheticPsPayload,
  createSyntheticResidentRow,
} from "../../__tests__/observations.ts";
import { createOllama } from "../ollama.ts";
import {
  createJsonResponse,
  createScriptedFetch,
} from "./ollamaTestHelpers.ts";

describe("residents (GET /api/ps) validation", () => {
  it("decodes an empty resident list as absent target with zero foreign residents", async () => {
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(createSyntheticPsPayload([]));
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

    const scriptedFirst = createScriptedFetch([
      () => {
        return createJsonResponse(
          createSyntheticPsPayload([foreignRemote, foreignB, target, foreignA]),
        );
      },
    ]);
    const scriptedSecond = createScriptedFetch([
      () => {
        return createJsonResponse(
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
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(createSyntheticPsPayload([row]));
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
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(createSyntheticPsPayload([row]));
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
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(createSyntheticPsPayload([row]));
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
      const scripted = createScriptedFetch([
        () => {
          return createJsonResponse(createSyntheticPsPayload([row]));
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
    const scripted = createScriptedFetch([
      () => {
        return createJsonResponse(payload);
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
