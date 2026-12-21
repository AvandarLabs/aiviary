import { describe, expect, it } from "vitest";
import {
  FIXED_NOW_MS,
  OBSERVED_MODEL_ID,
  SYNTHETIC_LOADED_SIZE,
  WRONG_BUILD_DIGEST,
  createResidentTargetObservation,
  createResidentsObservation,
} from "../../__tests__/observations.ts";
import { READINESS_THRESHOLDS, ensureReady } from "../readiness.ts";
import { createReadinessHarness } from "./readinessTestHelpers.ts";

describe("ensureReady in-place warm target validation", () => {
  it.each([
    [
      "wrong digest",
      createResidentTargetObservation({ digest: WRONG_BUILD_DIGEST }),
      "unhealthy-resident",
      WRONG_BUILD_DIGEST,
    ],
    [
      "wrong name",
      createResidentTargetObservation({ name: `${OBSERVED_MODEL_ID}:dev` }),
      "unhealthy-resident",
      OBSERVED_MODEL_ID,
    ],
    [
      "active context 131071",
      createResidentTargetObservation({ contextLength: 131_071 }),
      "unhealthy-resident",
      "131071",
    ],
    [
      "active context 131073",
      createResidentTargetObservation({ contextLength: 131_073 }),
      "unhealthy-resident",
      "131073",
    ],
    [
      "active context 4096",
      createResidentTargetObservation({ contextLength: 4096 }),
      "unhealthy-resident",
      "4096",
    ],
    [
      "architecture ceiling 1048576 as active context",
      createResidentTargetObservation({ contextLength: 1_048_576 }),
      "unhealthy-resident",
      "1048576",
    ],
    [
      "wrong runner",
      createResidentTargetObservation({ runner: "SECRET_RUNNER" }),
      "unhealthy-resident",
      "mlx",
    ],
    [
      "partial GPU residency",
      createResidentTargetObservation({
        size: SYNTHETIC_LOADED_SIZE,
        sizeVram: SYNTHETIC_LOADED_SIZE - 1,
      }),
      "unhealthy-resident",
      String(SYNTHETIC_LOADED_SIZE - 1),
    ],
    [
      "zero GPU residency",
      createResidentTargetObservation({
        size: SYNTHETIC_LOADED_SIZE,
        sizeVram: 0,
      }),
      "unhealthy-resident",
      "0",
    ],
    [
      "VRAM exceeding size",
      createResidentTargetObservation({
        size: SYNTHETIC_LOADED_SIZE,
        sizeVram: SYNTHETIC_LOADED_SIZE + 1,
      }),
      "unhealthy-resident",
      String(SYNTHETIC_LOADED_SIZE + 1),
    ],
    [
      "zero resident size",
      createResidentTargetObservation({ size: 0, sizeVram: 0 }),
      "unhealthy-resident",
      "0",
    ],
    [
      "expired at exact nowMs (0 ms remaining)",
      createResidentTargetObservation({ expiresAtMs: FIXED_NOW_MS }),
      "expired-lease",
      "0",
    ],
    [
      "expired 1 ms ago",
      createResidentTargetObservation({ expiresAtMs: FIXED_NOW_MS - 1 }),
      "expired-lease",
      "-1",
    ],
    [
      "Unix epoch zero (not Go zero time)",
      createResidentTargetObservation({ expiresAtMs: 0 }),
      "expired-lease",
      "expired",
    ],
    [
      "1 ms before Go zero time",
      createResidentTargetObservation({
        expiresAtMs: READINESS_THRESHOLDS.indefiniteExpiresAtMs - 1,
      }),
      "expired-lease",
      "expired",
    ],
    [
      "1 ms after Go zero time",
      createResidentTargetObservation({
        expiresAtMs: READINESS_THRESHOLDS.indefiniteExpiresAtMs + 1,
      }),
      "expired-lease",
      "expired",
    ],
    [
      "NaN expiry",
      createResidentTargetObservation({ expiresAtMs: Number.NaN }),
      "expired-lease",
      "expiry",
    ],
    [
      "Infinity expiry",
      createResidentTargetObservation({
        expiresAtMs: Number.POSITIVE_INFINITY,
      }),
      "expired-lease",
      "expiry",
    ],
    [
      "fractional expiry",
      createResidentTargetObservation({
        expiresAtMs: FIXED_NOW_MS + 600_000.5,
      }),
      "expired-lease",
      "expiry",
    ],
  ])(
    "fails in place without acquiring or reading memory on %s",
    async (_label, target, expectedCode, expectedDetail) => {
      const harness = createReadinessHarness({
        residents: [
          { ok: true, value: createResidentsObservation({ target }) },
        ],
        throwOnMemory: true,
      });

      const result = await ensureReady({
        phase: "launch",
        dependencies: harness.dependencies,
      });

      expect(result.ok).toBe(false);
      expect(harness.calls).toEqual([
        "installed",
        "configuration",
        "residents",
      ]);
      expect(harness.calls).not.toContain("acquire");
      expect(harness.progressMessages).toEqual([]);
      if (!result.ok) {
        expect(result.code).toBe(expectedCode);
        expect(result.failure.message.toLowerCase()).toContain(
          expectedDetail.toLowerCase(),
        );
        expect(result.failure.message).not.toContain("SECRET_RUNNER");
        expect(result.failure.message).not.toContain(":dev");
        expect(result.failure.fix).toContain("ollama ps");
      }
    },
  );
});
