import { describe, expect, it } from "vitest";
import {
  FIXED_NOW_MS,
  FOREIGN_DIGEST_ALPHA,
  FOREIGN_DIGEST_BETA,
  SYNTHETIC_LOADED_SIZE,
  WRONG_BUILD_DIGEST,
  createResidentTargetObservation,
  createResidentsObservation,
} from "../../__tests__/observations.ts";
import {
  READINESS_THRESHOLDS,
  ensureReady,
  isIndefiniteLease,
} from "../readiness.ts";
import { createReadinessHarness } from "./readinessTestHelpers.ts";

describe("ensureReady warm skip and final proof without acquire", () => {
  it("recognizes only Go zero time (0001-01-01T00:00:00Z) as indefinite", () => {
    expect(isIndefiniteLease(Date.parse("0001-01-01T00:00:00Z"))).toBe(true);
    expect(isIndefiniteLease(Date.parse("0001-01-01T00:00:00+00:00"))).toBe(
      true,
    );
    expect(isIndefiniteLease("0001-01-01T00:00:00Z")).toBe(true);
    expect(isIndefiniteLease("0001-01-01T00:00:00.000000Z")).toBe(true);
    expect(isIndefiniteLease("0001-01-01T00:00:00.0005Z")).toBe(false);
    expect(isIndefiniteLease("0001-01-01T00:00:00.000000001Z")).toBe(false);
    expect(isIndefiniteLease(0)).toBe(false);
    expect(isIndefiniteLease(FIXED_NOW_MS + 600_000)).toBe(false);
    expect(isIndefiniteLease(Number.NaN)).toBe(false);
  });

  it("skips POST at exact 600000 ms equality, verifies fresh PS, and never reads memory", async () => {
    const target = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 600_000,
      runner: undefined,
    });
    const residents = createResidentsObservation({ target });
    const harness = createReadinessHarness({
      residents: [
        { ok: true, value: residents },
        { ok: true, value: residents },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "launch",
      dependencies: harness.dependencies,
    });

    expect(harness.calls).toEqual([
      "installed",
      "configuration",
      "residents",
      "residents",
    ]);
    expect(harness.progressMessages).toEqual([]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.acquired).toBe(false);
      expect(result.value.isIndefiniteLease).toBe(false);
      expect(result.value.remainingMs).toBe(600_000);
      expect(result.value.hasLongerLease).toBe(false);
      expect(result.value.runner).toBeUndefined();
    }
  });

  it("marks strictly longer warm leases (600001 ms) and known indefinite leases without shortening", async () => {
    const longTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 600_001,
    });
    const longHarness = createReadinessHarness({
      residents: [
        { ok: true, value: createResidentsObservation({ target: longTarget }) },
        { ok: true, value: createResidentsObservation({ target: longTarget }) },
      ],
      throwOnMemory: true,
    });
    const longResult = await ensureReady({
      phase: "request",
      dependencies: longHarness.dependencies,
    });
    expect(longHarness.calls).toEqual([
      "installed",
      "configuration",
      "residents",
      "residents",
    ]);
    expect(longResult.ok).toBe(true);
    if (longResult.ok) {
      expect(longResult.value.acquired).toBe(false);
      expect(longResult.value.hasLongerLease).toBe(true);
      expect(longResult.value.remainingMs).toBe(600_001);
    }

    const indefiniteTarget = createResidentTargetObservation({
      expiresAtMs: READINESS_THRESHOLDS.indefiniteExpiresAtMs,
    });
    const indefiniteHarness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: indefiniteTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: indefiniteTarget }),
        },
      ],
      throwOnMemory: true,
    });
    const indefiniteResult = await ensureReady({
      phase: "request",
      dependencies: indefiniteHarness.dependencies,
    });
    expect(indefiniteHarness.calls).toEqual([
      "installed",
      "configuration",
      "residents",
      "residents",
    ]);
    expect(indefiniteResult.ok).toBe(true);
    if (indefiniteResult.ok) {
      expect(indefiniteResult.value.acquired).toBe(false);
      expect(indefiniteResult.value.isIndefiniteLease).toBe(true);
      expect(indefiniteResult.value.remainingMs).toBeUndefined();
      expect(indefiniteResult.value.hasLongerLease).toBe(true);
    }
  });

  it("permits healthy mixed-resident inspection without forced reload when foreign identities stay stable", async () => {
    const foreignIdentities = [
      { name: "alpha:latest", digest: FOREIGN_DIGEST_ALPHA },
      { name: "beta:latest", digest: FOREIGN_DIGEST_BETA },
    ];
    const target = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 900_000,
    });
    const harness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target, foreignIdentities }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target, foreignIdentities }),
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
      expect(result.value.foreignCount).toBe(2);
      expect(result.value.foreignIdentities).toEqual(foreignIdentities);
      expect(result.value.acquired).toBe(false);
    }
  });

  it("enforces the exact 120000 ms final proof boundary when wall time elapses with unchanged expiry", async () => {
    const absoluteExpiry = FIXED_NOW_MS + 600_000;
    const target = createResidentTargetObservation({
      expiresAtMs: absoluteExpiry,
    });
    const residents = createResidentsObservation({ target });

    const passHarness = createReadinessHarness({
      residents: [
        { ok: true, value: residents },
        { ok: true, value: residents },
      ],
      nowSequence: [FIXED_NOW_MS, FIXED_NOW_MS + 480_000],
      throwOnMemory: true,
    });
    const passResult = await ensureReady({
      phase: "request",
      dependencies: passHarness.dependencies,
    });
    expect(passResult.ok).toBe(true);
    if (passResult.ok) {
      expect(passResult.value.remainingMs).toBe(120_000);
      expect(passResult.value.checkedAtMs).toBe(FIXED_NOW_MS + 480_000);
    }

    const failHarness = createReadinessHarness({
      residents: [
        { ok: true, value: residents },
        { ok: true, value: residents },
      ],
      nowSequence: [FIXED_NOW_MS, FIXED_NOW_MS + 480_001],
      throwOnMemory: true,
    });
    const failResult = await ensureReady({
      phase: "request",
      dependencies: failHarness.dependencies,
    });
    expect(failResult.ok).toBe(false);
    if (!failResult.ok) {
      expect(failResult.code).toBe("final-proof-failed");
      expect(failResult.failure.message).toContain("119999");
      expect(failResult.failure.message).toContain("120000");
      expect(failResult.failure.fix).toContain("ollama ps");
    }
  });

  it.each([
    [
      "target disappeared on fresh PS",
      createResidentsObservation({ target: undefined }),
    ],
    [
      "target digest drifted on fresh PS",
      createResidentsObservation({
        target: createResidentTargetObservation({ digest: WRONG_BUILD_DIGEST }),
      }),
    ],
    [
      "target context drifted on fresh PS",
      createResidentsObservation({
        target: createResidentTargetObservation({ contextLength: 8192 }),
      }),
    ],
    [
      "target dropped to partial GPU on fresh PS",
      createResidentsObservation({
        target: createResidentTargetObservation({
          sizeVram: SYNTHETIC_LOADED_SIZE - 1,
        }),
      }),
    ],
    [
      "foreign resident appeared on fresh PS",
      createResidentsObservation({
        foreignIdentities: [
          { name: "alpha:latest", digest: FOREIGN_DIGEST_ALPHA },
        ],
      }),
    ],
  ])(
    "fails final proof without acquire when %s",
    async (_label, secondResidents) => {
      const healthy = createResidentsObservation({
        target: createResidentTargetObservation({
          expiresAtMs: FIXED_NOW_MS + 600_000,
        }),
      });
      const harness = createReadinessHarness({
        residents: [
          { ok: true, value: healthy },
          { ok: true, value: secondResidents },
        ],
        throwOnMemory: true,
      });

      const result = await ensureReady({
        phase: "start",
        dependencies: harness.dependencies,
      });

      expect(result.ok).toBe(false);
      expect(harness.calls).toEqual([
        "installed",
        "configuration",
        "residents",
        "residents",
      ]);
      if (!result.ok) {
        expect(result.code).toBe("final-proof-failed");
        expect(result.failure.fix).toContain("ollama ps");
      }
    },
  );
});
