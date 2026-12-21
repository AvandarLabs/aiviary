import { expect } from "vitest";
import {
  FIXED_NOW_MS,
  OBSERVED_CONTEXT_LENGTH,
  OBSERVED_MODEL_ID,
  OBSERVED_PINNED_DIGEST,
  SYNTHETIC_LOADED_SIZE,
  createAcquireObservation,
  createConfigurationObservation,
  createInstalledObservation,
  createResidentsObservation,
} from "../../__tests__/observations.ts";
import { READINESS_THRESHOLDS } from "../../readiness/readiness.ts";
import {
  createReadinessCheck,
  createSession,
  createSessionOwner,
} from "../session.ts";
import type {
  ChildSession,
  SessionCheckOutcome,
  SessionOwner,
} from "../session.ts";
import { flushMicrotasks, noop } from "./sessionTestHelpers.ts";

/** One scripted `/api/ps` step for overlapping expiry-drift session tests. */
export type DriftStep = Readonly<{
  remainingMs: number;
  foreignIdentities?: ReadonlyArray<Readonly<{ name: string; digest: string }>>;
}>;

type ControlledPolicyState = {
  nowMs: number;
  expiresAtMs: number;
  residentPresent: boolean;
  foreignIdentities: Array<{ name: string; digest: string }>;
  failAcquire: boolean;
};

function _buildControlledResidentTarget(
  options: Readonly<{ residentPresent: boolean; expiresAtMs: number }>,
) {
  if (!options.residentPresent) {
    return undefined;
  }
  return {
    name: `${OBSERVED_MODEL_ID}:latest`,
    digest: OBSERVED_PINNED_DIGEST,
    size: SYNTHETIC_LOADED_SIZE,
    sizeVram: SYNTHETIC_LOADED_SIZE,
    contextLength: OBSERVED_CONTEXT_LENGTH,
    expiresAtMs: options.expiresAtMs,
    isIndefiniteLease:
      options.expiresAtMs === READINESS_THRESHOLDS.indefiniteExpiresAtMs,
    runner: "mlx",
  };
}

function _executeControlledAcquire(state: ControlledPolicyState) {
  if (state.failAcquire) {
    return {
      ok: false as const,
      failure: {
        available: false as const,
        message: "Simulated renewal failure.",
        fix: "Check `ollama ps` and relaunch Magpie.",
      },
    };
  }
  state.expiresAtMs = state.nowMs + 600_000;
  return { ok: true as const, value: createAcquireObservation() };
}

function _createControlledPolicyOllama(
  state: ControlledPolicyState,
  ops: string[],
) {
  return {
    installed: async () => {
      ops.push("installed");
      return { ok: true as const, value: createInstalledObservation() };
    },
    configuration: async () => {
      ops.push("configuration");
      return { ok: true as const, value: createConfigurationObservation() };
    },
    residents: async () => {
      ops.push("residents");
      const target = _buildControlledResidentTarget({
        residentPresent: state.residentPresent,
        expiresAtMs: state.expiresAtMs,
      });
      return {
        ok: true as const,
        value: createResidentsObservation({
          target,
          foreignIdentities: state.foreignIdentities,
        }),
      };
    },
    acquire: async () => {
      ops.push("acquire");
      return _executeControlledAcquire(state);
    },
  };
}

function _createControlledPolicyMutators(state: ControlledPolicyState) {
  return {
    dropResident: () => {
      state.residentPresent = false;
    },
    setForeignIdentities: (
      identities: ReadonlyArray<Readonly<{ name: string; digest: string }>>,
    ) => {
      state.foreignIdentities = identities.map((entry) => {
        return { name: entry.name, digest: entry.digest };
      });
    },
    setFailAcquire: (shouldFail: boolean) => {
      state.failAcquire = shouldFail;
    },
    setRemainingMs: (remainingMs: number) => {
      state.expiresAtMs = state.nowMs + remainingMs;
    },
    advanceNow: (deltaMs: number) => {
      state.nowMs += deltaMs;
    },
  };
}

function _executeDriftAcquire(failAcquire: boolean | undefined) {
  if (failAcquire) {
    return {
      ok: false as const,
      failure: {
        available: false as const,
        message: "Simulated renewal failure.",
        fix: "Check `ollama ps`, then relaunch Magpie.",
      },
    };
  }
  return { ok: true as const, value: createAcquireObservation() };
}

