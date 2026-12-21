import { describe, expect, it } from "vitest";
import {
  FIXED_NOW_MS,
  FOREIGN_DIGEST_ALPHA,
  SYNTHETIC_LOADED_SIZE,
  WRONG_BUILD_DIGEST,
  createAcquireObservation,
  createResidentTargetObservation,
  createResidentsObservation,
} from "../../__tests__/observations.ts";
import { READINESS_THRESHOLDS, ensureReady } from "../readiness.ts";
import {
  createReadinessHarness,
  type ReadinessHarness,
} from "./readinessTestHelpers.ts";

describe("ensureReady post-acquire proof and authoritative needsRenewal", () => {
  it("enforces the exact 540000 ms post-acquire boundary including slow load elapsed time", async () => {
    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const postExpiry = FIXED_NOW_MS + 600_000;

    const passHarness: ReadinessHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({
            target: createResidentTargetObservation({
              expiresAtMs: postExpiry,
            }),
          }),
        },
      ],
      acquire: [
        () => {
          passHarness.advanceTime(60_000);
          return { ok: true, value: createAcquireObservation() };
        },
      ],
      throwOnMemory: true,
    });
    const passResult = await ensureReady({
      phase: "request",
      dependencies: passHarness.dependencies,
    });
    expect(passResult.ok).toBe(true);
    if (passResult.ok) {
      expect(passResult.value.remainingMs).toBe(540_000);
      expect(passResult.value.acquired).toBe(true);
    }

    const failHarness: ReadinessHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({
            target: createResidentTargetObservation({
              expiresAtMs: postExpiry,
            }),
          }),
        },
      ],
      acquire: [
        () => {
          failHarness.advanceTime(60_001);
          return { ok: true, value: createAcquireObservation() };
        },
      ],
      throwOnMemory: true,
    });
    const failResult = await ensureReady({
      phase: "request",
      dependencies: failHarness.dependencies,
    });
    expect(failResult.ok).toBe(false);
    if (!failResult.ok) {
      expect(failResult.code).toBe("post-acquire-proof-failed");
      expect(failResult.failure.message).toContain("539999");
      expect(failResult.failure.message).toContain("540000");
      expect(failResult.failure.fix).toContain("ollama ps");
    }
  });

  it.each([
    [
      "ignored keep-alive (indefinite Go zero time after finite 10m acquire)",
      createResidentsObservation({
        target: createResidentTargetObservation({
          expiresAtMs: READINESS_THRESHOLDS.indefiniteExpiresAtMs,
        }),
      }),
    ],
    [
      "disappearance after acquire",
      createResidentsObservation({ target: undefined }),
    ],
    [
      "partial GPU after acquire",
      createResidentsObservation({
        target: createResidentTargetObservation({
          sizeVram: SYNTHETIC_LOADED_SIZE - 1,
        }),
      }),
    ],
    [
      "wrong context after acquire",
      createResidentsObservation({
        target: createResidentTargetObservation({ contextLength: 4096 }),
      }),
    ],
    [
      "wrong digest after acquire",
      createResidentsObservation({
        target: createResidentTargetObservation({ digest: WRONG_BUILD_DIGEST }),
      }),
    ],
    [
      "foreign resident appeared after acquire",
      createResidentsObservation({
        foreignIdentities: [
          { name: "gemma3:4b", digest: FOREIGN_DIGEST_ALPHA },
        ],
      }),
    ],
  ])("fails post-acquire proof on %s", async (_label, finalResidents) => {
    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const harness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        { ok: true, value: finalResidents },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "idle",
      dependencies: harness.dependencies,
    });

    expect(result.ok).toBe(false);
    expect(harness.calls).toEqual([
      "installed",
      "configuration",
      "residents",
      "residents",
      "acquire",
      "residents",
    ]);
    if (!result.ok) {
      expect(result.code).toBe("post-acquire-proof-failed");
      expect(result.failure.fix).toContain("ollama ps");
    }
  });

  it("exposes authoritative needsRenewal false after a 9m post-acquire proof", async () => {
    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const acquiredHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({
            target: createResidentTargetObservation({
              expiresAtMs: FIXED_NOW_MS + 540_000,
            }),
          }),
        },
      ],
      throwOnMemory: true,
    });
    const acquired = await ensureReady({
      phase: "complete",
      dependencies: acquiredHarness.dependencies,
    });
    expect(acquired.ok && acquired.value.acquired).toBe(true);
    expect(acquired.ok && acquired.value.needsRenewal).toBe(false);
  });

  it("exposes authoritative needsRenewal false for unchanged-expiry elapsed time", async () => {
    const unchangedRes = createResidentsObservation({
      target: createResidentTargetObservation({
        expiresAtMs: FIXED_NOW_MS + 600_000,
      }),
    });
    const elapsedHarness = createReadinessHarness({
      residents: [
        { ok: true, value: unchangedRes },
        { ok: true, value: unchangedRes },
      ],
      nowSequence: [FIXED_NOW_MS, FIXED_NOW_MS + 480_000],
      throwOnMemory: true,
    });
    const elapsed = await ensureReady({
      phase: "complete",
      dependencies: elapsedHarness.dependencies,
    });
    expect(elapsed.ok && elapsed.value.acquired).toBe(false);
    expect(elapsed.ok && elapsed.value.needsRenewal).toBe(false);
  });
});
