import { describe, expect, it } from "vitest";
import {
  FIXED_NOW_MS,
  FOREIGN_DIGEST_ALPHA,
  FOREIGN_DIGEST_BETA,
  OBSERVED_CONTEXT_LENGTH,
  OBSERVED_INSTALLED_SIZE,
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  SYNTHETIC_LOADED_SIZE,
  WRONG_BUILD_DIGEST,
  createAcquireObservation,
  createConfigurationObservation,
  createInstalledObservation,
  createObservedShowPayload,
  createObservedTagsPayload,
  createResidentTargetObservation,
  createResidentsObservation,
  createSyntheticAcquirePayload,
  createSyntheticForeignResidentRow,
  createSyntheticPsPayload,
  createSyntheticResidentRow,
} from "../__tests__/observations.ts";
import type {
  AcquireObservation,
  ConfigurationObservation,
  InstalledObservation,
  OllamaResult,
  ResidentsObservation,
} from "../ollama/metadata.ts";
import { createOllama } from "../ollama/ollama.ts";
import type { OllamaFetcher } from "../ollama/ollama.ts";
import {
  READINESS_THRESHOLDS,
  ensureReady,
  isIndefiniteLease,
  requiredMemory,
} from "./readiness.ts";
import type {
  ReadinessDependencies,
  ReadinessOllamaAdapter,
  ReadinessPhase,
} from "./readiness.ts";

const GIB = 2 ** 30;

type ScriptStep<TValue> =
  | OllamaResult<TValue>
  | ((
      signal?: AbortSignal,
    ) => Promise<OllamaResult<TValue>> | OllamaResult<TValue>);

type HarnessOptions = {
  installed?: ReadonlyArray<ScriptStep<InstalledObservation>>;
  configuration?: ReadonlyArray<ScriptStep<ConfigurationObservation>>;
  residents?: ReadonlyArray<ScriptStep<ResidentsObservation>>;
  acquire?: ReadonlyArray<ScriptStep<AcquireObservation>>;
  memoryReadings?: ReadonlyArray<
    number | undefined | (() => number | undefined)
  >;
  nowMs?: number;
  nowSequence?: readonly number[];
  throwOnMemory?: boolean;
};

type ReadinessHarness = {
  calls: string[];
  progressMessages: string[];
  warningMessages: string[];
  advanceTime: (deltaMs: number) => void;
  setTime: (nextNowMs: number) => void;
  dependencies: ReadinessDependencies;
};

type ResolveScriptStepOptions<TValue> = {
  name: string;
  steps: ReadonlyArray<ScriptStep<TValue>>;
  index: number;
  signal: AbortSignal | undefined;
};

type ClockController = {
  now: () => number;
  advanceTime: (deltaMs: number) => void;
  setTime: (nextNowMs: number) => void;
};

function _resolveScriptStep<TValue>(
  options: Readonly<ResolveScriptStepOptions<TValue>>,
): Promise<OllamaResult<TValue>> | OllamaResult<TValue> {
  const step = options.steps[options.index];
  if (step === undefined) {
    throw new Error(
      `Unexpected ${options.name} call #${options.index + 1} in readiness test.`,
    );
  }
  return typeof step === "function" ? step(options.signal) : step;
}

function _createScriptedMethod<TValue>(options: {
  name: string;
  calls: string[];
  steps: ReadonlyArray<ScriptStep<TValue>>;
}): (signal?: AbortSignal) => Promise<OllamaResult<TValue>> {
  let stepIndex = 0;
  return async (signal) => {
    options.calls.push(options.name);
    const result = await _resolveScriptStep({
      name: options.name,
      steps: options.steps,
      index: stepIndex,
      signal,
    });
    stepIndex += 1;
    return result;
  };
}

function _createScriptedOllamaAdapter(options: {
  calls: string[];
  harness: Readonly<HarnessOptions>;
}): ReadinessOllamaAdapter {
  const { calls, harness } = options;
  return {
    installed: _createScriptedMethod({
      name: "installed",
      calls,
      steps: harness.installed ?? [
        { ok: true, value: createInstalledObservation() },
      ],
    }),
    configuration: _createScriptedMethod({
      name: "configuration",
      calls,
      steps: harness.configuration ?? [
        { ok: true, value: createConfigurationObservation() },
      ],
    }),
    residents: _createScriptedMethod({
      name: "residents",
      calls,
      steps: harness.residents ?? [],
    }),
    acquire: _createScriptedMethod({
      name: "acquire",
      calls,
      steps: harness.acquire ?? [
        { ok: true, value: createAcquireObservation() },
      ],
    }),
  };
}

