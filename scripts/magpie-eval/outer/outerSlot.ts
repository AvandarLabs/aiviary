import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { verifyBaseline } from "../baseline/baseline.ts";
import type { Relay } from "../relay/relay.ts";
import type { Slot } from "../schedule/schedule.ts";
import { createPinnedOllamaClient } from "../shared/ollamaClient.ts";
import {
  assertContainerIsolation,
  createDockerDriver,
  verifyWorkerAppWritable,
  WORKER_CGROUP_NAME,
} from "../supervisor/docker.ts";
import {
  ensureModelResidency,
  runSlot,
  stopSlot,
} from "../supervisor/supervisor.ts";
import type { ModelResidencyResult } from "../supervisor/supervisor.ts";
import { startOuterControlServer } from "./controlPlane.ts";
import type {
  OuterControlHandle,
  OuterControlOptions,
} from "./controlPlane.ts";
import { getExpectedImageDigestFromManifest } from "./outerManifest.ts";
import type { RunOuterOptions } from "./outerTypes.ts";

const execFileAsync = promisify(execFile);

/** Inputs for binding one verified outer slot to its parent control server. */
export type CreateSlotOuterControlOptions = {
  runOptions: Readonly<RunOuterOptions>;
  slot: Readonly<Slot>;
  repoRoot: string;
  outerDir: string;
  relayPort: number;
  relayToken: string;
  instructionBytes: Buffer;
  expectedStrippedSha256: string;
};

type OuterPreSetupState = {
  residency?: ModelResidencyResult;
  baselineVerified: boolean;
};

/** Default installer invoking `evals/magpie/outer/replay.py`. */
function _createDefaultReplayInstaller(
  outerDir: string,
): (containerId: string, bundleDir: string) => Promise<void> {
  const replayScript = join(outerDir, "replay.py");
  return async (containerId, bundleDir) => {
    await execFileAsync("python3", [
      "-B",
      replayScript,
      "install-container",
      "--stop-confirmed",
      "--container-id",
      containerId,
      "--bundle",
      bundleDir,
    ]);
  };
}

/** Runs baseline, isolation, cgroup, and warm-up checks BEFORE timed run. */
function _createPreEntryOuterSetup(
  options: Readonly<CreateSlotOuterControlOptions>,
  preSetup: OuterPreSetupState,
): (containerId: string) => Promise<void> {
  const slotOptions = options.runOptions.slotOptions;
  const expectedImageDigest =
    slotOptions?.expectedImageDigest ??
    getExpectedImageDigestFromManifest(options.runOptions.taskImage);
  return async (containerId) => {
    if (slotOptions?.skipBaselineVerify !== true) {
      await verifyBaseline(options.repoRoot);
      preSetup.baselineVerified = true;
    }
    const driver = slotOptions?.driver ?? createDockerDriver();
    const inspection = await driver.inspectContainer(containerId);
    assertContainerIsolation(inspection, expectedImageDigest, {
      profile: slotOptions?.isolationProfile ?? "harbor-main",
    });
    await driver.verifyWorkerCgroup(
      containerId,
      slotOptions?.cgroupName ?? WORKER_CGROUP_NAME,
    );
    const ollamaClient =
      slotOptions?.ollamaClient ??
      (await createPinnedOllamaClient(slotOptions?.upstream));
    preSetup.residency = await ensureModelResidency({
      client: ollamaClient,
      previouslyWarm: slotOptions?.previouslyWarm ?? false,
      expectedModelDigest: slotOptions?.expectedModelDigest,
      expectedActiveContext: slotOptions?.expectedActiveContext,
    });
  };
}

