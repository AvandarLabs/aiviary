import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { EVAL_CWD } from "../barePi/barePi.ts";
import { execDockerSafe } from "./dockerExec.ts";
import {
  assertValidContainerId,
  SUPERVISOR_UID_GID,
  WORKER_UID_GID,
} from "./dockerTypes.ts";
import type {
  ContainerInspection,
  ContainerIsolationProfile,
  ContainerMount,
} from "./dockerTypes.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(THIS_DIR, "..", "..", "..");

const ROOT_USER_RE = /^(?:0|root)(?::.*)?$/i;
const WORKER_USER_RE = /^(?:10001(?::.*)?|[^:]*:10001)$/;

const ALLOWED_INNER_MOUNT_DESTINATIONS = new Set<string>([
  "/opt/m2/workspace",
  "/opt/m2/bin",
  "/run/m2/relay",
]);
const ALLOWED_HARBOR_MAIN_MOUNT_DESTINATIONS = new Set<string>([
  "/opt/m2/workspace",
  "/opt/m2/bin",
  "/logs/agent",
  "/logs/verifier",
  "/logs/artifacts",
]);
const FORBIDDEN_MOUNT_SOURCE_PATTERNS: readonly RegExp[] = [
  /docker\.sock/i,
  /^\/(?:Users|home)(?:\/[^/]+)?\/?$/i,
  /^\/root(?:\/|$)/i,
  /^\/etc(?:\/|$)/i,
  /^\/var\/run(?:\/|$)/i,
  /(?:^|\/)(?:hidden|reference|solutions?)(?:\/|$)/i,
  /(?:^|\/)\.(?:git|ssh|aws|gnupg|docker|pi|crow|magpie|magpie-legacy|pigeon|ollama|config)(?:\/|$)/i,
];

const COMPOSE_VOLUME_ENTRY_SCHEMA = z.strictObject({
  type: z.enum(["bind", "volume"]),
  source: z.string().min(1),
  target: z.string().min(1),
  read_only: z.boolean().optional(),
});

const RUNTIME_COMPOSE_SCHEMA = z.strictObject({
  services: z.strictObject({
    supervisor: z.strictObject({
      image: z.string().min(1),
      user: z.literal(SUPERVISOR_UID_GID),
      read_only: z.literal(true),
      privileged: z.literal(false),
      cap_drop: z.array(z.string()).min(1),
      security_opt: z.array(z.string()).min(1),
      extra_hosts: z.array(z.string()).min(1),
      environment: z.record(z.string(), z.string()),
      volumes: z.array(COMPOSE_VOLUME_ENTRY_SCHEMA).min(1),
      tmpfs: z.array(z.string()).min(1),
    }),
    task: z.strictObject({
      image: z.string().min(1),
      network_mode: z.literal("none"),
      user: z.literal(SUPERVISOR_UID_GID),
      working_dir: z.literal(EVAL_CWD),
      privileged: z.literal(false),
      cap_drop: z.array(z.string()).min(1),
      security_opt: z.array(z.string()).min(1),
      environment: z.record(z.string(), z.string()),
      volumes: z.array(COMPOSE_VOLUME_ENTRY_SCHEMA).min(1),
      tmpfs: z.array(z.string()).min(1),
    }),
  }),
  volumes: z.strictObject({
    slot_relay: z.strictObject({
      driver: z.literal("local"),
    }),
  }),
});

/** Validated schema of `evals/magpie/runtime/compose.yaml`. */
export type RuntimeComposeSpec = z.infer<typeof RUNTIME_COMPOSE_SCHEMA>;

const DOCKER_INSPECT_RAW_SCHEMA = z.looseObject({
  Id: z.string().min(1),
  Image: z.string().min(1),
  Config: z.looseObject({
    User: z.string().default(""),
  }),
  HostConfig: z.looseObject({
    NetworkMode: z.string().min(1),
    Privileged: z.boolean().default(false),
    CapDrop: z.array(z.string()).nullable().optional(),
    CapAdd: z.array(z.string()).nullable().optional(),
    SecurityOpt: z.array(z.string()).nullable().optional(),
  }),
  Mounts: z
    .array(
      z.looseObject({
        Source: z.string().default(""),
        Name: z.string().optional(),
        Destination: z.string().min(1),
        RW: z.boolean().default(true),
      }),
    )
    .default([]),
});

