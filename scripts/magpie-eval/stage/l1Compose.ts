import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import {
  buildInnerComposeEnv,
  buildInnerComposeOverrideYaml,
} from "../campaign/innerContainer.ts";
import {
  buildDefaultHostToolPath,
  buildDockerControlArgv,
  buildWorkerAppProvisionArgs,
  linkDockerComposePlugin,
} from "../supervisor/docker.ts";
import {
  L1_CLEANUP_RECOVERY_FILENAME,
  type L1ComposeExec,
  type L1IsolationProfileSpec,
  type L1ProfileProbeContext,
  type L1UnconfirmedCleanup,
  type OuterL1HostMount,
} from "./l1Types.ts";

const SCORED_OUTER_JOB_MOUNT_SCHEMA = z.strictObject({
  type: z.literal("bind").optional(),
  source: z.string().min(1),
  target: z.string().min(1),
  read_only: z.boolean().optional(),
});

const SCORED_OUTER_JOB_MOUNTS_SCHEMA = z.looseObject({
  environment: z.looseObject({
    type: z.literal("docker"),
    force_build: z.literal(false),
    mounts: z.array(SCORED_OUTER_JOB_MOUNT_SCHEMA).nullable().optional(),
    kwargs: z
      .looseObject({
        auto_mounting: z.boolean().optional(),
      })
      .optional(),
  }),
});

/** Prepared Compose invocation metadata for a single L1 profile run. */
export type PreparedComposeProfile = {
  projectName: string;
  overridePath: string;
  baseComposePath: string;
  composeBaseArgs: string[];
  env: Record<string, string>;
  serviceName: "task" | "main";
};

/**
 * Resolves the host bind mounts declared by the scored Harbor `job.yaml`
 * under pinned Harbor `0.30.0` semantics (`auto_mounting` defaults to `false`,
 * so only explicitly configured user `environment.mounts` are host-bound and
 * `/logs/{agent,verifier,artifacts}` are never shadowed by empty host dirs).
 *
 * @param jobConfigPath Path to `evals/magpie/outer/job.yaml`.
 * @returns Resolved list of scored Harbor host bind mounts (`[]` for pinned).
 */
export async function getScoredOuterHarborHostMountsFromOptions(
  jobConfigPath: string,
): Promise<OuterL1HostMount[]> {
  const raw = parseYaml(await readFile(jobConfigPath, "utf8"));
  const parsed = SCORED_OUTER_JOB_MOUNTS_SCHEMA.parse(raw);
  if (parsed.environment.kwargs?.auto_mounting === true) {
    throw new Error(
      "Scored outer Harbor job.yaml must keep auto_mounting disabled.",
    );
  }
  return (parsed.environment.mounts ?? []).map((entry) => {
    return {
      source: entry.source,
      target: entry.target,
      ...(entry.read_only !== undefined ? { readOnly: entry.read_only } : {}),
    };
  });
}

/**
 * Builds the Compose override YAML pairing `evals/magpie/outer/compose.yaml`
 * with Harbor's keepalive command and exact resolved host mounts (adding zero
 * extra bind mounts over `/logs/*` when `hostMounts` is empty).
 *
 * @param hostMounts Resolved Harbor host bind mounts (defaults to `[]`).
 * @returns Deterministic Compose override YAML string.
 */
export function buildOuterL1ComposeOverrideYaml(
  hostMounts: readonly OuterL1HostMount[] = [],
): string {
  const mountLines =
    hostMounts.length > 0
      ? [
          "    volumes:",
          ...hostMounts.flatMap((mount) => {
            return [
              "      - type: bind",
              `        source: ${JSON.stringify(mount.source)}`,
              `        target: ${JSON.stringify(mount.target)}`,
              ...(mount.readOnly === true ? ["        read_only: true"] : []),
            ];
          }),
        ]
      : [];
  return [
    "services:",
    "  main:",
    "    command:",
    '      - "sh"',
    '      - "-c"',
    '      - "sleep 180"',
    ...mountLines,
    "",
  ].join("\n");
}

