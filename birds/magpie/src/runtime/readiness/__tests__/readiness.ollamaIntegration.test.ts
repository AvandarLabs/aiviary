import { describe, expect, it } from "vitest";
import {
  FIXED_NOW_MS,
  FOREIGN_DIGEST_ALPHA,
  FOREIGN_DIGEST_BETA,
  OBSERVED_MODEL_ID,
  SYNTHETIC_LOADED_SIZE,
  createObservedShowPayload,
  createObservedTagsPayload,
  createResidentTargetObservation,
  createResidentsObservation,
  createSyntheticAcquirePayload,
  createSyntheticForeignResidentRow,
  createSyntheticPsPayload,
  createSyntheticResidentRow,
} from "../../__tests__/observations.ts";
import { createOllama } from "../../ollama/ollama.ts";
import type { OllamaFetcher } from "../../ollama/ollama.ts";
import { ensureReady } from "../readiness.ts";
import { createReadinessHarness, GIB } from "./readinessTestHelpers.ts";

describe("ensureReady createOllama decoding and inventory checks", () => {
  it("accepts indefinite leases, tracks foreign countdowns, and rejects post-acquire duplicates through createOllama", async () => {
    const createJson = (payload: unknown): Response => {
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const mixedPayloads = [
      createObservedTagsPayload(),
      createObservedShowPayload(),
      createSyntheticPsPayload([
        createSyntheticForeignResidentRow({
          name: "beta:latest",
          digest: FOREIGN_DIGEST_BETA,
          expiresAtMs: FIXED_NOW_MS + 500_000,
        }),
        createSyntheticResidentRow({ expires_at: "0001-01-01T00:00:00Z" }),
        createSyntheticForeignResidentRow({
          name: "alpha:latest",
          digest: FOREIGN_DIGEST_ALPHA,
          expiresAtMs: FIXED_NOW_MS + 400_000,
        }),
      ]),
      createSyntheticPsPayload([
        createSyntheticForeignResidentRow({
          name: "alpha:latest",
          digest: FOREIGN_DIGEST_ALPHA,
          expiresAtMs: FIXED_NOW_MS + 399_000,
        }),
        createSyntheticResidentRow({ expires_at: "0001-01-01T00:00:00Z" }),
        createSyntheticForeignResidentRow({
          name: "beta:latest",
          digest: FOREIGN_DIGEST_BETA,
          expiresAtMs: FIXED_NOW_MS + 499_000,
        }),
      ]),
    ];
    let mixedIndex = 0;
    const mixedFetcher: OllamaFetcher = async () => {
      const payload = mixedPayloads[mixedIndex];
      mixedIndex += 1;
      return createJson(payload);
    };
    const mixedOllama = createOllama({ fetcher: mixedFetcher });
    const mixedResult = await ensureReady({
      phase: "request",
      dependencies: {
        ollama: mixedOllama,
        now: () => {
          return FIXED_NOW_MS;
        },
        availableMemory: () => {
          throw new Error("should not read memory");
        },
      },
    });
    await mixedOllama.close();

    expect(mixedResult.ok).toBe(true);
    if (mixedResult.ok) {
      expect(mixedResult.value.isIndefiniteLease).toBe(true);
      expect(mixedResult.value.foreignCount).toBe(2);
      expect(mixedResult.value.acquired).toBe(false);
    }

    const duplicateAfterAcquirePayloads = [
      createObservedTagsPayload(),
      createObservedShowPayload(),
      createSyntheticPsPayload([]),
      createSyntheticPsPayload([]),
      createSyntheticAcquirePayload(),
      createSyntheticPsPayload([
        createSyntheticResidentRow({ name: OBSERVED_MODEL_ID }),
        createSyntheticResidentRow({ name: `${OBSERVED_MODEL_ID}:latest` }),
      ]),
    ];
    let dupIndex = 0;
    const dupFetcher: OllamaFetcher = async () => {
      const payload = duplicateAfterAcquirePayloads[dupIndex];
      dupIndex += 1;
      return createJson(payload);
    };
    const dupOllama = createOllama({ fetcher: dupFetcher });
    const dupResult = await ensureReady({
      phase: "launch",
      dependencies: {
        ollama: dupOllama,
        now: () => {
          return FIXED_NOW_MS;
        },
        availableMemory: () => {
          return 40 * GIB;
        },
      },
    });
    await dupOllama.close();

    expect(dupResult.ok).toBe(false);
    if (!dupResult.ok) {
      expect(dupResult.code).toBe("ollama-error");
      expect(dupResult.failure.message).toContain("Multiple entries");
    }
  });

  it("does not warn when a naturally decayed longer lease renews with 540000..599998 ms remaining", async () => {
    const longExpiry = FIXED_NOW_MS + 1_800_000;
    const preChatTarget = createResidentTargetObservation({
      expiresAtMs: longExpiry,
    });
    const requestHarness = createReadinessHarness({
      nowMs: FIXED_NOW_MS,
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: preChatTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: preChatTarget }),
        },
      ],
      throwOnMemory: true,
    });
    const preChat = await ensureReady({
      phase: "request",
      dependencies: requestHarness.dependencies,
    });
    expect(preChat.ok).toBe(true);
    if (!preChat.ok) {
      return;
    }

    const completeNow = FIXED_NOW_MS + 1_200_001;
    const renewedTarget = createResidentTargetObservation({
      expiresAtMs: completeNow + 599_000,
    });
    const completeHarness = createReadinessHarness({
      nowMs: completeNow,
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: preChatTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: preChatTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: renewedTarget }),
        },
      ],
      throwOnMemory: true,
    });

    const completed = await ensureReady({
      phase: "complete",
      previous: preChat.value,
      dependencies: completeHarness.dependencies,
    });

    expect(completed.ok).toBe(true);
    expect(completeHarness.warningMessages).toEqual([]);
    if (completed.ok) {
      expect(completed.value.acquired).toBe(true);
      expect(completed.value.remainingMs).toBe(599_000);
      expect(completed.value.warnings).toEqual([]);
    }
  });

  it("fails final proof when same-count foreign resident identities swap between PS reads", async () => {
    const healthyTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 900_000,
    });
    const harness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({
            target: healthyTarget,
            foreignIdentities: [
              { name: "alpha:latest", digest: FOREIGN_DIGEST_ALPHA },
            ],
          }),
        },
        {
          ok: true,
          value: createResidentsObservation({
            target: healthyTarget,
            foreignIdentities: [
              { name: "beta:latest", digest: FOREIGN_DIGEST_BETA },
            ],
          }),
        },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "idle",
      dependencies: harness.dependencies,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("final-proof-failed");
      expect(result.failure.message).toContain("identities changed");
      expect(result.failure.message).not.toContain("alpha:latest");
      expect(result.failure.message).not.toContain("beta:latest");
      expect(result.failure.fix).toContain("ollama ps");
    }
  });

  it("rejects decoded CPU-only size_vram=0 with GPU residency remedy", async () => {
    const psPayload = createSyntheticPsPayload([
      createSyntheticResidentRow({ size_vram: 0 }),
    ]);
    const fetcher: OllamaFetcher = (input) => {
      const path = new URL(String(input)).pathname;
      const body =
        path === "/api/tags"
          ? createObservedTagsPayload()
          : path === "/api/show"
            ? createObservedShowPayload()
            : psPayload;
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    const ollama = createOllama({ fetcher });
    const result = await ensureReady({
      phase: "launch",
      dependencies: {
        ollama,
        now: () => {
          return FIXED_NOW_MS;
        },
      },
    });
    await ollama.close();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unhealthy-resident");
      expect(result.failure.message).toContain("size_vram 0 bytes");
      expect(result.failure.message).toContain(String(SYNTHETIC_LOADED_SIZE));
      expect(result.failure.fix).toContain("free memory");
    }
  });

  it("rejects decoded 0001-01-01T00:00:00.0005Z as expired finite lease", async () => {
    const psPayload = createSyntheticPsPayload([
      createSyntheticResidentRow({ expires_at: "0001-01-01T00:00:00.0005Z" }),
    ]);
    const fetcher: OllamaFetcher = (input) => {
      const path = new URL(String(input)).pathname;
      const body =
        path === "/api/tags"
          ? createObservedTagsPayload()
          : path === "/api/show"
            ? createObservedShowPayload()
            : psPayload;
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    };
    const ollama = createOllama({ fetcher });
    const result = await ensureReady({
      phase: "request",
      dependencies: {
        ollama,
        now: () => {
          return FIXED_NOW_MS;
        },
      },
    });
    await ollama.close();

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("expired-lease");
      expect(result.failure.message).toContain("expired lease");
    }
  });
});