function _createScriptedDriftOllama(
  options: Readonly<{
    residentsSteps: readonly DriftStep[];
    failAcquire?: boolean;
    ops: string[];
  }>,
) {
  let stepIndex = 0;
  return {
    installed: async () => {
      options.ops.push("installed");
      return { ok: true as const, value: createInstalledObservation() };
    },
    configuration: async () => {
      options.ops.push("configuration");
      return { ok: true as const, value: createConfigurationObservation() };
    },
    residents: async () => {
      options.ops.push("residents");
      const step =
        options.residentsSteps[
          Math.min(stepIndex, options.residentsSteps.length - 1)
        ]!;
      stepIndex += 1;
      return {
        ok: true as const,
        value: createResidentsObservation({
          target: _buildControlledResidentTarget({
            residentPresent: true,
            expiresAtMs: FIXED_NOW_MS + step.remainingMs,
          }),
          foreignIdentities: step.foreignIdentities ?? [],
        }),
      };
    },
    acquire: async () => {
      options.ops.push("acquire");
      return _executeDriftAcquire(options.failAcquire);
    },
  };
}

function _createDriftedSession(
  options: Readonly<{
    finalSteps: readonly DriftStep[];
    failAcquire?: boolean;
  }>,
) {
  const warm = { remainingMs: 20 * 60_000 };
  const fiveMin = { remainingMs: 5 * 60_000 };
  const ops: string[] = [];
  const owner = createSessionOwner();
  const ollama = _createScriptedDriftOllama({
    residentsSteps: [
      ...Array.from({ length: 6 }, () => {
        return warm;
      }),
      fiveMin,
      fiveMin,
      ...options.finalSteps,
    ],
    failAcquire: options.failAcquire,
    ops,
  });
  const session = createSession({
    owner,
    publish: noop,
    check: createReadinessCheck({
      ollama,
      now: () => {
        return FIXED_NOW_MS;
      },
    }),
  });
  return { owner, session, ops };
}

export type ControlledPolicySession = ReturnType<
  typeof _createControlledPolicyMutators
> & {
  owner: SessionOwner;
  session: ChildSession;
  ops: string[];
  warnings: string[];
};

export type ParkedDriftResult = {
  owner: SessionOwner;
  session: ChildSession;
  finalOps: string[];
  firstOutcome: SessionCheckOutcome;
  lastOutcome: SessionCheckOutcome;
};

/** Creates a session backed by mutable readiness state and warning capture. */
export function createControlledPolicySession(
  options: Readonly<{ initialLeaseMs?: number; isIndefinite?: boolean }> = {},
): ControlledPolicySession {
  const state: ControlledPolicyState = {
    nowMs: FIXED_NOW_MS,
    expiresAtMs:
      options.isIndefinite === true
        ? READINESS_THRESHOLDS.indefiniteExpiresAtMs
        : FIXED_NOW_MS + (options.initialLeaseMs ?? 20 * 60_000),
    residentPresent: true,
    foreignIdentities: [],
    failAcquire: false,
  };
  const ops: string[] = [];
  const warnings: string[] = [];
  const owner = createSessionOwner();
  const session = createSession({
    owner,
    publish: noop,
    check: createReadinessCheck({
      ollama: _createControlledPolicyOllama(state, ops),
      now: () => {
        return state.nowMs;
      },
      onWarning: (warning) => {
        warnings.push(warning);
      },
    }),
  });
  return {
    owner,
    session,
    ops,
    warnings,
    ..._createControlledPolicyMutators(state),
  };
}

/** Parks a primary completion then runs a drifted auxiliary completion. */
export async function parkPrimaryAndRunDriftedAux(
  options: Readonly<{
    finalSteps: readonly DriftStep[];
    failAcquire?: boolean;
  }>,
): Promise<ParkedDriftResult> {
  const { owner, session, ops } = _createDriftedSession(options);
  const auxToken = {};
  await session.start();
  await session.beforeAttempt();
  await session.beforeAttempt({ reservationToken: auxToken });
  const firstPending = session.complete({ verifiedInput: 321 });
  await flushMicrotasks();
  expect(session.getSnapshot().lastVerifiedInput).toBeUndefined();
  const opsBeforeFinal = ops.length;
  const lastOutcome = await session.complete({ reservationToken: auxToken });
  const firstOutcome = await firstPending;
  return {
    owner,
    session,
    finalOps: ops.slice(opsBeforeFinal),
    firstOutcome,
    lastOutcome,
  };
}
