import { INDEFINITE_EXPIRES_AT_MS } from "../ollama/metadata.ts";
import type {
  AcquireObservation,
  ConfigurationObservation,
  ForeignResidentIdentity,
  InstalledObservation,
  ResidentsObservation,
  ResidentTargetObservation,
} from "../ollama/metadata.ts";

/** Deterministic clock instant for Task 2 and Task 3 runtime tests. */
export const FIXED_NOW_MS = Date.parse("2026-12-20T12:00:00.000Z");

/** Observed installed size in bytes on Ollama 0.40.21 for the pinned tag. */
export const OBSERVED_INSTALLED_SIZE = 20_188_097_699;

/** Synthetic resident size in bytes (22 GiB) pending Task 10 live data. */
export const SYNTHETIC_LOADED_SIZE = 22 * 2 ** 30;

/** Independent copy of Magpie's prescribed SHA-256 digest for test fixtures. */
export const OBSERVED_PINNED_DIGEST =
  "fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0";

/** Independent digest fixture representing a different build of the tag. */
export const WRONG_BUILD_DIGEST =
  "fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b1";

/** Synthetic foreign local model digest fixture A. */
export const FOREIGN_DIGEST_ALPHA =
  "1111111111111111111111111111111111111111111111111111111111111111";

/** Synthetic foreign local model digest fixture B. */
export const FOREIGN_DIGEST_BETA =
  "2222222222222222222222222222222222222222222222222222222222222222";

/** Prescribed model ID repeated independently in test fixtures. */
export const OBSERVED_MODEL_ID = "inkling-2-mini-128k";

/** Prescribed active context length repeated independently in test fixtures. */
export const OBSERVED_CONTEXT_LENGTH = 131_072;

/** Compares two strings by deterministic UTF-16 code-unit order. */
function _compareStrings(left: string, right: string): number {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

/** Sorts foreign resident identities stably by `(name, digest)`. */
export function sortForeignIdentities(
  identities: ReadonlyArray<Readonly<ForeignResidentIdentity>>,
): ForeignResidentIdentity[] {
  return identities
    .map((identity) => {
      return { name: identity.name, digest: identity.digest };
    })
    .sort((left, right) => {
      const nameOrder = _compareStrings(left.name, right.name);
      if (nameOrder !== 0) {
        return nameOrder;
      }
      return _compareStrings(left.digest ?? "", right.digest ?? "");
    });
}

/**
 * Builds an observed Ollama 0.40.21 `/api/tags` target row (including blank
 * tag `family` and `quantization_level`).
 */
export function createObservedTagRow(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    name: `${OBSERVED_MODEL_ID}:latest`,
    model: `${OBSERVED_MODEL_ID}:latest`,
    size: OBSERVED_INSTALLED_SIZE,
    digest: OBSERVED_PINNED_DIGEST,
    details: {
      family: "",
      quantization_level: "",
    },
    ...overrides,
  };
}

/** Builds a raw `/api/tags` JSON payload. */
export function createObservedTagsPayload(
  models: readonly unknown[] = [createObservedTagRow()],
): Record<string, unknown> {
  return { models: [...models] };
}

/** Builds the observed Ollama 0.40.21 `POST /api/show` JSON payload. */
export function createObservedShowPayload(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    model_info: {
      "general.architecture": "inkling2_loop",
      "inkling2_loop.context_length": 1_048_576,
    },
    details: {
      family: "inkling2_loop",
      quantization_level: "nvfp4",
      runner: "mlx",
    },
    capabilities: ["completion", "vision", "tools", "thinking"],
    thinking: { default: "high" },
    parameters: "num_ctx                        131072",
    ...overrides,
  };
}

/**
 * Builds a synthetic `/api/ps` target resident row with equal positive size
 * and VRAM, a future ISO expiry, and exact active context length.
 */
export function createSyntheticResidentRow(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    name: `${OBSERVED_MODEL_ID}:latest`,
    model: `${OBSERVED_MODEL_ID}:latest`,
    digest: OBSERVED_PINNED_DIGEST,
    size: SYNTHETIC_LOADED_SIZE,
    size_vram: SYNTHETIC_LOADED_SIZE,
    context_length: OBSERVED_CONTEXT_LENGTH,
    expires_at: new Date(FIXED_NOW_MS + 600_000).toISOString(),
    details: {
      family: "inkling2_loop",
      quantization_level: "nvfp4",
      runner: "mlx",
    },
    ...overrides,
  };
}

