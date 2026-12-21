import { describe, expect, it } from "vitest";
import {
  FIXED_NOW_MS,
  createInstalledObservation,
  createResidentTargetObservation,
  createResidentsObservation,
} from "../../__tests__/observations.ts";
import { ensureReady } from "../readiness.ts";
import { createReadinessHarness, GIB } from "./readinessTestHelpers.ts";

describe("ensureReady aborts, adapter failures, and clock validation", () => {
  it("propagates pre-aborted signals without invoking Ollama", async () => {
    const controller = new AbortController();
    controller.abort(new Error("user cancelled"));
    const harness = createReadinessHarness({ throwOnMemory: true });

    await expect(
      ensureReady({
        phase: "launch",
        signal: controller.signal,
        dependencies: harness.dependencies,
      }),
    ).rejects.toThrow("user cancelled");
    expect(harness.calls).toEqual([]);
  });

  it("passes adapter failures through unchanged without further calls", async () => {
    const adapterFailure = {
      available: false as const,
      message:
        "Ollama did not respond during POST /api/show at http://127.0.0.1:11434.",
      fix: "Start the local server with `ollama serve`, then retry Magpie.",
    };
    const cause = new Error("ECONNREFUSED");
    const harness = createReadinessHarness({
      configuration: [{ ok: false, failure: adapterFailure, cause }],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "launch",
      dependencies: harness.dependencies,
    });

    expect(harness.calls).toEqual(["installed", "configuration"]);
    expect(result).toEqual({
      ok: false,
      code: "ollama-error",
      failure: adapterFailure,
      cause,
    });
  });

  it("propagates mid-flight abort before progress or acquire and fails closed when memory reader is omitted", async () => {
    const controller = new AbortController();
    const emptyResidents = createResidentsObservation({ target: undefined });
    const abortHarness = createReadinessHarness({
      residents: [
        { ok: true, value: emptyResidents },
        { ok: true, value: emptyResidents },
      ],
      memoryReadings: [
        40 * GIB,
        () => {
          controller.abort(new Error("aborted before load"));
          return 40 * GIB;
        },
      ],
    });

    await expect(
      ensureReady({
        phase: "launch",
        signal: controller.signal,
        dependencies: abortHarness.dependencies,
      }),
    ).rejects.toThrow("aborted before load");
    expect(abortHarness.progressMessages).toEqual([]);
    expect(abortHarness.calls).not.toContain("acquire");

    const omittedMemoryHarness = createReadinessHarness({
      residents: [{ ok: true, value: emptyResidents }],
    });
    delete omittedMemoryHarness.dependencies.availableMemory;
    const omittedResult = await ensureReady({
      phase: "launch",
      dependencies: omittedMemoryHarness.dependencies,
    });
    expect(omittedResult.ok).toBe(false);
    if (!omittedResult.ok) {
      expect(omittedResult.code).toBe("unknown-memory");
    }
  });

  it("returns invalid-observation on cold-load memory overflow without throwing", async () => {
    const emptyResidents = createResidentsObservation({ target: undefined });
    const harness = createReadinessHarness({
      installed: [
        {
          ok: true,
          value: createInstalledObservation({
            installedBytes: Number.MAX_SAFE_INTEGER - 8 * GIB + 1,
          }),
        },
      ],
      residents: [{ ok: true, value: emptyResidents }],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "launch",
      dependencies: harness.dependencies,
    });

    expect(result.ok).toBe(false);
    expect(harness.calls).toEqual(["installed", "configuration", "residents"]);
    if (!result.ok) {
      expect(result.code).toBe("invalid-observation");
    }
  });

  it.each(["installed", "configuration", "residents", "acquire"] as const)(
    "propagates mid-flight abort after awaited %s resolves to a failure",
    async (step) => {
      const controller = new AbortController();
      const adapterFailure = {
        available: false as const,
        message: "Adapter failed during abort race.",
        fix: "Check `ollama serve`, then retry Magpie.",
      };
      const shortTarget = createResidentTargetObservation({
        expiresAtMs: FIXED_NOW_MS + 300_000,
      });
      const harness = createReadinessHarness({
        installed:
          step === "installed"
            ? [
                async () => {
                  controller.abort(new Error("aborted during installed"));
                  return { ok: false, failure: adapterFailure };
                },
              ]
            : undefined,
        configuration:
          step === "configuration"
            ? [
                async () => {
                  controller.abort(new Error("aborted during configuration"));
                  return { ok: false, failure: adapterFailure };
                },
              ]
            : undefined,
        residents:
          step === "residents"
            ? [
                async () => {
                  controller.abort(new Error("aborted during residents"));
                  return {
                    ok: true,
                    value: createResidentsObservation({ target: undefined }),
                  };
                },
              ]
            : [
                {
                  ok: true,
                  value: createResidentsObservation({ target: shortTarget }),
                },
                {
                  ok: true,
                  value: createResidentsObservation({ target: shortTarget }),
                },
              ],
        acquire:
          step === "acquire"
            ? [
                async () => {
                  controller.abort(new Error("aborted during acquire"));
                  return { ok: false, failure: adapterFailure };
                },
              ]
            : undefined,
        throwOnMemory: true,
      });

      await expect(
        ensureReady({
          phase: "idle",
          signal: controller.signal,
          dependencies: harness.dependencies,
        }),
      ).rejects.toThrow(`aborted during ${step}`);
    },
  );

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["fractional", FIXED_NOW_MS + 0.5],
    ["unsafe integer", Number.MAX_SAFE_INTEGER + 1],
  ])(
    "returns invalid-clock when now() yields %s",
    async (_label, invalidNow) => {
      const harness = createReadinessHarness({
        nowMs: invalidNow,
        residents: [{ ok: true, value: createResidentsObservation() }],
        throwOnMemory: true,
      });

      const result = await ensureReady({
        phase: "request",
        dependencies: harness.dependencies,
      });

      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.code).toBe("invalid-clock");
        expect(result.failure.fix).toContain("ollama ps");
      }
    },
  );

  it("reports invalid expiry rather than expired on positive remainingMs overflow", async () => {
    const harness = createReadinessHarness({
      nowMs: -1_000,
      residents: [
        {
          ok: true,
          value: createResidentsObservation({
            target: createResidentTargetObservation({
              expiresAtMs: Number.MAX_SAFE_INTEGER,
            }),
          }),
        },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "request",
      dependencies: harness.dependencies,
    });

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("expired-lease");
      expect(result.failure.message).toContain("invalid expiry");
      expect(result.failure.message).not.toContain("expired lease");
    }
  });
});