/** Creates the default `runSlot` executor bound to live authenticated relay. */
function _createDefaultOuterSlotExecutor(
  options: Readonly<CreateSlotOuterControlOptions>,
  relayRef: { active?: Readonly<Relay>; revoked: boolean },
  preSetup: Readonly<OuterPreSetupState>,
): OuterControlOptions["executeSlot"] {
  const slotOptions = options.runOptions.slotOptions;
  const expectedImageDigest =
    slotOptions?.expectedImageDigest ??
    getExpectedImageDigestFromManifest(options.runOptions.taskImage);
  return async (context) => {
    const result = await runSlot({
      ...slotOptions,
      slot: options.slot,
      containerId: context.containerId,
      input: context.input,
      startNs: context.startNs,
      deadlineNs: context.deadlineNs,
      signal: context.signal,
      repoRoot: options.repoRoot,
      skipBaselineVerify:
        slotOptions?.skipBaselineVerify === true || preSetup.baselineVerified,
      previouslyWarm:
        preSetup.residency !== undefined || slotOptions?.previouslyWarm,
      expectedImageDigest,
      relayListenHost: slotOptions?.relayListenHost ?? "0.0.0.0",
      relayListenPort: slotOptions?.relayListenPort ?? options.relayPort,
      relayAuthToken: slotOptions?.relayAuthToken ?? options.relayToken,
      isolationProfile: slotOptions?.isolationProfile ?? "harbor-main",
      onRelayReady: (relay) => {
        relayRef.active = relay;
        if (relayRef.revoked) {
          relay.cutDelivery();
        }
        slotOptions?.onRelayReady?.(relay);
      },
    });
    if (preSetup.residency?.reloaded === true && !result.reloaded) {
      return { ...result, warmState: "reloaded", reloaded: true };
    }
    return result;
  };
}

/** Builds default cancel, preflight, and relay-revoke callbacks for a slot. */
function _buildOuterControlCallbacks(
  runOptions: Readonly<RunOuterOptions>,
  relayRef: { active?: Readonly<Relay>; revoked: boolean },
): Pick<
  OuterControlOptions,
  "cancelSlot" | "revokeRelay" | "verifyWorkerAppWritable"
> {
  const useLiveAppPreflight =
    runOptions.verifyWorkerAppWritable === undefined &&
    runOptions.executeSlot === undefined &&
    runOptions.slotOptions?.driver === undefined;
  return {
    cancelSlot:
      runOptions.cancelSlot ??
      ((containerId) => {
        return stopSlot(containerId, {
          driver: runOptions.slotOptions?.driver,
        });
      }),
    revokeRelay: () => {
      relayRef.revoked = true;
      runOptions.revokeRelay?.();
      relayRef.active?.cutDelivery();
    },
    verifyWorkerAppWritable:
      runOptions.verifyWorkerAppWritable ??
      (useLiveAppPreflight ? verifyWorkerAppWritable : undefined),
  };
}

/** Creates the parent control server bound to one verified outer slot. */
export function createSlotOuterControl(
  options: Readonly<CreateSlotOuterControlOptions>,
): Promise<OuterControlHandle> {
  const { runOptions } = options;
  const relayRef: { active?: Readonly<Relay>; revoked: boolean } = {
    revoked: false,
  };
  const preSetup: OuterPreSetupState = { baselineVerified: false };
  const callbacks = _buildOuterControlCallbacks(runOptions, relayRef);
  return startOuterControlServer({
    slot: options.slot,
    instructionBytes: options.instructionBytes,
    expectedStrippedSha256: options.expectedStrippedSha256,
    verifierReplayBundleDir: runOptions.verifierReplayBundleDir,
    clock: runOptions.slotOptions?.clock,
    parentSignal: runOptions.signal ?? runOptions.slotOptions?.signal,
    prepareSlotBeforeRun:
      runOptions.executeSlot === undefined
        ? _createPreEntryOuterSetup(options, preSetup)
        : undefined,
    executeSlot:
      runOptions.executeSlot ??
      _createDefaultOuterSlotExecutor(options, relayRef, preSetup),
    ...callbacks,
    installVerifierReplay:
      runOptions.installVerifierReplay ??
      _createDefaultReplayInstaller(options.outerDir),
  });
}