/** Builds a synthetic foreign `/api/ps` resident row. */
export function createSyntheticForeignResidentRow(
  options: Readonly<{
    name?: string;
    digest?: string;
    expiresAtMs?: number;
  }> = {},
): Record<string, unknown> {
  const name = options.name ?? "gemma3:4b";
  const digest = options.digest ?? FOREIGN_DIGEST_ALPHA;
  const expiresAtMs = options.expiresAtMs ?? FIXED_NOW_MS + 300_000;
  return {
    name,
    model: name,
    digest,
    size: 4 * 2 ** 30,
    size_vram: 4 * 2 ** 30,
    context_length: 8192,
    expires_at: new Date(expiresAtMs).toISOString(),
  };
}

/** Builds a synthetic `GET /api/ps` JSON payload. */
export function createSyntheticPsPayload(
  models: readonly unknown[] = [createSyntheticResidentRow()],
): Record<string, unknown> {
  return { models: [...models] };
}

/** Builds a synthetic `POST /api/generate` completed load JSON payload. */
export function createSyntheticAcquirePayload(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    model: OBSERVED_MODEL_ID,
    created_at: new Date(FIXED_NOW_MS).toISOString(),
    response: "",
    done: true,
    done_reason: "load",
    ...overrides,
  };
}

/** Builds a typed validated installed-model observation. */
export function createInstalledObservation(
  overrides: Readonly<Partial<InstalledObservation>> = {},
): InstalledObservation {
  return {
    name: `${OBSERVED_MODEL_ID}:latest`,
    digest: OBSERVED_PINNED_DIGEST,
    installedBytes: OBSERVED_INSTALLED_SIZE,
    ...overrides,
  };
}

/** Builds a typed validated `/api/show` configuration observation. */
export function createConfigurationObservation(
  overrides: Readonly<Partial<ConfigurationObservation>> = {},
): ConfigurationObservation {
  return {
    architecture: "inkling2_loop",
    family: "inkling2_loop",
    quantizationLevel: "nvfp4",
    runner: "mlx",
    capabilities: ["completion", "vision", "tools", "thinking"],
    thinkingDefault: "high",
    configuredContextLength: 131_072,
    ...overrides,
  };
}

/** Builds a typed validated resident target observation. */
export function createResidentTargetObservation(
  overrides: Readonly<Partial<ResidentTargetObservation>> = {},
): ResidentTargetObservation {
  const expiresAtMs = overrides.expiresAtMs ?? FIXED_NOW_MS + 600_000;
  const isIndefiniteLease =
    overrides.isIndefiniteLease ?? expiresAtMs === INDEFINITE_EXPIRES_AT_MS;
  return {
    name: `${OBSERVED_MODEL_ID}:latest`,
    digest: OBSERVED_PINNED_DIGEST,
    size: SYNTHETIC_LOADED_SIZE,
    sizeVram: SYNTHETIC_LOADED_SIZE,
    contextLength: OBSERVED_CONTEXT_LENGTH,
    expiresAtMs,
    isIndefiniteLease,
    runner: "mlx",
    ...overrides,
  };
}

/** Builds a typed validated `/api/ps` residents observation. */
export function createResidentsObservation(
  options: Readonly<{
    target?: ResidentTargetObservation | undefined;
    foreignIdentities?: ReadonlyArray<Readonly<ForeignResidentIdentity>>;
  }> = {},
): ResidentsObservation {
  const hasTarget = Object.hasOwn(options, "target");
  const sortedForeign = sortForeignIdentities(options.foreignIdentities ?? []);
  return {
    target: hasTarget ? options.target : createResidentTargetObservation(),
    foreignCount: sortedForeign.length,
    foreignIdentities: sortedForeign,
  };
}

/** Builds a typed validated `/api/generate` acquire observation. */
export function createAcquireObservation(
  overrides: Readonly<Partial<AcquireObservation>> = {},
): AcquireObservation {
  return {
    model: OBSERVED_MODEL_ID,
    done: true,
    doneReason: "load",
    ...overrides,
  };
}