/** Validates security options, read-only workspace mount, and UID tmpfs. */
function _assertSafeComposeTask(
  task: Readonly<RuntimeComposeSpec["services"]["task"]>,
): void {
  if (!task.cap_drop.includes("ALL")) {
    throw new Error("runtime/compose.yaml task must drop ALL capabilities.");
  }
  const hasNoNewPrivs = task.security_opt.some((option) => {
    return (
      option === "no-new-privileges:true" || option === "no-new-privileges"
    );
  });
  if (!hasNoNewPrivs) {
    throw new Error("runtime/compose.yaml task must set no-new-privileges.");
  }
  const workspaceMount = task.volumes.find((volume) => {
    return volume.target === "/opt/m2/workspace";
  });
  if (workspaceMount?.read_only !== true) {
    throw new Error("runtime/compose.yaml must mount /opt/m2/workspace :ro.");
  }
  const homeTmpfs = task.tmpfs.find((entry) => {
    return entry.startsWith("/run/m2/home:");
  });
  if (
    homeTmpfs === undefined ||
    !homeTmpfs.includes("uid=10001") ||
    !homeTmpfs.includes("gid=10001")
  ) {
    throw new Error(
      "runtime/compose.yaml must mount /run/m2/home tmpfs with uid=10001,gid=10001.",
    );
  }
}

/**
 * Loads and validates `evals/magpie/runtime/compose.yaml` without following
 * symlinks, checking UID separation, isolation flags, and read-only mounts.
 *
 * @param root Optional repository root.
 * @returns Validated `RuntimeComposeSpec`.
 */
export async function loadRuntimeCompose(
  root = DEFAULT_REPO_ROOT,
): Promise<RuntimeComposeSpec> {
  const realRoot = await realpath(root);
  const composePath = join(
    realRoot,
    "evals",
    "magpie",
    "runtime",
    "compose.yaml",
  );
  const stats = await lstat(composePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error("runtime/compose.yaml must be a regular non-symlink file.");
  }
  if ((await realpath(composePath)) !== composePath) {
    throw new Error("runtime/compose.yaml must not traverse symlinks.");
  }
  const parsed = RUNTIME_COMPOSE_SCHEMA.parse(
    parseYaml(await readFile(composePath, "utf8")),
  );
  _assertSafeComposeTask(parsed.services.task);
  return parsed;
}

/** Returns the first mount violating profile destinations or source rules. */
function _findDisallowedMount(
  mounts: readonly ContainerMount[],
  profile: ContainerIsolationProfile,
): ContainerMount | undefined {
  const allowedDestinations =
    profile === "inner"
      ? ALLOWED_INNER_MOUNT_DESTINATIONS
      : ALLOWED_HARBOR_MAIN_MOUNT_DESTINATIONS;
  return mounts.find((mount) => {
    if (!allowedDestinations.has(mount.destination)) {
      return true;
    }
    return FORBIDDEN_MOUNT_SOURCE_PATTERNS.some((pattern) => {
      return pattern.test(mount.source);
    });
  });
}

/** Checks that container mounts obey read-only and no-host-leak policy. */
function _assertSafeContainerMounts(
  mounts: readonly ContainerMount[],
  profile: ContainerIsolationProfile,
): void {
  const workspace = mounts.find((mount) => {
    return mount.destination === "/opt/m2/workspace";
  });
  if (workspace === undefined || !workspace.readOnly) {
    throw new Error(
      "Task container must mount /opt/m2/workspace read-only before dispatch.",
    );
  }
  const nodeBin = mounts.find((mount) => {
    return mount.destination === "/opt/m2/bin";
  });
  if (nodeBin !== undefined && !nodeBin.readOnly) {
    throw new Error("Task container must mount /opt/m2/bin read-only.");
  }
  if (
    profile === "inner" &&
    !mounts.some((mount) => {
      return mount.destination === "/run/m2/relay";
    })
  ) {
    throw new Error("Task container must mount per-slot /run/m2/relay volume.");
  }
  const disallowed = _findDisallowedMount(mounts, profile);
  if (disallowed !== undefined) {
    throw new Error(
      `Task container contains disallowed mount at ${disallowed.destination}.`,
    );
  }
}

