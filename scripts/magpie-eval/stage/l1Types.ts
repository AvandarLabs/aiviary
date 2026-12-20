import { z } from "zod";
import { BARE_PI_LOCKED_MODEL } from "../barePi/barePi.ts";
import type { Arm } from "../barePi/barePi.ts";
import { OUTER_TASK_IDS } from "../schedule/schedule.ts";
import type { ContainerIsolationProfile } from "../supervisor/docker.ts";

/** Pinned model identifier enforced across L1 relay probe checks. */
export const PINNED_MODEL_ID = BARE_PI_LOCKED_MODEL.id;

/** Allowed model tags accepted from the mock relay `/api/tags` endpoint. */
export const ALLOWED_MODEL_TAGS = new Set([
  PINNED_MODEL_ID,
  `${PINNED_MODEL_ID}:latest`,
]);

/** Explicit required files in the minimal container runtime workspace. */
export const REQUIRED_RUNTIME_WORKSPACE_FILES = [
  "package.json",
  "packages/core/package.json",
  "packages/core/extensions/branding.ts",
  "packages/core/src/index.ts",
  "packages/core/src/pinnedPi/integrity.json",
  "birds/magpie-legacy/package.json",
  "birds/magpie-legacy/SYSTEM.md",
  "birds/magpie-legacy/extensions/magpieModelLock.ts",
  "birds/magpie-legacy/vendor/LICENSE",
  "birds/magpie-legacy/vendor/read-dir-redirect.ts",
  "birds/magpie-legacy/vendor/repetition-loop-abort.ts",
  "birds/magpie-legacy/src/main.ts",
  "scripts/magpie-eval/barePi/main.ts",
  "scripts/magpie-eval/barePi/barePi.ts",
  "scripts/magpie-eval/relay/forwarder.ts",
  "scripts/magpie-eval/relay/headers.ts",
] as const;

/** Strict Zod schema for JSON emitted by the in-container L1 probe. */
export const CONTAINER_ISOLATION_PROBE_RESULT_SCHEMA = z.strictObject({
  uid: z.number().int(),
  gid: z.number().int(),
  env: z.record(z.string(), z.string()),
  missingAllowedPaths: z.array(z.string()),
  forbiddenReadablePaths: z.array(z.string()),
  testFilesFound: z.array(z.string()),
  appWritable: z.boolean(),
  workspaceWritable: z.boolean(),
  binWritable: z.boolean(),
  relayTagsStatus: z.number().int(),
  relayTagsModels: z.array(z.string()),
  relayDisallowedRouteDenied: z.boolean(),
  directOllamaDenied: z.boolean(),
  internetDenied: z.boolean(),
  otherHostPortDenied: z.boolean(),
});

/** Validated in-container isolation and environment probe result. */
export type ContainerIsolationProbeResult = z.infer<
  typeof CONTAINER_ISOLATION_PROBE_RESULT_SCHEMA
>;

/** Union of allowlisted pinned outer Terminal-Bench task identifiers. */
export type OuterTaskId = (typeof OUTER_TASK_IDS)[number];

/** Distinct scored task image and mount profile verified during L1 controls. */
export type L1IsolationProfileSpec = {
  profileId: "inner" | `outer:${OuterTaskId}`;
  kind: "inner" | "outer";
  taskImageId: string;
  isolationProfile: ContainerIsolationProfile;
  extraMounts: readonly string[];
};

/** Resolved host bind mount matching Harbor's scored environment config. */
export type OuterL1HostMount = {
  source: string;
  target: string;
  readOnly?: boolean;
};

/** Injectable Docker/Compose executor for L1 profile probes. */
export type L1ComposeExec = (
  argv: readonly string[],
  env: Readonly<Record<string, string>>,
) => Promise<{ stdout: string; stderr: string }>;

/** Recovery filename retained under `recoveryDir` on L1 teardown failure. */
export const L1_CLEANUP_RECOVERY_FILENAME = "cleanup-recovery.json" as const;

/** Retained Compose identity persisted when L1 teardown fails to confirm. */
export type L1UnconfirmedCleanup = {
  profileId: L1IsolationProfileSpec["profileId"];
  projectName: string;
  containerId?: string;
  recoveryDir: string;
  overridePath: string;
  baseComposePath: string;
};

/** Outcome of `runLiveIsolationAndEnvControls`. */
export type L1IsolationControlResult =
  | { ok: true }
  | {
      ok: false;
      reason: "staging_failed" | "stop_unconfirmed";
      unconfirmedCleanup?: L1UnconfirmedCleanup;
    };

/** Input supplied to an injected live-container verification hook. */
export type L1VerifyStartedContainerInput = {
  containerId: string;
  profile: Readonly<L1IsolationProfileSpec>;
  context: Readonly<L1ProfileProbeContext>;
  env: Readonly<Record<string, string>>;
};

/** Runtime context supplied to one L1 isolation profile probe execution. */
export type L1ProfileProbeContext = {
  workRoot: string;
  stagedWsDir: string;
  stagedBinDir: string;
  supervisorImageId: string;
  repoRoot: string;
  relayPort: number;
  relayToken: string;
  otherHostPort: number;
  dockerHost?: string;
  dockerComposePluginPath?: string;
  execDocker?: L1ComposeExec;
  verifyStartedContainer?: (
    input: Readonly<L1VerifyStartedContainerInput>,
  ) => Promise<void>;
  onUnconfirmedCleanup?: (info: Readonly<L1UnconfirmedCleanup>) => void;
};

/** Options for asserting observed wrapper startup env matches sterile pins. */
export type AssertObservedWrapperEnvOptions = {
  arm: Arm;
  observedEnv: Readonly<Record<string, string>>;
  expectedEnv?: Readonly<Record<string, string>>;
};

/** Options for running live L1 isolation, env sterility, and denials. */
export type RunLiveIsolationControlsOptions = {
  inputsDir: string;
  workspaceArchivePath: string;
  innerImageId: string;
  outerTaskImages: Readonly<Record<OuterTaskId, string>>;
  supervisorImageId: string;
  repoRoot: string;
  dockerHost?: string;
  dockerComposePluginPath?: string;
  workRootBaseDir?: string;
  execDocker?: L1ComposeExec;
  verifyStartedContainer?: (
    input: Readonly<L1VerifyStartedContainerInput>,
  ) => Promise<void>;
  runProfileProbe?: (
    profile: Readonly<L1IsolationProfileSpec>,
    context: Readonly<L1ProfileProbeContext>,
  ) => Promise<void>;
};
