import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { startRelay } from "../relay/relay.ts";
import {
  createDockerMountTempDir,
  getDockerComposePluginPathFromEnv,
  getDockerHostFromEnv,
} from "../supervisor/docker.ts";
import {
  prepareProfileCompose,
  startL1ProfileContainer,
  teardownL1ProfileCompose,
} from "./l1Compose.ts";
import {
  defaultVerifyStartedContainer,
  startL1ProbeHostServers,
} from "./l1Docker.ts";
import {
  assertMinimalRuntimeWorkspaceInventory,
  buildRequiredL1IsolationProfiles,
} from "./l1Inventory.ts";
import {
  type L1ComposeExec,
  type L1IsolationControlResult,
  type L1IsolationProfileSpec,
  type L1ProfileProbeContext,
  type L1UnconfirmedCleanup,
  type RunLiveIsolationControlsOptions,
} from "./l1Types.ts";

export {
  buildOuterL1ComposeOverrideYaml,
  getScoredOuterHarborHostMountsFromOptions,
} from "./l1Compose.ts";
export {
  assertContainerIsolationProbeResult,
  assertMinimalRuntimeWorkspaceInventory,
  assertObservedWrapperEnvMatches,
  buildContainerIsolationProbeScript,
  buildRequiredL1IsolationProfiles,
} from "./l1Inventory.ts";
export {
  CONTAINER_ISOLATION_PROBE_RESULT_SCHEMA,
  L1_CLEANUP_RECOVERY_FILENAME,
  REQUIRED_RUNTIME_WORKSPACE_FILES,
} from "./l1Types.ts";
export type {
  AssertObservedWrapperEnvOptions,
  ContainerIsolationProbeResult,
  L1ComposeExec,
  L1IsolationControlResult,
  L1IsolationProfileSpec,
  L1ProfileProbeContext,
  L1UnconfirmedCleanup,
  L1VerifyStartedContainerInput,
  OuterL1HostMount,
  OuterTaskId,
  RunLiveIsolationControlsOptions,
} from "./l1Types.ts";

const execFileAsync = promisify(execFile);
const TAR_MAX_BUFFER_BYTES = 32 * 1024 * 1024;

/** Verifies `runtime/workspace.tar.gz` members against minimal inventory. */
async function _verifyWorkspaceArchiveInventory(
  archivePath: string,
): Promise<void> {
  const { stdout } = await execFileAsync("tar", ["-tzf", archivePath], {
    maxBuffer: TAR_MAX_BUFFER_BYTES,
  });
  const members = stdout.split("\n").filter((line) => {
    return line !== "";
  });
  assertMinimalRuntimeWorkspaceInventory(members);
}

/** Runs live Compose startup, isolation check, arm probes, and teardown. */
async function _runDefaultLiveProfileProbe(
  profile: Readonly<L1IsolationProfileSpec>,
  context: Readonly<L1ProfileProbeContext>,
): Promise<void> {
  const profileDir = join(
    context.workRoot,
    profile.profileId.replaceAll(":", "-"),
  );
  await mkdir(profileDir, { recursive: true, mode: 0o755 });
  const prepared = await prepareProfileCompose(profile, context, profileDir);
  const execDocker: L1ComposeExec =
    context.execDocker ??
    ((argv, env) => {
      return execFileAsync("docker", [...argv], { env });
    });
  const verifyContainer =
    context.verifyStartedContainer ?? defaultVerifyStartedContainer;
  let containerId: string | undefined;
  let probeError: unknown;
  let hasProbeError = false;
  try {
    containerId = await startL1ProfileContainer(profile, prepared, execDocker);
    await verifyContainer({
      containerId,
      profile,
      context,
      env: prepared.env,
    });
  } catch (error: unknown) {
    probeError = error;
    hasProbeError = true;
  }
  await teardownL1ProfileCompose({
    profile,
    prepared,
    profileDir,
    containerId,
    context,
    execDocker,
  });
  if (hasProbeError) {
    throw probeError;
  }
}

/** Loads Docker host and Compose plugin settings for live L1 probing. */
async function _loadL1DockerTools(
  controls: Readonly<RunLiveIsolationControlsOptions>,
): Promise<{ dockerHost?: string; dockerComposePluginPath?: string }> {
  const isLive =
    controls.runProfileProbe === undefined && controls.execDocker === undefined;
  const hostPromise =
    controls.dockerHost !== undefined
      ? getDockerHostFromEnv({ explicit: controls.dockerHost })
      : isLive
        ? getDockerHostFromEnv()
        : Promise.resolve(undefined);
  const pluginPromise =
    controls.dockerComposePluginPath !== undefined
      ? getDockerComposePluginPathFromEnv({
          explicit: controls.dockerComposePluginPath,
        })
      : isLive
        ? getDockerComposePluginPathFromEnv()
        : Promise.resolve(undefined);
  const [dockerHost, dockerComposePluginPath] = await Promise.all([
    hostPromise,
    pluginPromise,
  ]);
  return { dockerHost, dockerComposePluginPath };
}

