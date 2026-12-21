import { describe, expect, it } from "vitest";
import {
  FIXED_NOW_MS,
  FOREIGN_DIGEST_ALPHA,
  OBSERVED_CONTEXT_LENGTH,
  OBSERVED_INSTALLED_SIZE,
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  SYNTHETIC_LOADED_SIZE,
  createAcquireObservation,
  createInstalledObservation,
  createResidentTargetObservation,
  createResidentsObservation,
} from "../../__tests__/observations.ts";
import { ensureReady, requiredMemory } from "../readiness.ts";
import type { ReadinessPhase } from "../readiness.ts";
import { createReadinessHarness, GIB } from "./readinessTestHelpers.ts";

describe("requiredMemory", () => {
  it("computes max(24 GiB, installedBytes) + 8 GiB across size boundaries", () => {
    expect(requiredMemory(20 * GIB)).toBe(32 * GIB);
    expect(requiredMemory(29 * GIB)).toBe(37 * GIB);
    expect(requiredMemory(OBSERVED_INSTALLED_SIZE)).toBe(32 * GIB);
    expect(requiredMemory(24 * GIB - 1)).toBe(32 * GIB);
    expect(requiredMemory(24 * GIB)).toBe(32 * GIB);
    expect(requiredMemory(24 * GIB + 1)).toBe(32 * GIB + 1);
    expect(requiredMemory(Number.MAX_SAFE_INTEGER - 8 * GIB)).toBe(
      Number.MAX_SAFE_INTEGER,
    );
  });

  it.each([
    ["zero", 0],
    ["negative", -1],
    ["fractional", 24 * GIB + 0.5],
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["above MAX_SAFE_INTEGER", Number.MAX_SAFE_INTEGER + 1],
    ["headroom overflow", Number.MAX_SAFE_INTEGER - 8 * GIB + 1],
  ])("rejects invalid or unsafe installed byte count (%s)", (_label, value) => {
    expect(() => {
      requiredMemory(value);
    }).toThrow(RangeError);
  });
});

