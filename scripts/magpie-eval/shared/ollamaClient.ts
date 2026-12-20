import { z } from "zod";
import { BARE_PI_LOCKED_MODEL } from "../barePi/barePi.ts";
import { getLocalUpstreamFromUrl } from "../relay/relay.ts";

const DEFAULT_UPSTREAM = new URL("http://127.0.0.1:11434");
const PINNED_MODEL_ID = BARE_PI_LOCKED_MODEL.id;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/** Pinned local Ollama model SHA-256 digest required before inference. */
export const PINNED_OLLAMA_MODEL_DIGEST =
  "sha256:fdc42efcde0fbc720c6ce1a76d3edab8d2b40e04db215f6500ba3e33315310b0" as const;

/** Required loaded active context length for the pinned Ollama model. */
export const PINNED_OLLAMA_ACTIVE_CONTEXT = 131072 as const;

const OLLAMA_MODEL_ENTRY_SCHEMA = z.looseObject({
  name: z.string().min(1),
  digest: z.string().min(1).optional(),
  context_length: z.number().int().positive().optional(),
});

const OLLAMA_LIST_RESPONSE_SCHEMA = z.looseObject({
  models: z.array(OLLAMA_MODEL_ENTRY_SCHEMA),
});

/** Observed Ollama model metadata entry from `/api/tags` or `/api/ps`. */
export type OllamaModelRecord = {
  name: string;
  digest?: string;
  contextLength?: number;
};

/** Shared local Ollama residency client exposing digest and active context. */
export type OllamaResidencyClient = {
  listTags: () => Promise<OllamaModelRecord[]>;
  listRunning: () => Promise<OllamaModelRecord[]>;
  warmModel: (signal?: AbortSignal) => Promise<void>;
};

/** Observed pinned Ollama model digest and loaded active context length. */
export type LoadedModelMetadata = {
  modelDigest: string;
  activeContext: number;
};

/** Observed installed Ollama model digest and optional active context. */
export type InstalledModelMetadata = {
  modelDigest: string;
  activeContext?: number;
};

/** Options accepted by `assertExpectedLoadedModel` and precheck helpers. */
export type AssertExpectedLoadedModelOptions = {
  upstream?: URL;
  expectedModelDigest?: string;
  expectedActiveContext?: number;
};

/** Returns true iff `name` matches the pinned local model tag. */
function _matchesPinnedModel(name: string): boolean {
  return name === PINNED_MODEL_ID || name === `${PINNED_MODEL_ID}:latest`;
}

/** Normalizes a raw Ollama digest string into `sha256:<64-hex>`. */
function _normalizeModelDigest(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (SHA256_DIGEST_RE.test(trimmed)) {
    return trimmed;
  }
  if (HEX_64_RE.test(trimmed)) {
    return `sha256:${trimmed}`;
  }
  throw new Error(`Invalid Ollama model digest format: ${raw}`);
}

/** Queries a local Ollama JSON list endpoint on the pinned local address. */
async function _fetchPinnedOllamaList(
  baseUrl: string,
  endpoint: "/api/tags" | "/api/ps",
): Promise<OllamaModelRecord[]> {
  const response = await fetch(`${baseUrl}${endpoint}`, {
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) {
    throw new Error(
      `Local Ollama ${endpoint} returned HTTP ${response.status}.`,
    );
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch (error: unknown) {
    throw new Error(`Invalid Ollama JSON response from ${endpoint}.`, {
      cause: error,
    });
  }
  return parseOllamaModelList(payload, endpoint);
}

/** Validates Ollama `/api/tags` or `/api/ps` JSON and normalizes digests. */
export function parseOllamaModelList(
  payload: unknown,
  endpoint: string,
): OllamaModelRecord[] {
  const parsed = OLLAMA_LIST_RESPONSE_SCHEMA.safeParse(payload);
  if (!parsed.success) {
    throw new Error(`Invalid Ollama JSON response from ${endpoint}.`);
  }
  return parsed.data.models.map((entry) => {
    return {
      name: entry.name,
      digest:
        entry.digest === undefined
          ? undefined
          : _normalizeModelDigest(entry.digest),
      contextLength: entry.context_length,
    };
  });
}

/**
 * Creates a shared local Ollama residency client pinned to loopback, exposing
 * installed/loaded digests and active `context_length`.
 *
 * @param upstream Local Ollama origin URL.
 * @returns Shared `OllamaResidencyClient`.
 */
export async function createPinnedOllamaClient(
  upstream: URL = DEFAULT_UPSTREAM,
): Promise<OllamaResidencyClient> {
  const pinned = await getLocalUpstreamFromUrl(upstream);
  const host = pinned.family === 6 ? `[${pinned.address}]` : pinned.address;
  const baseUrl = `http://${host}:${pinned.port}`;
  return {
    listTags: () => {
      return _fetchPinnedOllamaList(baseUrl, "/api/tags");
    },
    listRunning: () => {
      return _fetchPinnedOllamaList(baseUrl, "/api/ps");
    },
    warmModel: async (signal?: AbortSignal) => {
      const timeoutSignal = AbortSignal.timeout(60_000);
      const requestSignal =
        signal === undefined
          ? timeoutSignal
          : AbortSignal.any([timeoutSignal, signal]);
      const response = await fetch(`${baseUrl}/v1/chat/completions`, {
        method: "POST",
        redirect: "error",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: PINNED_MODEL_ID,
          stream: false,
          max_tokens: 1,
          messages: [{ role: "user", content: "Reply OK." }],
        }),
        signal: requestSignal,
      });
      await response.body?.cancel().catch(() => {});
      if (!response.ok) {
        throw new Error(`Ollama warm-up returned HTTP ${response.status}.`);
      }
    },
  };
}