/** Extracts the staged minimal workspace and verifies all four L1 profiles. */
async function _executeAllL1Profiles(options: {
  controls: Readonly<RunLiveIsolationControlsOptions>;
  workRoot: string;
  stagedWsDir: string;
  relayPort: number;
  relayToken: string;
  otherHostPort: number;
  onUnconfirmedCleanup: (info: Readonly<L1UnconfirmedCleanup>) => void;
}): Promise<void> {
  const { controls } = options;
  await _verifyWorkspaceArchiveInventory(controls.workspaceArchivePath);
  await mkdir(options.stagedWsDir, { mode: 0o755 });
  await execFileAsync("tar", [
    "-xzf",
    controls.workspaceArchivePath,
    "-C",
    options.stagedWsDir,
  ]);
  await chmod(options.stagedWsDir, 0o755);
  const tools = await _loadL1DockerTools(controls);
  const probeContext: L1ProfileProbeContext = {
    workRoot: options.workRoot,
    stagedWsDir: options.stagedWsDir,
    stagedBinDir: join(controls.inputsDir, "runtime", "bin"),
    supervisorImageId: controls.supervisorImageId,
    repoRoot: controls.repoRoot,
    relayPort: options.relayPort,
    relayToken: options.relayToken,
    otherHostPort: options.otherHostPort,
    execDocker: controls.execDocker,
    verifyStartedContainer: controls.verifyStartedContainer,
    onUnconfirmedCleanup: options.onUnconfirmedCleanup,
    ...tools,
  };
  const profiles = buildRequiredL1IsolationProfiles({
    innerImageId: controls.innerImageId,
    outerTaskImages: controls.outerTaskImages,
  });
  const runProbe = controls.runProfileProbe ?? _runDefaultLiveProfileProbe;
  for (const profile of profiles) {
    await runProbe(profile, probeContext);
  }
}

/**
 * Runs live L1 isolation, wrapper startup env sterility, and relay-only
 * reachability/denial controls against the staged runtime archive across ALL
 * distinct scored profiles (inner Compose stack and all three outer task
 * images with Harbor's resolved scored mount config) for both `bare-pi` and
 * `magpie-legacy`. Fails closed and retains project identity and override
 * scratch when Compose teardown fails to confirm.
 *
 * @param options Staged inputs dir, archive path, pinned image IDs, repo root.
 * @returns `{ ok: true }` when all profiles pass, else failure verdict.
 */
export async function runLiveIsolationAndEnvControls(
  options: Readonly<RunLiveIsolationControlsOptions>,
): Promise<L1IsolationControlResult> {
  const workRoot = await createDockerMountTempDir("magpie-l1-iso-", {
    baseDir: options.workRootBaseDir,
  });
  const servers = await startL1ProbeHostServers();
  const relayToken = randomBytes(24).toString("hex");
  const relay = await startRelay({
    upstream: servers.upstreamUrl,
    arm: "bare-pi",
    listenHost: "0.0.0.0",
    listenPort: 0,
    authToken: relayToken,
    root: options.repoRoot,
    begin: () => {},
    observe: () => {},
  });
  let unconfirmedCleanup: L1UnconfirmedCleanup | undefined;
  try {
    await _executeAllL1Profiles({
      controls: options,
      workRoot,
      stagedWsDir: join(workRoot, "workspace"),
      relayPort: Number(relay.url?.port ?? 0),
      relayToken,
      otherHostPort: servers.otherHostPort,
      onUnconfirmedCleanup: (info) => {
        unconfirmedCleanup = { ...info };
      },
    });
    return { ok: true };
  } catch {
    if (unconfirmedCleanup !== undefined) {
      return { ok: false, reason: "stop_unconfirmed", unconfirmedCleanup };
    }
    return { ok: false, reason: "staging_failed" };
  } finally {
    await Promise.allSettled([relay.close(), servers.close()]);
    if (unconfirmedCleanup === undefined) {
      await rm(workRoot, { recursive: true, force: true }).catch(() => {});
    }
  }
}