describe("ensureReady cold-load admission", () => {
  it("runs the exact cold-load sequence, emits progress before acquire, and proves residency", async () => {
    const emptyResidents = createResidentsObservation({ target: undefined });
    const loadedTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 600_000,
    });
    const events: string[] = [];
    const harness = createReadinessHarness({
      installed: [
        {
          ok: true,
          value: createInstalledObservation({ installedBytes: 20 * GIB }),
        },
      ],
      residents: [
        { ok: true, value: emptyResidents },
        { ok: true, value: emptyResidents },
        {
          ok: true,
          value: createResidentsObservation({ target: loadedTarget }),
        },
      ],
      acquire: [
        () => {
          events.push("acquire");
          return { ok: true, value: createAcquireObservation() };
        },
      ],
      memoryReadings: [32 * GIB, 32 * GIB],
    });
    harness.dependencies.onProgress = (message) => {
      events.push(`progress:${message}`);
      harness.progressMessages.push(message);
    };

    const result = await ensureReady({
      phase: "launch",
      dependencies: harness.dependencies,
    });

    expect(harness.calls).toEqual([
      "installed",
      "configuration",
      "residents",
      "memory",
      "residents",
      "memory",
      "acquire",
      "residents",
    ]);
    expect(events).toHaveLength(2);
    expect(events[0]?.startsWith("progress:")).toBe(true);
    expect(events[1]).toBe("acquire");
    expect(result).toEqual({
      ok: true,
      value: {
        name: `${OBSERVED_MODEL_ID}:latest`,
        digest: OBSERVED_PINNED_DIGEST,
        installedBytes: 20 * GIB,
        size: SYNTHETIC_LOADED_SIZE,
        sizeVram: SYNTHETIC_LOADED_SIZE,
        contextLength: OBSERVED_CONTEXT_LENGTH,
        expiresAtMs: FIXED_NOW_MS + 600_000,
        isIndefiniteLease: false,
        remainingMs: 600_000,
        checkedAtMs: FIXED_NOW_MS,
        foreignCount: 0,
        foreignIdentities: [],
        acquired: true,
        hasLongerLease: false,
        needsRenewal: false,
        warnings: [],
        runner: "mlx",
      },
    });
  });

  it("enforces installedBytes + 8 GiB when installed size exceeds 24 GiB", async () => {
    const emptyResidents = createResidentsObservation({ target: undefined });
    const rejectedHarness = createReadinessHarness({
      installed: [
        {
          ok: true,
          value: createInstalledObservation({ installedBytes: 29 * GIB }),
        },
      ],
      residents: [{ ok: true, value: emptyResidents }],
      memoryReadings: [37 * GIB - 1],
    });

    const rejected = await ensureReady({
      phase: "launch",
      dependencies: rejectedHarness.dependencies,
    });

    expect(rejected.ok).toBe(false);
    expect(rejectedHarness.calls).not.toContain("acquire");
    expect(rejectedHarness.progressMessages).toEqual([]);
    if (!rejected.ok) {
      expect(rejected.code).toBe("insufficient-memory");
      expect(rejected.failure.message).toContain(String(37 * GIB - 1));
      expect(rejected.failure.message).toContain(String(37 * GIB));
      expect(rejected.failure.fix).toContain("ollama ps");
    }

    const admittedHarness = createReadinessHarness({
      installed: [
        {
          ok: true,
          value: createInstalledObservation({ installedBytes: 29 * GIB }),
        },
      ],
      residents: [
        { ok: true, value: emptyResidents },
        { ok: true, value: emptyResidents },
        { ok: true, value: createResidentsObservation() },
      ],
      memoryReadings: [37 * GIB, 37 * GIB],
    });

    const admitted = await ensureReady({
      phase: "launch",
      dependencies: admittedHarness.dependencies,
    });

    expect(admitted.ok).toBe(true);
    expect(admittedHarness.calls).toContain("acquire");
  });

  it.each([
    ["one byte below threshold", 32 * GIB - 1, "insufficient-memory"],
    ["unknown (undefined)", undefined, "unknown-memory"],
    ["NaN", Number.NaN, "unknown-memory"],
    ["Infinity", Number.POSITIVE_INFINITY, "unknown-memory"],
    ["-Infinity", Number.NEGATIVE_INFINITY, "unknown-memory"],
    ["negative", -1, "unknown-memory"],
    ["fractional", 32 * GIB + 0.5, "unknown-memory"],
    ["unsafe integer", Number.MAX_SAFE_INTEGER + 1, "unknown-memory"],
  ] as const)(
    "stops before second check and acquire on invalid first memory reading (%s)",
    async (_label, reading, expectedCode) => {
      const emptyResidents = createResidentsObservation({ target: undefined });
      const harness = createReadinessHarness({
        residents: [{ ok: true, value: emptyResidents }],
        memoryReadings: [reading],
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
        "memory",
      ]);
      expect(harness.progressMessages).toEqual([]);
      if (!result.ok) {
        expect(result.code).toBe(expectedCode);
        expect(result.failure.message).toContain(String(32 * GIB));
        expect(result.failure.fix).toContain("ollama ps");
      }
    },
  );

  it.each([
    ["falls one byte below threshold", 32 * GIB - 1, "insufficient-memory"],
    ["becomes unknown (undefined)", undefined, "unknown-memory"],
  ] as const)(
    "stops before acquire when the second memory reading %s",
    async (_label, secondReading, expectedCode) => {
      const emptyResidents = createResidentsObservation({ target: undefined });
      const harness = createReadinessHarness({
        residents: [
          { ok: true, value: emptyResidents },
          { ok: true, value: emptyResidents },
        ],
        memoryReadings: [40 * GIB, secondReading],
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
        "memory",
        "residents",
        "memory",
      ]);
      expect(harness.progressMessages).toEqual([]);
      if (!result.ok) {
        expect(result.code).toBe(expectedCode);
      }
    },
  );

  it("stops before acquire if inventory changes before cold load, even when target appears", async () => {
    const emptyResidents = createResidentsObservation({ target: undefined });
    const targetAppearedHarness = createReadinessHarness({
      residents: [
        { ok: true, value: emptyResidents },
        { ok: true, value: createResidentsObservation() },
      ],
      memoryReadings: [40 * GIB],
    });

    const targetAppeared = await ensureReady({
      phase: "launch",
      dependencies: targetAppearedHarness.dependencies,
    });

    expect(targetAppeared.ok).toBe(false);
    if (!targetAppeared.ok) {
      expect(targetAppeared.code).toBe("inventory-changed");
    }
    expect(targetAppearedHarness.calls).toEqual([
      "installed",
      "configuration",
      "residents",
      "memory",
      "residents",
    ]);
    expect(targetAppearedHarness.progressMessages).toEqual([]);

    const foreignAppearedHarness = createReadinessHarness({
      residents: [
        { ok: true, value: emptyResidents },
        {
          ok: true,
          value: createResidentsObservation({
            target: undefined,
            foreignIdentities: [
              { name: "gemma3:4b", digest: FOREIGN_DIGEST_ALPHA },
            ],
          }),
        },
      ],
      memoryReadings: [40 * GIB],
    });

    const foreignAppeared = await ensureReady({
      phase: "launch",
      dependencies: foreignAppearedHarness.dependencies,
    });

    expect(foreignAppeared.ok).toBe(false);
    if (!foreignAppeared.ok) {
      expect(foreignAppeared.code).toBe("inventory-changed");
    }
    expect(foreignAppearedHarness.calls).toEqual([
      "installed",
      "configuration",
      "residents",
      "memory",
      "residents",
    ]);
    expect(foreignAppearedHarness.progressMessages).toEqual([]);
  });

  it("refuses cold load when foreign models are already resident during launch", async () => {
    const harness = createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({
            target: undefined,
            foreignIdentities: [
              { name: "gemma3:4b", digest: FOREIGN_DIGEST_ALPHA },
            ],
          }),
        },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "launch",
      dependencies: harness.dependencies,
    });

    expect(result.ok).toBe(false);
    expect(harness.calls).toEqual(["installed", "configuration", "residents"]);
    expect(harness.calls).not.toContain("acquire");
    expect(harness.progressMessages).toEqual([]);
    if (!result.ok) {
      expect(result.code).toBe("foreign-resident");
      expect(result.failure.message).toContain("1");
      expect(result.failure.message).not.toContain("gemma3:4b");
      expect(result.failure.fix).toContain("ollama ps");
    }
  });

  it.each<ReadinessPhase>(["start", "idle", "request", "complete"])(
    "refuses absent target with zero acquisitions during child phase %s",
    async (phase) => {
      const harness = createReadinessHarness({
        residents: [
          {
            ok: true,
            value: createResidentsObservation({ target: undefined }),
          },
        ],
        throwOnMemory: true,
      });

      const result = await ensureReady({
        phase,
        dependencies: harness.dependencies,
      });

      expect(result.ok).toBe(false);
      expect(harness.calls).toEqual([
        "installed",
        "configuration",
        "residents",
      ]);
      expect(harness.calls).not.toContain("acquire");
      if (!result.ok) {
        expect(result.code).toBe("absent-during-session");
        expect(result.failure.fix).toContain("ollama ps");
      }
    },
  );
});
