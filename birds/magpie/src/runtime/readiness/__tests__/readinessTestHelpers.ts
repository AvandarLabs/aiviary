import { expect } from "vitest";
import {
  FIXED_NOW_MS,
  createAcquireObservation,
  createConfigurationObservation,
  createInstalledObservation,
  createResidentTargetObservation,
  createResidentsObservation,
} from "../../__tests__/observations.ts";
import type {
  AcquireObservation,
  ConfigurationObservation,
  InstalledObservation,
  OllamaResult,
  ResidentsObservation,
} from "../../ollama/metadata.ts";
import { ensureReady } from "../readiness.ts";
import type {
  ReadinessDependencies,
  ReadinessOllamaAdapter,
  VerifiedResidentSnapshot,
} from "../readiness.ts";

/** One gibibyte in bytes for memory threshold readiness tests. */
export const GIB = 2 ** 30;

/** Scripted step returning or computing one `OllamaResult`. */
export type ScriptStep<TValue> =
  | OllamaResult<TValue>
  | ((
      signal?: AbortSignal,
    ) => Promise<OllamaResult<TValue>> | OllamaResult<TValue>);

/** Configuration for a scripted `ReadinessHarness`. */
export type HarnessOptions = {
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

/** Controllable readiness harness recording calls, progress, and warnings. */
export type ReadinessHarness = {
  calls: string[];
  progressMessages: string[];
  warningMessages: string[];
  advanceTime: (deltaMs: number) => void;
  setTime: (nextNowMs: number) => void;
  dependencies: ReadinessDependencies;
};

type EvaluateScriptStepOptions<TValue> = {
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

function _evaluateScriptStep<TValue>(
  options: Readonly<EvaluateScriptStepOptions<TValue>>,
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
    const result = await _evaluateScriptStep({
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

/** Creates a scripted ReadinessHarness for deterministic ensureReady tests. */
export function createReadinessHarness(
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

/** Verifies a 20m pre-chat snapshot to use as `previous` in overlap tests. */
export async function verify20mPreChatSnapshot(): Promise<
  VerifiedResidentSnapshot | undefined
> {
  const preObs = createResidentsObservation({
    target: createResidentTargetObservation({
      expiresAtMs: FIXED_NOW_MS + 1_200_000,
    }),
  });
  const preHarness = createReadinessHarness({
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

/** Creates a harness whose second /api/ps drifts expiry from initial. */
export function createExpiryDriftHarness(
  options: Readonly<{
    initialExpiryMs: number;
    driftedExpiryMs: number;
    postAcquireExpiryMs?: number;
    foreignIdentities?: ReadonlyArray<
      Readonly<{ name: string; digest: string }>
    >;
    failAcquire?: boolean;
  }>,
): ReadinessHarness {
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
  return createReadinessHarness({ residents, acquire, throwOnMemory: true });
}