/** Checks profile user and capability constraints (no added caps). */
function _assertProfileUserAndCaps(
  inspection: Readonly<ContainerInspection>,
  profile: ContainerIsolationProfile,
): void {
  if (WORKER_USER_RE.test(inspection.user)) {
    throw new Error(
      `Task container identity must be distinct from worker UID ${WORKER_UID_GID}.`,
    );
  }
  if (inspection.capAdd.length > 0) {
    throw new Error("Task container must not add Linux capabilities.");
  }
  if (profile === "harbor-main") {
    return;
  }
  if (inspection.user === "" || ROOT_USER_RE.test(inspection.user)) {
    throw new Error(
      `Task container must run as an unprivileged non-root user, got '${inspection.user}'.`,
    );
  }
  if (!inspection.capDrop.includes("ALL")) {
    throw new Error("Task container must drop ALL capabilities and add none.");
  }
}

/**
 * Verifies effective container isolation (network none, non-worker identity,
 * unprivileged, no-new-privileges, safe mounts, optional image digest) before
 * dispatch. Inner profile also enforces non-root user, dropped caps, and relay
 * mount; `harbor-main` allows Harbor's default verifier user while a separate
 * `10002:10002` `forwarder` sidecar owns `/run/m2/relay`.
 *
 * @param inspection Inspected container configuration.
 * @param expectedImageDigest Optional pinned `sha256:...` image digest.
 * @param options Optional isolation profile (defaults to `"inner"`).
 */
export function assertContainerIsolation(
  inspection: Readonly<ContainerInspection>,
  expectedImageDigest?: string,
  options?: Readonly<{ profile?: ContainerIsolationProfile }>,
): void {
  const profile = options?.profile ?? "inner";
  if (inspection.networkMode !== "none") {
    throw new Error(
      `Task container network_mode must be 'none', got '${inspection.networkMode}'.`,
    );
  }
  _assertProfileUserAndCaps(inspection, profile);
  if (inspection.privileged) {
    throw new Error("Task container must not run privileged.");
  }
  const hasNoNewPrivs = inspection.securityOpt.some((option) => {
    return (
      option === "no-new-privileges:true" || option === "no-new-privileges"
    );
  });
  if (!hasNoNewPrivs) {
    throw new Error("Task container must enforce no-new-privileges.");
  }
  if (
    expectedImageDigest !== undefined &&
    inspection.imageDigest !== expectedImageDigest
  ) {
    throw new Error(
      "Task container image digest drifted from pinned manifest.",
    );
  }
  _assertSafeContainerMounts(inspection.mounts, profile);
}

/** Inspects a live Docker container using `docker inspect` (no shell). */
export async function inspectLiveContainer(
  containerId: string,
): Promise<ContainerInspection> {
  assertValidContainerId(containerId);
  const stdout = await execDockerSafe(
    ["inspect", "--format", "{{json .}}", containerId],
    "docker:container-inspect",
    "Verify Docker daemon and target container availability, then retry.",
  );
  const raw = DOCKER_INSPECT_RAW_SCHEMA.parse(JSON.parse(stdout));
  return {
    id: raw.Id,
    imageDigest: raw.Image,
    networkMode: raw.HostConfig.NetworkMode,
    user: raw.Config.User,
    privileged: raw.HostConfig.Privileged,
    capDrop: raw.HostConfig.CapDrop ?? [],
    capAdd: raw.HostConfig.CapAdd ?? [],
    securityOpt: raw.HostConfig.SecurityOpt ?? [],
    mounts: raw.Mounts.map((mount) => {
      return {
        source: mount.Source !== "" ? mount.Source : (mount.Name ?? ""),
        destination: mount.Destination,
        readOnly: !mount.RW,
      };
    }),
  };
}
