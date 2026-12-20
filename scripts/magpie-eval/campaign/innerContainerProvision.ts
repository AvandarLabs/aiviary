import { randomBytes } from "node:crypto";
import { chmod, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { EVAL_CWD, EVAL_NODE_PATH } from "../barePi/barePi.ts";
import {
  linkDockerComposePlugin,
  loadRuntimeCompose,
  getDockerComposePluginPathFromEnv,
  getDockerHostFromEnv,
  WORKER_UID_GID,
} from "../supervisor/docker.ts";
import {
  buildInnerComposeEnv,
  buildInnerComposeOverrideYaml,
  buildInnerFixtureSyncPayload,
  CONTAINER_POPULATE_FIXTURE_SCRIPT,
  defaultExecInnerCommand,
  holdEphemeralPort,
  isSignalAborted,
} from "./innerContainerCommand.ts";
import { startInnerComposeServices } from "./innerContainerProbes.ts";
import type {
  AssembleInnerComposeContextOptions,
  ComposeArgsAndEnvOptions,
  CreateInnerCleanupOptions,
  InnerComposeSetupContext,
  InnerContainerExecRunner,
  ProvisionedInnerContainer,
  ProvisionInnerContainerOptions,
} from "./innerContainerTypes.ts";

/** Loads host Docker socket and Compose CLI plugin for live stacks. */
async function _loadInnerHostDockerTools(
  options: Readonly<ProvisionInnerContainerOptions>,
): Promise<{ dockerHost?: string; composePluginPath?: string }> {
  const isLive = options.execCommand === undefined;
  const [dockerHost, composePluginPath] = await Promise.all([
    options.dockerHost !== undefined
      ? getDockerHostFromEnv({ explicit: options.dockerHost })
      : isLive
        ? getDockerHostFromEnv()
        : Promise.resolve(undefined),
    options.dockerComposePluginPath !== undefined
      ? getDockerComposePluginPathFromEnv({
          explicit: options.dockerComposePluginPath,
        })
      : isLive
        ? getDockerComposePluginPathFromEnv()
        : Promise.resolve(undefined),
  ]);
  return { dockerHost, composePluginPath };
}

/** Writes private `composeHome` and override YAML under `workRoot`. */
async function _prepareInnerComposeFiles(options: {
  workRoot: string;
  composePluginPath?: string;
}): Promise<{ composeHome: string; overridePath: string }> {
  const canonicalWork = await realpath(options.workRoot);
  const composeHome = join(canonicalWork, "compose-home");
  await mkdir(composeHome, { recursive: true, mode: 0o700 });
  await chmod(composeHome, 0o700);
  if (options.composePluginPath !== undefined) {
    await linkDockerComposePlugin(composeHome, options.composePluginPath);
  }
  const overridePath = join(canonicalWork, "compose-override.yaml");
  await writeFile(overridePath, buildInnerComposeOverrideYaml(), {
    flag: "wx",
    mode: 0o600,
  });
  return { composeHome, overridePath };
}

/** Creates an idempotent shared-promise Compose teardown callback. */
function _createInnerCleanup(
  options: Readonly<CreateInnerCleanupOptions>,
): () => Promise<void> {
  let cleanupPromise: Promise<void> | undefined;
  return () => {
    if (cleanupPromise === undefined) {
      cleanupPromise = (async () => {
        await options.execCommand({
          command: "docker",
          argv: [...options.composeBaseArgs, "down", "-v", "--remove-orphans"],
          env: options.env,
        });
        await rm(options.composeHome, {
          recursive: true,
          force: true,
        }).catch(() => {});
      })();
    }
    return cleanupPromise;
  };
}

/** Builds the UID-10001 container fixture sync callback for `/app`. */
function _createFixtureSyncCallback(
  env: Readonly<Record<string, string>>,
  execCommand: InnerContainerExecRunner,
): ProvisionedInnerContainer["syncFixtureToContainer"] {
  return async (syncCtx) => {
    const payload = await buildInnerFixtureSyncPayload(
      syncCtx.fixture,
      syncCtx.stagedHostDir,
    );
    await execCommand({
      command: "docker",
      argv: [
        "exec",
        "-i",
        "-u",
        WORKER_UID_GID,
        syncCtx.containerId,
        EVAL_NODE_PATH,
        "-e",
        CONTAINER_POPULATE_FIXTURE_SCRIPT,
        EVAL_CWD,
      ],
      env,
      input: payload,
    });
  };
}

/** Builds Compose base args and sterile env for one inner slot stack. */
function _buildComposeInvocationArgsAndEnv(
  options: Readonly<ComposeArgsAndEnvOptions>,
): { composeBaseArgs: string[]; env: Record<string, string> } {
  const { provisionOptions } = options;
  const composePath = join(
    options.realRepo,
    "evals",
    "magpie",
    "runtime",
    "compose.yaml",
  );
  const composeBaseArgs = [
    "compose",
    "-p",
    options.projectName,
    "-f",
    composePath,
    "-f",
    options.overridePath,
  ];
  const env = buildInnerComposeEnv({
    composeHome: options.composeHome,
    taskImage: provisionOptions.campaign.digests.innerImage,
    supervisorImage: provisionOptions.campaign.digests.supervisorImage,
    stagedRuntime: join(
      provisionOptions.stagedCacheDir,
      "runtime",
      "workspace",
    ),
    stagedNode: join(provisionOptions.stagedCacheDir, "runtime", "bin"),
    arm: provisionOptions.slot.arm,
    upstreamOrigin: provisionOptions.upstream.origin,
    relayPort: options.relayPort,
    relayAuthToken: options.relayAuthToken,
    dockerHost: options.dockerHost,
    toolPath: provisionOptions.toolPath,
  });
  return { composeBaseArgs, env };
}

/** Assembles `InnerComposeSetupContext` once files and port hold exist. */
function _assembleInnerComposeContext(
  options: Readonly<AssembleInnerComposeContextOptions>,
): InnerComposeSetupContext {
  const relayAuthToken = randomBytes(24).toString("hex");
  const projectName = `magpie-inner-${randomBytes(6).toString("hex")}`;
  const { composeBaseArgs, env } = _buildComposeInvocationArgsAndEnv({
    provisionOptions: options.provisionOptions,
    realRepo: options.realRepo,
    composeHome: options.composeHome,
    overridePath: options.overridePath,
    projectName,
    relayPort: options.portHold.port,
    relayAuthToken,
    dockerHost: options.dockerHost,
  });
  return {
    realWork: options.realWork,
    relayPort: options.portHold.port,
    releasePortReservation: options.portHold.release,
    relayAuthToken,
    projectName,
    composeBaseArgs,
    env,
    cleanup: _createInnerCleanup({
      composeBaseArgs,
      env,
      composeHome: options.composeHome,
      execCommand: options.execCommand,
    }),
  };
}

/** Prepares validated Compose paths, port hold, sterile env, and cleanup. */
async function _setupInnerComposeContext(
  options: Readonly<ProvisionInnerContainerOptions>,
  execCommand: InnerContainerExecRunner,
): Promise<InnerComposeSetupContext> {
  const [tools, portHold, realRepo, realWork] = await Promise.all([
    _loadInnerHostDockerTools(options),
    holdEphemeralPort(),
    realpath(options.repoRoot),
    realpath(options.workRoot),
  ]);
  try {
    const { composeHome, overridePath } = await _prepareInnerComposeFiles({
      workRoot: realWork,
      composePluginPath: tools.composePluginPath,
    });
    return _assembleInnerComposeContext({
      provisionOptions: options,
      realRepo,
      realWork,
      composeHome,
      overridePath,
      portHold,
      dockerHost: tools.dockerHost,
      execCommand,
    });
  } catch (error: unknown) {
    await portHold.release().catch(() => {});
    throw error;
  }
}

/** Creates teardown awaiting startup before releasing port and Compose. */
function _createCoordinatedInnerCleanup(
  ctx: Readonly<InnerComposeSetupContext>,
  getStartupSettled: () => Promise<void>,
): () => Promise<void> {
  let cleanupPromise: Promise<void> | undefined;
  return () => {
    if (cleanupPromise === undefined) {
      cleanupPromise = (async () => {
        await getStartupSettled().catch(() => {});
        await ctx.releasePortReservation().catch(() => {});
        await ctx.cleanup();
      })();
    }
    return cleanupPromise;
  };
}

/** Builds the returned `ProvisionedInnerContainer` handle after startup. */
function _buildProvisionedInnerHandle(options: {
  containerId: string;
  ctx: Readonly<InnerComposeSetupContext>;
  execCommand: InnerContainerExecRunner;
  cleanup: () => Promise<void>;
}): ProvisionedInnerContainer {
  return {
    containerId: options.containerId,
    containerWorkDir: join(options.ctx.realWork, "fixture-public"),
    relayPort: options.ctx.relayPort,
    relayAuthToken: options.ctx.relayAuthToken,
    projectName: options.ctx.projectName,
    syncFixtureToContainer: _createFixtureSyncCallback(
      options.ctx.env,
      options.execCommand,
    ),
    cleanup: options.cleanup,
  };
}

/**
 * Provisions a fresh isolated inner Compose stack, awaits supervisor socket
 * and task loopback readiness, and returns the container handle and cleanup.
 *
 * @param options Slot, campaign pins, staged cache, repo root, and work root.
 * @returns Running `ProvisionedInnerContainer` handle.
 */
export async function provisionInnerContainer(
  options: Readonly<ProvisionInnerContainerOptions>,
): Promise<ProvisionedInnerContainer> {
  if (isSignalAborted(options.signal)) {
    throw new Error("Inner container provisioning aborted before start.");
  }
  await loadRuntimeCompose(options.repoRoot);
  const execCommand = options.execCommand ?? defaultExecInnerCommand;
  const ctx = await _setupInnerComposeContext(options, execCommand);
  let startupSettled: Promise<void> = Promise.resolve();
  const coordinatedCleanup = _createCoordinatedInnerCleanup(ctx, () => {
    return startupSettled;
  });
  await options.onTeardownRegistered?.(coordinatedCleanup, {
    projectName: ctx.projectName,
  });
  try {
    if (isSignalAborted(options.signal)) {
      throw new Error(
        "Inner container provisioning aborted before Compose up.",
      );
    }
    const startPromise = startInnerComposeServices({
      composeBaseArgs: ctx.composeBaseArgs,
      env: ctx.env,
      execCommand,
      signal: options.signal,
    });
    startupSettled = startPromise.then(
      () => {},
      () => {},
    );
    const containerId = await startPromise;
    await ctx.releasePortReservation();
    return _buildProvisionedInnerHandle({
      containerId,
      ctx,
      execCommand,
      cleanup: coordinatedCleanup,
    });
  } catch (error: unknown) {
    await coordinatedCleanup().catch(() => {});
    throw error;
  }
}
