import { describe, expect, it } from "vitest";
import {
  FIXED_NOW_MS,
  FOREIGN_DIGEST_ALPHA,
  WRONG_BUILD_DIGEST,
  createResidentTargetObservation,
  createResidentsObservation,
} from "../../__tests__/observations.ts";
import { ensureReady } from "../readiness.ts";
import { createReadinessHarness } from "./readinessTestHelpers.ts";

describe("ensureReady warm renewal and recheck policy", () => {
  it.each([
    ["599999 ms (1 ms below skip threshold)", 599_999],
    ["1 ms (future short lease)", 1],
  ])(
    "rechecks then renews a solo healthy target with %s without reading memory or progress",
    async (_label, initialRemainingMs) => {
      const shortTarget = createResidentTargetObservation({
        expiresAtMs: FIXED_NOW_MS + initialRemainingMs,
      });
      const renewedTarget = createResidentTargetObservation({
        expiresAtMs: FIXED_NOW_MS + 600_000,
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
          {
            ok: true,
            value: createResidentsObservation({ target: renewedTarget }),
          },
        ],
        throwOnMemory: true,
      });

      const result = await ensureReady({
        phase: "idle",
        dependencies: harness.dependencies,
      });

      expect(harness.calls).toEqual([
        "installed",
        "configuration",
        "residents",
        "residents",
        "acquire",
        "residents",
      ]);
      expect(harness.progressMessages).toEqual([]);
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.value.acquired).toBe(true);
        expect(result.value.remainingMs).toBe(600_000);
        expect(result.value.hasLongerLease).toBe(false);
      }
    },
  );

  it("compares absolute expiry against fresh now() after initial PS I/O", async () => {
    const expiry = FIXED_NOW_MS + 600_000;
    const target = createResidentTargetObservation({ expiresAtMs: expiry });
    const renewed = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 600_001,
    });
    const harness = createReadinessHarness({
      residents: [
        () => {
          harness.advanceTime(1);
          return {
            ok: true,
            value: createResidentsObservation({ target }),
          };
        },
        { ok: true, value: createResidentsObservation({ target }) },
        { ok: true, value: createResidentsObservation({ target: renewed }) },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "request",
      dependencies: harness.dependencies,
    });

    expect(harness.calls).toEqual([
      "installed",
      "configuration",
      "residents",
      "residents",
      "acquire",
      "residents",
    ]);
    expect(result.ok).toBe(true);
  });

  it("refuses renewal without mutation when mixed residents are present and remaining < 600000 ms", async () => {
    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 599_999,
    });
    const harness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({
            target: shortTarget,
            foreignIdentities: [
              { name: "gemma3:4b", digest: FOREIGN_DIGEST_ALPHA },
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
    expect(harness.calls).toEqual(["installed", "configuration", "residents"]);
    expect(harness.calls).not.toContain("acquire");
    if (!result.ok) {
      expect(result.code).toBe("unsafe-mixed-renewal");
      expect(result.failure.message).toContain("599999");
      expect(result.failure.message).toContain("600000");
      expect(result.failure.message).not.toContain("gemma3:4b");
      expect(result.failure.fix).toContain("ollama ps");
    }
  });

  it.each([
    [
      "target disappeared before renewal",
      createResidentsObservation({ target: undefined }),
      0,
    ],
    [
      "target digest changed before renewal",
      createResidentsObservation({
        target: createResidentTargetObservation({
          digest: WRONG_BUILD_DIGEST,
          expiresAtMs: FIXED_NOW_MS + 300_000,
        }),
      }),
      0,
    ],
    [
      "target context drifted before renewal",
      createResidentsObservation({
        target: createResidentTargetObservation({
          contextLength: 4096,
          expiresAtMs: FIXED_NOW_MS + 300_000,
        }),
      }),
      0,
    ],
    [
      "target expired while rechecking before renewal",
      createResidentsObservation({
        target: createResidentTargetObservation({
          expiresAtMs: FIXED_NOW_MS + 5_000,
        }),
      }),
      5_000,
    ],
    [
      "foreign resident appeared before renewal",
      createResidentsObservation({
        target: createResidentTargetObservation({
          expiresAtMs: FIXED_NOW_MS + 300_000,
        }),
        foreignIdentities: [
          { name: "gemma3:4b", digest: FOREIGN_DIGEST_ALPHA },
        ],
      }),
      0,
    ],
  ])(
    "stops before acquire during renewal recheck when %s",
    async (_label, recheckResidents, recheckAdvanceMs) => {
      const shortTarget = createResidentTargetObservation({
        expiresAtMs: FIXED_NOW_MS + 5_000,
      });
      const harness = createReadinessHarness({
        residents: [
          {
            ok: true,
            value: createResidentsObservation({ target: shortTarget }),
          },
          () => {
            harness.advanceTime(recheckAdvanceMs);
            return { ok: true, value: recheckResidents };
          },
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
        "residents",
      ]);
      expect(harness.calls).not.toContain("acquire");
    },
  );

  it("skips acquire without shortening if another client extended the lease before renewal recheck", async () => {
    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const lengthenedTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 1_800_000,
    });
    const harness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: lengthenedTarget }),
        },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "idle",
      dependencies: harness.dependencies,
    });

    expect(harness.calls).toEqual([
      "installed",
      "configuration",
      "residents",
      "residents",
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.acquired).toBe(false);
      expect(result.value.remainingMs).toBe(1_800_000);
      expect(result.value.hasLongerLease).toBe(true);
    }
  });
});