/**
 * Validates that the pinned local model is installed in `tags` with an
 * unambiguous SHA-256 digest matching `expectedModelDigest` when supplied.
 *
 * @param tags Parsed `/api/tags` model records.
 * @param options Optional expected model digest pin.
 * @returns Verified normalized `modelDigest`.
 */
export function getInstalledPinnedModelFromTags(
  tags: readonly OllamaModelRecord[],
  options: Readonly<{ expectedModelDigest?: string }> = {},
): { modelDigest: string } {
  const matches = tags.filter((item) => {
    return _matchesPinnedModel(item.name);
  });
  if (matches.length === 0) {
    throw new Error(
      `Pinned local model ${PINNED_MODEL_ID} is not installed in Ollama /api/tags.`,
    );
  }
  const normalizedDigests = matches.map((entry) => {
    if (entry.digest === undefined) {
      throw new Error(
        `Pinned local model ${PINNED_MODEL_ID} digest missing from Ollama /api/tags.`,
      );
    }
    return _normalizeModelDigest(entry.digest);
  });
  const uniqueDigests = [...new Set(normalizedDigests)];
  if (uniqueDigests.length !== 1 || uniqueDigests[0] === undefined) {
    throw new Error(
      `Conflicting digests for pinned local model ${PINNED_MODEL_ID} in Ollama /api/tags.`,
    );
  }
  const expectedDigest =
    options.expectedModelDigest === undefined
      ? undefined
      : _normalizeModelDigest(options.expectedModelDigest);
  if (expectedDigest !== undefined && uniqueDigests[0] !== expectedDigest) {
    throw new Error(
      `Ollama /api/tags model digest mismatch: expected ${expectedDigest}, got ${uniqueDigests[0]}.`,
    );
  }
  return { modelDigest: uniqueDigests[0] };
}

/**
 * Validates a loaded pinned model entry in `/api/ps`, returning `undefined`
 * only when unloaded and throwing on any digest or active context drift.
 *
 * @param running Parsed `/api/ps` model records.
 * @param options Expected digest and active context length pins.
 * @returns Verified `LoadedModelMetadata`, or `undefined` when unloaded.
 */
export function getLoadedPinnedModelFromRunning(
  running: readonly OllamaModelRecord[],
  options: Readonly<{
    expectedModelDigest: string;
    expectedActiveContext: number;
  }>,
): LoadedModelMetadata | undefined {
  const matches = running.filter((item) => {
    return _matchesPinnedModel(item.name);
  });
  if (matches.length === 0) {
    return undefined;
  }
  const expectedDigest = _normalizeModelDigest(options.expectedModelDigest);
  matches.forEach((entry) => {
    if (entry.digest === undefined) {
      throw new Error(
        `Loaded pinned model ${PINNED_MODEL_ID} digest missing from Ollama /api/ps.`,
      );
    }
    const loadedDigest = _normalizeModelDigest(entry.digest);
    if (loadedDigest !== expectedDigest) {
      throw new Error(
        `Ollama /api/ps model digest mismatch: expected ${expectedDigest}, got ${loadedDigest}.`,
      );
    }
    if (entry.contextLength !== options.expectedActiveContext) {
      throw new Error(
        `Ollama /api/ps active context mismatch: expected ${options.expectedActiveContext}, got ${String(entry.contextLength)}.`,
      );
    }
  });
  return {
    modelDigest: expectedDigest,
    activeContext: options.expectedActiveContext,
  };
}