function _createClockController(
  options: Readonly<HarnessOptions>,
): ClockController {
  let nowIndex = 0;
  let currentNowMs = options.nowMs ?? FIXED_NOW_MS;
  return {
    now: () => {
      if (options.nowSequence !== undefined) {
        const scripted = options.nowSequence[nowIndex];
        nowIndex += 1;
        if (scripted !== undefined) {
          currentNowMs = scripted;
        }
      }
      return currentNowMs;
    },
    advanceTime: (deltaMs) => {
      currentNowMs += deltaMs;
    },
    setTime: (nextNowMs) => {
      currentNowMs = nextNowMs;
    },
  };
}

function _createMemoryReader(options: {
  calls: string[];
  harness: Readonly<HarnessOptions>;
}): () => number | undefined {
  const readings = options.harness.memoryReadings ?? [];
  let memoryIndex = 0;
  return () => {
    if (options.harness.throwOnMemory) {
      throw new Error("availableMemory must not be called for a warm target.");
    }
    options.calls.push("memory");
    const entry = readings[memoryIndex];
    memoryIndex += 1;
    return typeof entry === "function" ? entry() : entry;
  };
}

function _createReadinessHarness(
  options: Readonly<HarnessOptions> = {},
): ReadinessHarness {
  const calls: string[] = [];
  const progressMessages: string[] = [];
  const warningMessages: string[] = [];
  const clock = _createClockController(options);
  return {
    calls,
    progressMessages,
    warningMessages,
    advanceTime: clock.advanceTime,
    setTime: clock.setTime,
    dependencies: {
      ollama: _createScriptedOllamaAdapter({ calls, harness: options }),
      now: clock.now,
      availableMemory: _createMemoryReader({ calls, harness: options }),
      onProgress: (message) => {
        progressMessages.push(message);
      },
      onWarning: (message) => {
        warningMessages.push(message);
      },
    },
  };
}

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
    const harness = _createReadinessHarness({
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
    const rejectedHarness = _createReadinessHarness({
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

    const admittedHarness = _createReadinessHarness({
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
      const harness = _createReadinessHarness({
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
      const harness = _createReadinessHarness({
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
    const targetAppearedHarness = _createReadinessHarness({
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

    const foreignAppearedHarness = _createReadinessHarness({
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
    const harness = _createReadinessHarness({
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
      const harness = _createReadinessHarness({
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
      const harness = _createReadinessHarness({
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
    const harness = _createReadinessHarness({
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
    const longHarness = _createReadinessHarness({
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
    const indefiniteHarness = _createReadinessHarness({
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
    const harness = _createReadinessHarness({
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

    const passHarness = _createReadinessHarness({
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

    const failHarness = _createReadinessHarness({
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
      const harness = _createReadinessHarness({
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

describe("ensureReady warm renewal and post-acquire proof", () => {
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
      const harness = _createReadinessHarness({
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
    const harness = _createReadinessHarness({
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
    const harness = _createReadinessHarness({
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
      const harness = _createReadinessHarness({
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
    const harness = _createReadinessHarness({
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

  it("enforces the exact 540000 ms post-acquire boundary including slow load elapsed time", async () => {
    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const postExpiry = FIXED_NOW_MS + 600_000;

    const passHarness: ReadinessHarness = _createReadinessHarness({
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

    const failHarness: ReadinessHarness = _createReadinessHarness({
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
    const harness = _createReadinessHarness({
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
});

describe("ensureReady complete-phase shortened lease warnings", () => {
  it("warns when chat shortens a previously 30m lease to 5m, even after renewal succeeds", async () => {
    const preChatTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 1_800_000,
    });
    const requestHarness = _createReadinessHarness({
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

    const postChatNow = FIXED_NOW_MS + 60_000;
    const shortenedTarget = createResidentTargetObservation({
      expiresAtMs: postChatNow + 300_000,
    });
    const renewedTarget = createResidentTargetObservation({
      expiresAtMs: postChatNow + 600_000,
    });
    const completeHarness = _createReadinessHarness({
      nowMs: postChatNow,
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortenedTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortenedTarget }),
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
    expect(completeHarness.warningMessages).toHaveLength(1);
    expect(completeHarness.warningMessages[0]).toContain("shortened");
    if (completed.ok) {
      expect(completed.value.acquired).toBe(true);
      expect(completed.value.warnings).toEqual(completeHarness.warningMessages);
      expect(completed.value.hasLongerLease).toBe(false);
    }
  });

  it("warns when chat shortens a 12m lease even if post-chat renewal extends past original expiry", async () => {
    const preChatTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 720_000,
    });
    const requestHarness = _createReadinessHarness({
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

    const postChatNow = FIXED_NOW_MS + 300_000;
    const shortenedTarget = createResidentTargetObservation({
      expiresAtMs: postChatNow + 300_000,
    });
    const renewedTarget = createResidentTargetObservation({
      expiresAtMs: postChatNow + 600_000,
    });
    const completeHarness = _createReadinessHarness({
      nowMs: postChatNow,
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortenedTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortenedTarget }),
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
    expect(completeHarness.warningMessages).toHaveLength(1);
    if (completed.ok) {
      expect(completed.value.expiresAtMs).toBe(postChatNow + 600_000);
      expect(completed.value.warnings).toEqual(completeHarness.warningMessages);
    }
  });

  it("warns without acquiring when chat shortens a 30m lease to 15m", async () => {
    const preChatTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 1_800_000,
    });
    const requestHarness = _createReadinessHarness({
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

    const postChatNow = FIXED_NOW_MS + 60_000;
    const reducedTarget = createResidentTargetObservation({
      expiresAtMs: postChatNow + 900_000,
    });
    const completeHarness = _createReadinessHarness({
      nowMs: postChatNow,
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: reducedTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: reducedTarget }),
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
    expect(completeHarness.calls).not.toContain("acquire");
    expect(completeHarness.warningMessages).toHaveLength(1);
    if (completed.ok) {
      expect(completed.value.hasLongerLease).toBe(true);
      expect(completed.value.warnings).toEqual(completeHarness.warningMessages);
    }
  });

  it("warns when chat reduces an indefinite lease to finite, both with and without renewal", async () => {
    const indefiniteTarget = createResidentTargetObservation({
      expiresAtMs: READINESS_THRESHOLDS.indefiniteExpiresAtMs,
    });
    const requestHarness = _createReadinessHarness({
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
    const preChat = await ensureReady({
      phase: "request",
      dependencies: requestHarness.dependencies,
    });
    expect(preChat.ok).toBe(true);
    if (!preChat.ok) {
      return;
    }

    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const renewedTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 600_000,
    });
    const renewedHarness = _createReadinessHarness({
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
    const renewedResult = await ensureReady({
      phase: "complete",
      previous: preChat.value,
      dependencies: renewedHarness.dependencies,
    });
    expect(renewedResult.ok).toBe(true);
    expect(renewedHarness.warningMessages).toHaveLength(1);
    expect(renewedHarness.warningMessages[0]).toContain("indefinite");

    const longFiniteTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 900_000,
    });
    const skippedHarness = _createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: longFiniteTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: longFiniteTarget }),
        },
      ],
      throwOnMemory: true,
    });
    const skippedResult = await ensureReady({
      phase: "complete",
      previous: preChat.value,
      dependencies: skippedHarness.dependencies,
    });
    expect(skippedResult.ok).toBe(true);
    expect(skippedHarness.calls).not.toContain("acquire");
    expect(skippedHarness.warningMessages).toHaveLength(1);
    expect(skippedHarness.warningMessages[0]).toContain("indefinite");
  });

  it("does not warn for Magpie's normal 10m lease, unchanged indefinite lease, natural expiry, or non-complete phases", async () => {
    const normalTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 600_000,
    });
    const normalRequestHarness = _createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: normalTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: normalTarget }),
        },
      ],
      throwOnMemory: true,
    });
    const normalPreChat = await ensureReady({
      phase: "request",
      dependencies: normalRequestHarness.dependencies,
    });
    expect(normalPreChat.ok).toBe(true);
    if (!normalPreChat.ok) {
      return;
    }

    const postNormalNow = FIXED_NOW_MS + 30_000;
    const resetToFive = createResidentTargetObservation({
      expiresAtMs: postNormalNow + 300_000,
    });
    const renewedToTen = createResidentTargetObservation({
      expiresAtMs: postNormalNow + 600_000,
    });
    const normalCompleteHarness = _createReadinessHarness({
      nowMs: postNormalNow,
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: resetToFive }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: resetToFive }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: renewedToTen }),
        },
      ],
      throwOnMemory: true,
    });
    const normalComplete = await ensureReady({
      phase: "complete",
      previous: normalPreChat.value,
      dependencies: normalCompleteHarness.dependencies,
    });
    expect(normalComplete.ok).toBe(true);
    expect(normalCompleteHarness.warningMessages).toEqual([]);

    const longExpiry = FIXED_NOW_MS + 1_800_000;
    const longTarget = createResidentTargetObservation({
      expiresAtMs: longExpiry,
    });
    const longReqHarness = _createReadinessHarness({
      residents: [
        { ok: true, value: createResidentsObservation({ target: longTarget }) },
        { ok: true, value: createResidentsObservation({ target: longTarget }) },
      ],
      throwOnMemory: true,
    });
    const longPreChat = await ensureReady({
      phase: "request",
      dependencies: longReqHarness.dependencies,
    });
    expect(longPreChat.ok).toBe(true);
    if (!longPreChat.ok) {
      return;
    }

    const naturalElapsedNow = FIXED_NOW_MS + 1_500_000;
    const naturalCompleteHarness = _createReadinessHarness({
      nowMs: naturalElapsedNow,
      residents: [
        { ok: true, value: createResidentsObservation({ target: longTarget }) },
        { ok: true, value: createResidentsObservation({ target: longTarget }) },
        {
          ok: true,
          value: createResidentsObservation({
            target: createResidentTargetObservation({
              expiresAtMs: naturalElapsedNow + 600_000,
            }),
          }),
        },
      ],
      throwOnMemory: true,
    });
    const naturalComplete = await ensureReady({
      phase: "complete",
      previous: longPreChat.value,
      dependencies: naturalCompleteHarness.dependencies,
    });
    expect(naturalComplete.ok).toBe(true);
    expect(naturalCompleteHarness.warningMessages).toEqual([]);

    const idleShorterHarness = _createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({
            target: createResidentTargetObservation({
              expiresAtMs: FIXED_NOW_MS + 900_000,
            }),
          }),
        },
        {
          ok: true,
          value: createResidentsObservation({
            target: createResidentTargetObservation({
              expiresAtMs: FIXED_NOW_MS + 900_000,
            }),
          }),
        },
      ],
      throwOnMemory: true,
    });
    const idleResult = await ensureReady({
      phase: "idle",
      previous: longPreChat.value,
      dependencies: idleShorterHarness.dependencies,
    });
    expect(idleResult.ok).toBe(true);
    expect(idleShorterHarness.warningMessages).toEqual([]);
  });

  it("preserves a longer external lease across a pre-chat check at exact 600000 ms remaining", async () => {
    const expiry = FIXED_NOW_MS + 1_200_000;
    const target = createResidentTargetObservation({ expiresAtMs: expiry });
    const startHarness = _createReadinessHarness({
      nowMs: FIXED_NOW_MS,
      residents: [
        { ok: true, value: createResidentsObservation({ target }) },
        { ok: true, value: createResidentsObservation({ target }) },
      ],
      throwOnMemory: true,
    });
    const started = await ensureReady({
      phase: "start",
      dependencies: startHarness.dependencies,
    });
    expect(started.ok).toBe(true);
    if (!started.ok) {
      return;
    }

    const requestNow = FIXED_NOW_MS + 600_000;
    const requestHarness = _createReadinessHarness({
      nowMs: requestNow,
      residents: [
        { ok: true, value: createResidentsObservation({ target }) },
        { ok: true, value: createResidentsObservation({ target }) },
      ],
      throwOnMemory: true,
    });
    const preChat = await ensureReady({
      phase: "request",
      previous: started.value,
      dependencies: requestHarness.dependencies,
    });
    expect(preChat.ok).toBe(true);
    if (!preChat.ok) {
      return;
    }
    expect(preChat.value.hasLongerLease).toBe(true);

    const completeNow = requestNow + 1_000;
    const shortened = createResidentTargetObservation({
      expiresAtMs: completeNow + 300_000,
    });
    const renewed = createResidentTargetObservation({
      expiresAtMs: completeNow + 600_000,
    });
    const completeHarness = _createReadinessHarness({
      nowMs: completeNow,
      residents: [
        { ok: true, value: createResidentsObservation({ target: shortened }) },
        { ok: true, value: createResidentsObservation({ target: shortened }) },
        { ok: true, value: createResidentsObservation({ target: renewed }) },
      ],
      throwOnMemory: true,
    });
    const completed = await ensureReady({
      phase: "complete",
      previous: preChat.value,
      dependencies: completeHarness.dependencies,
    });
    expect(completed.ok).toBe(true);
    expect(completeHarness.warningMessages).toHaveLength(1);
  });

  it("emits shortened-lease warning once when foreign resident refuses renewal", async () => {
    const preObs = createResidentsObservation({
      target: createResidentTargetObservation({
        expiresAtMs: FIXED_NOW_MS + 1_800_000,
      }),
    });
    const preChat = await ensureReady({
      phase: "request",
      dependencies: _createReadinessHarness({
        residents: [
          { ok: true, value: preObs },
          { ok: true, value: preObs },
        ],
        throwOnMemory: true,
      }).dependencies,
    });
    expect(preChat.ok).toBe(true);
    if (!preChat.ok) {
      return;
    }

    const mixedHarness = _createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({
            target: createResidentTargetObservation({
              expiresAtMs: FIXED_NOW_MS + 300_000,
            }),
            foreignIdentities: [
              { name: "gemma3:4b", digest: FOREIGN_DIGEST_ALPHA },
            ],
          }),
        },
      ],
      throwOnMemory: true,
    });
    const result = await ensureReady({
      phase: "complete",
      previous: preChat.value,
      dependencies: mixedHarness.dependencies,
    });
    expect(!result.ok && result.code).toBe("unsafe-mixed-renewal");
    expect(mixedHarness.calls).not.toContain("acquire");
    expect(mixedHarness.warningMessages).toHaveLength(1);
    expect(mixedHarness.warningMessages[0]).toContain("shortened");
  });

  it("emits indefinite shortened-lease warning once when recheck sees foreign resident", async () => {
    const preObs = createResidentsObservation({
      target: createResidentTargetObservation({
        expiresAtMs: READINESS_THRESHOLDS.indefiniteExpiresAtMs,
      }),
    });
    const preChat = await ensureReady({
      phase: "request",
      dependencies: _createReadinessHarness({
        residents: [
          { ok: true, value: preObs },
          { ok: true, value: preObs },
        ],
        throwOnMemory: true,
      }).dependencies,
    });
    expect(preChat.ok).toBe(true);
    if (!preChat.ok) {
      return;
    }

    const shortened = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const recheckHarness = _createReadinessHarness({
      residents: [
        { ok: true, value: createResidentsObservation({ target: shortened }) },
        {
          ok: true,
          value: createResidentsObservation({
            target: shortened,
            foreignIdentities: [
              { name: "gemma3:4b", digest: FOREIGN_DIGEST_ALPHA },
            ],
          }),
        },
      ],
      throwOnMemory: true,
    });
    const result = await ensureReady({
      phase: "complete",
      previous: preChat.value,
      dependencies: recheckHarness.dependencies,
    });
    expect(!result.ok && result.code).toBe("unsafe-mixed-renewal");
    expect(recheckHarness.warningMessages).toHaveLength(1);
    expect(recheckHarness.warningMessages[0]).toContain("indefinite");
  });
});

describe("ensureReady aborts, adapter failures, and createOllama integration", () => {
  it("propagates pre-aborted signals without invoking Ollama", async () => {
    const controller = new AbortController();
    controller.abort(new Error("user cancelled"));
    const harness = _createReadinessHarness({ throwOnMemory: true });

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
    const harness = _createReadinessHarness({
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

  it("works end-to-end with createOllama for indefinite leases, foreign countdowns, and post-acquire duplicates", async () => {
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

  it("propagates mid-flight abort before progress or acquire and fails closed when memory reader is omitted", async () => {
    const controller = new AbortController();
    const emptyResidents = createResidentsObservation({ target: undefined });
    const abortHarness = _createReadinessHarness({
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

    const omittedMemoryHarness = _createReadinessHarness({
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
    const harness = _createReadinessHarness({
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

  it("does not warn when a naturally decayed longer lease renews with 540000..599998 ms remaining", async () => {
    const longExpiry = FIXED_NOW_MS + 1_800_000;
    const preChatTarget = createResidentTargetObservation({
      expiresAtMs: longExpiry,
    });
    const requestHarness = _createReadinessHarness({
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
    const completeHarness = _createReadinessHarness({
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
      const harness = _createReadinessHarness({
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
      const harness = _createReadinessHarness({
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
    const harness = _createReadinessHarness({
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

  it("fails final proof when same-count foreign resident identities swap between PS reads", async () => {
    const healthyTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 900_000,
    });
    const harness = _createReadinessHarness({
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

  it("skips acquire when allowRenew is false for a healthy 5m solo resident", async () => {
    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const harness = _createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "request",
      allowRenew: false,
      dependencies: harness.dependencies,
    });

    expect(result.ok).toBe(true);
    expect(harness.calls).not.toContain("acquire");
    if (result.ok) {
      expect(result.value.acquired).toBe(false);
      expect(result.value.remainingMs).toBe(300_000);
    }
  });

  it("fails closed without acquire when allowRenew is false and lease is under 2m", async () => {
    const nearExpiry = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 90_000,
    });
    const harness = _createReadinessHarness({
      residents: [
        { ok: true, value: createResidentsObservation({ target: nearExpiry }) },
        { ok: true, value: createResidentsObservation({ target: nearExpiry }) },
      ],
      throwOnMemory: true,
    });
    const result = await ensureReady({
      phase: "request",
      allowRenew: false,
      dependencies: harness.dependencies,
    });
    expect(result.ok).toBe(false);
    expect(harness.calls).not.toContain("acquire");
    expect(!result.ok && result.code).toBe("final-proof-failed");
  });

  it("fails closed without acquire when allowRenew is false and foreign models coexist under 10m", async () => {
    const mixedTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const harness = _createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({
            target: mixedTarget,
            foreignIdentities: [
              { name: "alpha:latest", digest: FOREIGN_DIGEST_ALPHA },
            ],
          }),
        },
      ],
      throwOnMemory: true,
    });
    const result = await ensureReady({
      phase: "request",
      allowRenew: false,
      dependencies: harness.dependencies,
    });
    expect(result.ok).toBe(false);
    expect(harness.calls).not.toContain("acquire");
    expect(!result.ok && result.code).toBe("unsafe-mixed-renewal");
  });

  it("marks needsRenewal when allowRenew is false on a healthy 5m solo resident", async () => {
    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const harness = _createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "complete",
      allowRenew: false,
      dependencies: harness.dependencies,
    });

    expect(result.ok).toBe(true);
    expect(harness.calls).not.toContain("acquire");
    if (result.ok) {
      expect(result.value.needsRenewal).toBe(true);
      expect(result.value.remainingMs).toBe(300_000);
    }
  });

  async function _verify20mPreChatSnapshot() {
    const preObs = createResidentsObservation({
      target: createResidentTargetObservation({
        expiresAtMs: FIXED_NOW_MS + 1_200_000,
      }),
    });
    const preHarness = _createReadinessHarness({
      residents: [
        { ok: true, value: preObs },
        { ok: true, value: preObs },
      ],
      throwOnMemory: true,
    });
    const preChat = await ensureReady({
      phase: "request",
      dependencies: preHarness.dependencies,
    });
    expect(preChat.ok).toBe(true);
    return preChat.ok ? preChat.value : undefined;
  }

  it("emits shortened-lease warning on active request-phase unsafe-mixed-renewal failure", async () => {
    const preSnapshot = await _verify20mPreChatSnapshot();
    expect(preSnapshot).toBeDefined();
    const mixedHarness = _createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({
            target: createResidentTargetObservation({
              expiresAtMs: FIXED_NOW_MS + 300_000,
            }),
            foreignIdentities: [
              { name: "alpha:latest", digest: FOREIGN_DIGEST_ALPHA },
            ],
          }),
        },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "request",
      allowRenew: false,
      previous: preSnapshot,
      dependencies: mixedHarness.dependencies,
    });

    expect(!result.ok && result.code).toBe("unsafe-mixed-renewal");
    expect(mixedHarness.calls).not.toContain("acquire");
    expect(mixedHarness.warningMessages).toHaveLength(1);
    expect(mixedHarness.warningMessages[0]).toContain("shortened");
  });

  it("defers shortened-lease warning when active request-phase overlap succeeds", async () => {
    const preSnapshot = await _verify20mPreChatSnapshot();
    expect(preSnapshot).toBeDefined();
    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const overlapHarness = _createReadinessHarness({
      residents: [
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
        {
          ok: true,
          value: createResidentsObservation({ target: shortTarget }),
        },
      ],
      throwOnMemory: true,
    });

    const result = await ensureReady({
      phase: "request",
      allowRenew: false,
      previous: preSnapshot,
      dependencies: overlapHarness.dependencies,
    });

    expect(result.ok).toBe(true);
    expect(overlapHarness.calls).not.toContain("acquire");
    expect(overlapHarness.warningMessages).toEqual([]);
  });

  function _buildDriftResidentStep(
    options: Readonly<{
      expiresAtMs: number;
      foreignIdentities: ReadonlyArray<
        Readonly<{ name: string; digest: string }>
      >;
    }>,
  ): ScriptStep<ResidentsObservation> {
    return {
      ok: true,
      value: createResidentsObservation({
        target: createResidentTargetObservation({
          expiresAtMs: options.expiresAtMs,
        }),
        foreignIdentities: options.foreignIdentities,
      }),
    };
  }

  function _createExpiryDriftHarness(
    options: Readonly<{
      initialExpiryMs: number;
      driftedExpiryMs: number;
      postAcquireExpiryMs?: number;
      foreignIdentities?: ReadonlyArray<
        Readonly<{ name: string; digest: string }>
      >;
      failAcquire?: boolean;
    }>,
  ) {
    const foreignIdentities = options.foreignIdentities ?? [];
    const expiries = [
      options.initialExpiryMs,
      options.driftedExpiryMs,
      ...(options.postAcquireExpiryMs === undefined
        ? []
        : [options.postAcquireExpiryMs]),
    ];
    const residents = expiries.map((expiresAtMs) => {
      return _buildDriftResidentStep({ expiresAtMs, foreignIdentities });
    });
    const acquire: Array<ScriptStep<AcquireObservation>> | undefined =
      options.failAcquire
        ? [
            {
              ok: false,
              failure: {
                available: false,
                message: "Simulated acquire failure.",
                fix: "Check `ollama ps`, then relaunch Magpie.",
              },
            },
          ]
        : undefined;
    return _createReadinessHarness({ residents, acquire, throwOnMemory: true });
  }

  it("renews a solo target when skip-renewal final PS shows expiry drifted from 20m to 5m at fixed clock", async () => {
    const harness = _createExpiryDriftHarness({
      initialExpiryMs: FIXED_NOW_MS + 1_200_000,
      driftedExpiryMs: FIXED_NOW_MS + 300_000,
      postAcquireExpiryMs: FIXED_NOW_MS + 600_000,
    });
    const result = await ensureReady({
      phase: "complete",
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
    if (result.ok) {
      expect(result.value.acquired).toBe(true);
      expect(result.value.remainingMs).toBe(600_000);
      expect(result.value.needsRenewal).toBe(false);
    }
  });

  it("enforces the 9m post-acquire proof rule when skip-renewal drift triggers solo renewal", async () => {
    const harness = _createExpiryDriftHarness({
      initialExpiryMs: FIXED_NOW_MS + 1_200_000,
      driftedExpiryMs: FIXED_NOW_MS + 300_000,
      postAcquireExpiryMs: FIXED_NOW_MS + 539_999,
    });
    const result = await ensureReady({
      phase: "complete",
      dependencies: harness.dependencies,
    });
    expect(harness.calls).toContain("acquire");
    expect(!result.ok && result.code).toBe("post-acquire-proof-failed");
  });

  it("fails when skip-renewal drift triggers solo renewal and acquire fails", async () => {
    const harness = _createExpiryDriftHarness({
      initialExpiryMs: FIXED_NOW_MS + 1_200_000,
      driftedExpiryMs: FIXED_NOW_MS + 300_000,
      failAcquire: true,
    });
    const result = await ensureReady({
      phase: "complete",
      dependencies: harness.dependencies,
    });
    expect(harness.calls).toContain("acquire");
    expect(!result.ok && result.code).toBe("ollama-error");
  });

  it.each([true, false])(
    "fails unsafe-mixed-renewal without acquire when skip-renewal PS drifts 20m to 5m with unchanged foreign model (allowRenew=%s)",
    async (allowRenew) => {
      const harness = _createExpiryDriftHarness({
        initialExpiryMs: FIXED_NOW_MS + 1_200_000,
        driftedExpiryMs: FIXED_NOW_MS + 300_000,
        foreignIdentities: [
          { name: "alpha:latest", digest: FOREIGN_DIGEST_ALPHA },
        ],
      });
      const result = await ensureReady({
        phase: "complete",
        allowRenew,
        dependencies: harness.dependencies,
      });
      expect(harness.calls).not.toContain("acquire");
      expect(!result.ok && result.code).toBe("unsafe-mixed-renewal");
    },
  );

  it("renews and warns once when skip-renewal PS shortens an indefinite lease to 5m on complete", async () => {
    const preObs = createResidentsObservation({
      target: createResidentTargetObservation({
        expiresAtMs: READINESS_THRESHOLDS.indefiniteExpiresAtMs,
      }),
    });
    const pre = await ensureReady({
      phase: "request",
      dependencies: _createReadinessHarness({
        residents: [
          { ok: true, value: preObs },
          { ok: true, value: preObs },
        ],
        throwOnMemory: true,
      }).dependencies,
    });
    expect(pre.ok).toBe(true);
    const harness = _createExpiryDriftHarness({
      initialExpiryMs: READINESS_THRESHOLDS.indefiniteExpiresAtMs,
      driftedExpiryMs: FIXED_NOW_MS + 300_000,
      postAcquireExpiryMs: FIXED_NOW_MS + 600_000,
    });
    const result = await ensureReady({
      phase: "complete",
      previous: pre.ok ? pre.value : undefined,
      dependencies: harness.dependencies,
    });
    expect(result.ok).toBe(true);
    expect(harness.calls).toContain("acquire");
    expect(harness.warningMessages).toHaveLength(1);
    expect(harness.warningMessages[0]).toContain("indefinite");
    if (result.ok) {
      expect(result.value.acquired).toBe(true);
      expect(result.value.needsRenewal).toBe(false);
    }
  });

  it("marks needsRenewal on 20m-to-5m drift with allowRenew false and rejects below 2m", async () => {
    const deferredHarness = _createExpiryDriftHarness({
      initialExpiryMs: FIXED_NOW_MS + 1_200_000,
      driftedExpiryMs: FIXED_NOW_MS + 300_000,
    });
    const deferred = await ensureReady({
      phase: "complete",
      allowRenew: false,
      dependencies: deferredHarness.dependencies,
    });
    expect(deferredHarness.calls).not.toContain("acquire");
    expect(deferred.ok).toBe(true);
    if (deferred.ok) {
      expect(deferred.value.acquired).toBe(false);
      expect(deferred.value.needsRenewal).toBe(true);
    }

    const tooShortHarness = _createExpiryDriftHarness({
      initialExpiryMs: FIXED_NOW_MS + 1_200_000,
      driftedExpiryMs: FIXED_NOW_MS + 90_000,
    });
    const tooShort = await ensureReady({
      phase: "complete",
      allowRenew: false,
      dependencies: tooShortHarness.dependencies,
    });
    expect(tooShortHarness.calls).not.toContain("acquire");
    expect(!tooShort.ok && tooShort.code).toBe("final-proof-failed");
  });

  it("exposes authoritative needsRenewal false after a 9m post-acquire proof", async () => {
    const shortTarget = createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 300_000,
    });
    const acquiredHarness = _createReadinessHarness({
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
    const elapsedHarness = _createReadinessHarness({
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