/** Builds compose base args and sterile env for the inner L1 profile. */
async function _prepareInnerProfileCompose(options: {
  profile: Readonly<L1IsolationProfileSpec>;
  context: Readonly<L1ProfileProbeContext>;
  composeHome: string;
  projectName: string;
  overridePath: string;
}): Promise<PreparedComposeProfile> {
  await writeFile(options.overridePath, buildInnerComposeOverrideYaml(), {
    mode: 0o600,
  });
  const baseCompose = join(
    options.context.repoRoot,
    "evals",
    "magpie",
    "runtime",
    "compose.yaml",
  );
  return {
    projectName: options.projectName,
    overridePath: options.overridePath,
    baseComposePath: baseCompose,
    composeBaseArgs: [
      "compose",
      "-p",
      options.projectName,
      "-f",
      baseCompose,
      "-f",
      options.overridePath,
    ],
    env: buildInnerComposeEnv({
      composeHome: options.composeHome,
      taskImage: options.profile.taskImageId,
      supervisorImage: options.context.supervisorImageId,
      stagedRuntime: options.context.stagedWsDir,
      stagedNode: options.context.stagedBinDir,
      arm: "bare-pi",
      upstreamOrigin: `http://host.docker.internal:${options.context.relayPort}`,
      relayPort: options.context.relayPort,
      relayAuthToken: options.context.relayToken,
      dockerHost: options.context.dockerHost,
    }),
    serviceName: "task",
  };
}

/** Builds clean Docker Compose environment for one outer L1 profile. */
function _buildOuterProfileComposeEnv(options: {
  profile: Readonly<L1IsolationProfileSpec>;
  context: Readonly<L1ProfileProbeContext>;
  composeHome: string;
  projectName: string;
}): Record<string, string> {
  return {
    HOME: options.composeHome,
    PATH: buildDefaultHostToolPath(),
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    MAGPIE_TASK_IMAGE: options.profile.taskImageId,
    MAGPIE_SUPERVISOR_IMAGE: options.context.supervisorImageId,
    MAGPIE_STAGED_RUNTIME: options.context.stagedWsDir,
    MAGPIE_STAGED_NODE: options.context.stagedBinDir,
    MAGPIE_RELAY_PORT: String(options.context.relayPort),
    MAGPIE_RELAY_TOKEN: options.context.relayToken,
    MAGPIE_OUTER_SLOT_ID: options.projectName,
    ...(options.context.dockerHost !== undefined
      ? { DOCKER_HOST: options.context.dockerHost }
      : {}),
  };
}

/** Prepares outer Compose override matching Harbor's resolved scored mounts. */
async function _prepareOuterProfileCompose(options: {
  profile: Readonly<L1IsolationProfileSpec>;
  context: Readonly<L1ProfileProbeContext>;
  composeHome: string;
  projectName: string;
  overridePath: string;
}): Promise<PreparedComposeProfile> {
  const outerDir = join(options.context.repoRoot, "evals", "magpie", "outer");
  const hostMounts = await getScoredOuterHarborHostMountsFromOptions(
    join(outerDir, "job.yaml"),
  );
  await writeFile(
    options.overridePath,
    buildOuterL1ComposeOverrideYaml(hostMounts),
    { mode: 0o600 },
  );
  const baseCompose = join(outerDir, "compose.yaml");
  return {
    projectName: options.projectName,
    overridePath: options.overridePath,
    baseComposePath: baseCompose,
    composeBaseArgs: [
      "compose",
      "-p",
      options.projectName,
      "-f",
      baseCompose,
      "-f",
      options.overridePath,
    ],
    env: _buildOuterProfileComposeEnv(options),
    serviceName: "main",
  };
}

