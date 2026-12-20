import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BARE_PI_LOCKED_MODEL } from "../barePi/barePi.ts";
import { verifyBaseline } from "../baseline/baseline.ts";
import {
  createPinnedOllamaClient,
  getInstalledPinnedModelFromTags,
  getLoadedPinnedModelFromRunning,
  PINNED_OLLAMA_ACTIVE_CONTEXT,
  PINNED_OLLAMA_MODEL_DIGEST,
} from "../shared/ollamaClient.ts";
import { assertContainerIsolation } from "./docker.ts";
import type { SupervisorDockerDriver } from "./docker.ts";
import type {
  EnsureModelResidencyOptions,
  ModelResidencyResult,
  RunSlotOptions,
} from "./supervisorTypes.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");
const PINNED_MODEL_ID = BARE_PI_LOCKED_MODEL.id;

/**
 * Verifies local model availability, exact pinned digest, and active context
 * length (`131072`) outside slot timing. Warms once before scoring and rewarms
 * only if residency was lost, re-verifying digest and active context after
 * warm-up without flushing caches or evicting other models.
 *
 * @param options Local Ollama client, prior warm state, and digest/context
 *   pins.
 * @returns Resulting `warmState`, `reloaded`, `modelDigest`, `activeContext`.
 */
export async function ensureModelResidency(
  options: Readonly<EnsureModelResidencyOptions>,
): Promise<ModelResidencyResult> {
  const expectedModelDigest =
    options.expectedModelDigest ?? PINNED_OLLAMA_MODEL_DIGEST;
  const expectedActiveContext =
    options.expectedActiveContext ?? PINNED_OLLAMA_ACTIVE_CONTEXT;
  getInstalledPinnedModelFromTags(await options.client.listTags(), {
    expectedModelDigest,
  });
  const loadedBefore = getLoadedPinnedModelFromRunning(
    await options.client.listRunning(),
    { expectedModelDigest, expectedActiveContext },
  );
  if (loadedBefore !== undefined) {
    return {
      warmState: "warm",
      reloaded: false,
      modelDigest: loadedBefore.modelDigest,
      activeContext: loadedBefore.activeContext,
    };
  }
  await options.client.warmModel();
  getInstalledPinnedModelFromTags(await options.client.listTags(), {
    expectedModelDigest,
  });
  const loadedAfter = getLoadedPinnedModelFromRunning(
    await options.client.listRunning(),
    { expectedModelDigest, expectedActiveContext },
  );
  if (loadedAfter === undefined) {
    throw new Error(
      `Pinned local model ${PINNED_MODEL_ID} failed residency verification after warm-up.`,
    );
  }
  return {
    warmState: options.previouslyWarm ? "reloaded" : "warm",
    reloaded: options.previouslyWarm,
    modelDigest: loadedAfter.modelDigest,
    activeContext: loadedAfter.activeContext,
  };
}

/** Returns true iff an optional `AbortSignal` has fired across awaits. */
function _isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true;
}

/** Verifies baseline pins, container isolation, cgroup, and residency. */
export async function preflightSlot(options: {
  runOptions: Readonly<RunSlotOptions>;
  driver: Readonly<SupervisorDockerDriver>;
  upstream: URL;
  cgroupName: string;
}): Promise<ModelResidencyResult | undefined> {
  const { runOptions, driver, upstream, cgroupName } = options;
  if (_isAborted(runOptions.signal)) {
    return undefined;
  }
  if (runOptions.skipBaselineVerify !== true) {
    await verifyBaseline(runOptions.repoRoot ?? DEFAULT_REPO_ROOT);
  }
  if (_isAborted(runOptions.signal)) {
    return undefined;
  }
  const inspection = await driver.inspectContainer(runOptions.containerId);
  if (_isAborted(runOptions.signal)) {
    return undefined;
  }
  const profile =
    runOptions.isolationProfile ??
    (runOptions.slot.tier === "outer" ? "harbor-main" : "inner");
  assertContainerIsolation(inspection, runOptions.expectedImageDigest, {
    profile,
  });
  await driver.verifyWorkerCgroup(runOptions.containerId, cgroupName);
  if (_isAborted(runOptions.signal)) {
    return undefined;
  }
  const ollamaClient =
    runOptions.ollamaClient ?? (await createPinnedOllamaClient(upstream));
  if (_isAborted(runOptions.signal)) {
    return undefined;
  }
  const residency = await ensureModelResidency({
    client: ollamaClient,
    previouslyWarm: runOptions.previouslyWarm ?? false,
    expectedModelDigest: runOptions.expectedModelDigest,
    expectedActiveContext: runOptions.expectedActiveContext,
  });
  return _isAborted(runOptions.signal) ? undefined : residency;
}