/**
 * Observes the installed pinned model digest from `/api/tags` and, when loaded
 * in `/api/ps`, its active `context_length`.
 *
 * @param upstream Local Ollama origin URL.
 * @returns Normalized `modelDigest` and optional loaded `activeContext`.
 */
export async function observeInstalledModelMetadata(
  upstream: URL = DEFAULT_UPSTREAM,
): Promise<InstalledModelMetadata> {
  const client = await createPinnedOllamaClient(upstream);
  const [tags, running] = await Promise.all([
    client.listTags(),
    client.listRunning(),
  ]);
  const { modelDigest: tagDigest } = getInstalledPinnedModelFromTags(tags);
  const psMatches = running.filter((item) => {
    return _matchesPinnedModel(item.name);
  });
  const psEntry = psMatches[0];
  if (psEntry !== undefined) {
    if (psEntry.digest === undefined) {
      throw new Error(
        `Loaded pinned model ${PINNED_MODEL_ID} digest missing from Ollama /api/ps.`,
      );
    }
    const psDigest = _normalizeModelDigest(psEntry.digest);
    if (psDigest !== tagDigest) {
      throw new Error("Ollama /api/ps digest disagrees with /api/tags digest.");
    }
    if (
      psMatches.some((item) => {
        return (
          item.digest === undefined ||
          _normalizeModelDigest(item.digest) !== tagDigest ||
          item.contextLength !== psEntry.contextLength
        );
      })
    ) {
      throw new Error(
        "Conflicting loaded entries for pinned model in Ollama /api/ps.",
      );
    }
  }
  return { modelDigest: tagDigest, activeContext: psEntry?.contextLength };
}

/**
 * Observes the pinned model digest and loaded active context length from local
 * Ollama `/api/tags` and `/api/ps`.
 *
 * @param upstream Local Ollama origin URL.
 * @returns Normalized `modelDigest` and loaded `activeContext`.
 */
export async function observeLoadedModelMetadata(
  upstream: URL = DEFAULT_UPSTREAM,
): Promise<LoadedModelMetadata> {
  const installed = await observeInstalledModelMetadata(upstream);
  if (installed.activeContext === undefined) {
    throw new Error(
      `Pinned local model ${PINNED_MODEL_ID} is not loaded with active context_length in Ollama /api/ps.`,
    );
  }
  return {
    modelDigest: installed.modelDigest,
    activeContext: installed.activeContext,
  };
}

/**
 * Pre-checks installed local Ollama model digest via `/api/tags` and fails
 * early on active context mismatch only if `/api/ps` already lists the model.
 *
 * @param options Optional upstream URL and expected digest/context pins.
 * @returns Observed `InstalledModelMetadata` (allowing cold `/api/ps`).
 */
export async function assertExpectedModelPrecheck(
  options: Readonly<AssertExpectedLoadedModelOptions> = {},
): Promise<InstalledModelMetadata> {
  const expectedDigest =
    options.expectedModelDigest ?? PINNED_OLLAMA_MODEL_DIGEST;
  const expectedContext =
    options.expectedActiveContext ?? PINNED_OLLAMA_ACTIVE_CONTEXT;
  const observed = await observeInstalledModelMetadata(options.upstream);
  if (observed.modelDigest !== expectedDigest) {
    throw new Error(
      `L2 model digest mismatch: expected ${expectedDigest}, got ${observed.modelDigest}.`,
    );
  }
  if (
    observed.activeContext !== undefined &&
    observed.activeContext !== expectedContext
  ) {
    throw new Error(
      `L2 active context mismatch: expected ${expectedContext}, got ${observed.activeContext}.`,
    );
  }
  return observed;
}

/**
 * Verifies local Ollama has the exact expected model digest and active context
 * loaded after live calibration probes.
 *
 * @param options Optional upstream URL and expected digest/context pins.
 * @returns Verified `LoadedModelMetadata`.
 */
export async function assertExpectedLoadedModel(
  options: Readonly<AssertExpectedLoadedModelOptions> = {},
): Promise<LoadedModelMetadata> {
  const expectedDigest =
    options.expectedModelDigest ?? PINNED_OLLAMA_MODEL_DIGEST;
  const expectedContext =
    options.expectedActiveContext ?? PINNED_OLLAMA_ACTIVE_CONTEXT;
  const observed = await observeLoadedModelMetadata(options.upstream);
  if (observed.modelDigest !== expectedDigest) {
    throw new Error(
      `L2 model digest mismatch: expected ${expectedDigest}, got ${observed.modelDigest}.`,
    );
  }
  if (observed.activeContext !== expectedContext) {
    throw new Error(
      `L2 active context mismatch: expected ${expectedContext}, got ${observed.activeContext}.`,
    );
  }
  return observed;
}
