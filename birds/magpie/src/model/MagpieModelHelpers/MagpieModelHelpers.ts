import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { BirdModelReadiness } from "@avandar/aiviary-core";
import type { Dispatcher } from "undici";
import {
  createDirectDispatcher,
  createOllama,
} from "../../runtime/ollama/ollama.ts";
import type {
  CreateDeadlineSignal,
  OllamaDeadlines,
} from "../../runtime/ollama/ollama.ts";
import { ensureReady } from "../../runtime/readiness/readiness.ts";
import { MAGPIE_MODEL } from "../prescription/prescription.ts";

export { MAGPIE_MODEL };

/** Injectable runtime dependencies for parent preflight in `checkMagpieModel`. */
export type CheckMagpieModelDependencies = {
  /** Millisecond wall-clock reader (defaults to `Date.now`). */
  now?: () => number;
  /** Local available memory reader in bytes (defaults to `process.availableMemory`). */
  availableMemory?: () => number | undefined;
  /** Optional progress callback invoked before a cold load begins. */
  onProgress?: (message: string) => void;
  /** Optional warning callback forwarded to readiness verification. */
  onWarning?: (message: string) => void;
  /** Direct Undici dispatcher factory (defaults to `createDirectDispatcher`). */
  createDispatcher?: () => Dispatcher;
  /** Optional per-operation deadline overrides. */
  deadlines?: Readonly<Partial<OllamaDeadlines>>;
  /** Optional deadline signal factory for deterministic timeout tests. */
  createDeadlineSignal?: CreateDeadlineSignal;
  /** Optional caller abort signal propagated through preflight. */
  signal?: AbortSignal;
};

/**
 * Writes Magpie's fixed Ollama-only `models.json` exclusively into a fresh
 * private agent directory without reading or merging persistent registries.
 *
 * @param agentDir Fresh private pi agent directory for this launch.
 */
export async function writeMagpieModelsConfig(agentDir: string): Promise<void> {
  await mkdir(agentDir, { recursive: true, mode: 0o700 });
  const config = {
    providers: {
      [MAGPIE_MODEL.provider]: {
        baseUrl: MAGPIE_MODEL.baseUrl,
        api: MAGPIE_MODEL.api,
        apiKey: MAGPIE_MODEL.apiKey,
        models: [
          {
            id: MAGPIE_MODEL.id,
            name: MAGPIE_MODEL.id,
            input: [MAGPIE_MODEL.input],
            contextWindow: MAGPIE_MODEL.contextWindow,
            maxTokens: MAGPIE_MODEL.maxTokens,
            compat: { maxTokensField: MAGPIE_MODEL.maxTokensField },
          },
        ],
      },
    },
  };
  await writeFile(
    join(agentDir, "models.json"),
    `${JSON.stringify(config, null, 2)}\n`,
    { flag: "wx", mode: 0o600 },
  );
}

/**
 * Verifies local Ollama readiness for Magpie's prescribed model at parent
 * launch, admitting safe cold loads and proving final residency before spawn.
 *
 * Always closes its direct Undici dispatcher in `finally`, including on
 * readiness failures or caller aborts.
 *
 * @param fetcher Fetch implementation, defaulting to global `fetch`.
 * @param dependencies Optional clock, memory, output, and transport overrides.
 * @returns `{ available: true }` only after final proof, or actionable failure.
 */
export async function checkMagpieModel(
  fetcher: typeof fetch = fetch,
  dependencies: Readonly<CheckMagpieModelDependencies> = {},
): Promise<BirdModelReadiness> {
  const dispatcher = (
    dependencies.createDispatcher ?? createDirectDispatcher
  )();
  try {
    const ollama = createOllama({
      fetcher,
      dispatcher,
      deadlines: dependencies.deadlines,
      createDeadlineSignal: dependencies.createDeadlineSignal,
    });
    const result = await ensureReady({
      phase: "launch",
      signal: dependencies.signal,
      dependencies: {
        ollama,
        now: dependencies.now ?? Date.now,
        availableMemory:
          dependencies.availableMemory ??
          (() => {
            return process.availableMemory();
          }),
        onProgress: dependencies.onProgress,
        onWarning: dependencies.onWarning,
      },
    });
    return result.ok ? { available: true } : result.failure;
  } finally {
    await dispatcher.close();
  }
}