/** Prepares private compose home, override YAML, and env for one profile. */
export async function prepareProfileCompose(
  profile: Readonly<L1IsolationProfileSpec>,
  context: Readonly<L1ProfileProbeContext>,
  profileDir: string,
): Promise<PreparedComposeProfile> {
  const composeHome = join(profileDir, "compose-home");
  await mkdir(composeHome, { recursive: true, mode: 0o700 });
  if (context.dockerComposePluginPath !== undefined) {
    await linkDockerComposePlugin(composeHome, context.dockerComposePluginPath);
  }
  const projectName = `magpie-l1-${randomBytes(5).toString("hex")}`;
  const overridePath = join(profileDir, "compose-override.yaml");
  if (profile.kind === "inner") {
    return _prepareInnerProfileCompose({
      profile,
      context,
      composeHome,
      projectName,
      overridePath,
    });
  }
  return _prepareOuterProfileCompose({
    profile,
    context,
    composeHome,
    projectName,
    overridePath,
  });
}

/** Starts a prepared L1 Compose stack and returns its target container ID. */
export async function startL1ProfileContainer(
  profile: Readonly<L1IsolationProfileSpec>,
  prepared: Readonly<PreparedComposeProfile>,
  execDocker: L1ComposeExec,
): Promise<string> {
  await execDocker([...prepared.composeBaseArgs, "up", "-d"], prepared.env);
  const { stdout } = await execDocker(
    [...prepared.composeBaseArgs, "ps", "-q", prepared.serviceName],
    prepared.env,
  );
  const containerId = stdout.trim().split(/\s+/)[0] ?? "";
  if (containerId === "") {
    throw new Error(`L1 profile ${profile.profileId} failed to start.`);
  }
  if (profile.kind === "outer") {
    await execDocker(
      buildDockerControlArgv(containerId, buildWorkerAppProvisionArgs()),
      prepared.env,
    );
  }
  return containerId;
}

/** Persists recovery identity when Compose teardown fails to confirm. */
async function _recordUnconfirmedL1Cleanup(options: {
  profile: Readonly<L1IsolationProfileSpec>;
  prepared: Readonly<PreparedComposeProfile>;
  profileDir: string;
  containerId?: string;
  context: Readonly<L1ProfileProbeContext>;
}): Promise<L1UnconfirmedCleanup> {
  const info: L1UnconfirmedCleanup = {
    profileId: options.profile.profileId,
    projectName: options.prepared.projectName,
    ...(options.containerId !== undefined
      ? { containerId: options.containerId }
      : {}),
    recoveryDir: options.profileDir,
    overridePath: options.prepared.overridePath,
    baseComposePath: options.prepared.baseComposePath,
  };
  await writeFile(
    join(options.profileDir, L1_CLEANUP_RECOVERY_FILENAME),
    `${JSON.stringify(
      {
        ...info,
        serviceName: options.prepared.serviceName,
        status: "cleanup_failed",
        faultCode: "stop_unconfirmed",
      },
      undefined,
      2,
    )}\n`,
    { mode: 0o600 },
  ).catch(() => {});
  options.context.onUnconfirmedCleanup?.(info);
  return info;
}

/** Runs Compose teardown without discarding failures, recording recovery. */
export async function teardownL1ProfileCompose(options: {
  profile: Readonly<L1IsolationProfileSpec>;
  prepared: Readonly<PreparedComposeProfile>;
  profileDir: string;
  containerId?: string;
  context: Readonly<L1ProfileProbeContext>;
  execDocker: L1ComposeExec;
}): Promise<void> {
  try {
    await options.execDocker(
      [...options.prepared.composeBaseArgs, "down", "-v", "--remove-orphans"],
      options.prepared.env,
    );
  } catch (downError: unknown) {
    await _recordUnconfirmedL1Cleanup(options);
    throw new Error(
      `L1 Compose teardown failed for ${options.profile.profileId} (stop_unconfirmed).`,
      { cause: downError },
    );
  }
}
