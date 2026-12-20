import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createBoundaryFaultError } from "../supervisor/cgroup.ts";
import { buildDefaultHostToolPath } from "../supervisor/docker.ts";
import { OUTER_SLOT_LABEL_KEY } from "./outerTypes.ts";
import type { ConfirmOuterProjectDeletedContext } from "./outerTypes.ts";

const execFileAsync = promisify(execFile);

/**
 * Sanitizes a Harbor `session_id` to Harbor 0.30.0's exact Docker Compose
 * `--project-name` format (lowercase, leading `'0'` if non-alphanumeric,
 * non-`[a-z0-9_-]` replaced with `'-'`).
 *
 * @param sessionId Raw Harbor environment session identifier.
 * @returns Sanitized Docker Compose project name.
 */
export function sanitizeHarborComposeProjectName(sessionId: string): string {
  const lowered = sessionId.toLowerCase();
  const prefixed = /^[a-z0-9]/.test(lowered) ? lowered : `0${lowered}`;
  return prefixed.replace(/[^a-z0-9_-]/g, "-");
}

/** Splits non-empty trimmed lines from `docker` stdout. */
function _splitNonEmptyLines(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .map((line) => {
      return line.trim();
    })
    .filter((line) => {
      return line !== "";
    });
}

/** Executes one host `docker` command with sterile env and bounded timeout. */
function _createOuterDockerExec(
  options: Readonly<{ dockerHost?: string; toolPath?: string }>,
): (argv: readonly string[]) => Promise<string> {
  const env: Record<string, string> = {
    PATH: options.toolPath ?? buildDefaultHostToolPath(),
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    ...(options.dockerHost !== undefined
      ? { DOCKER_HOST: options.dockerHost }
      : {}),
  };
  return async (argv) => {
    const { stdout } = await execFileAsync("docker", [...argv], {
      env,
      timeout: 30_000,
      killSignal: "SIGKILL",
    });
    return stdout;
  };
}

/** Inspects `com.docker.compose.project` labels on candidate container IDs. */
async function _inspectContainerProjects(
  containerIds: readonly string[],
  execDocker: (argv: readonly string[]) => Promise<string>,
): Promise<string[]> {
  const names = await Promise.all(
    containerIds.map(async (containerId) => {
      const raw = await execDocker([
        "inspect",
        "--format",
        '{{index .Config.Labels "com.docker.compose.project"}}',
        containerId,
      ]).catch(() => {
        return "";
      });
      const trimmed = raw.trim();
      return trimmed !== "" && trimmed !== "<no value>" ? trimmed : undefined;
    }),
  );
  return names.filter((name): name is string => {
    return name !== undefined;
  });
}

/** Discovers Harbor Compose project names from job dirs, container, label. */
async function _discoverOuterComposeProjects(
  options: Readonly<ConfirmOuterProjectDeletedContext>,
  execDocker: (argv: readonly string[]) => Promise<string>,
): Promise<string[]> {
  const projects = new Set<string>();
  const jobRoot = join(options.jobsDir, options.jobName);
  const dirents = await readdir(jobRoot, { withFileTypes: true }).catch(() => {
    return [];
  });
  dirents.forEach((entry) => {
    if (entry.isDirectory() && !entry.name.startsWith(".")) {
      projects.add(sanitizeHarborComposeProjectName(`${entry.name}__env`));
    }
  });
  const slotContainerIds = _splitNonEmptyLines(
    await execDocker([
      "ps",
      "-aq",
      "--filter",
      `label=${OUTER_SLOT_LABEL_KEY}=${options.slotToken}`,
    ]),
  );
  const inspectTargets = [
    ...new Set([
      ...slotContainerIds,
      ...(options.containerId !== undefined ? [options.containerId] : []),
    ]),
  ];
  const inspectedProjects = await _inspectContainerProjects(
    inspectTargets,
    execDocker,
  );
  inspectedProjects.forEach((project) => {
    projects.add(project);
  });
  return [...projects];
}

/** Builds Docker label filters matching a slot token and projects. */
function _buildOuterLabelFilters(
  slotToken: string,
  projects: readonly string[],
): string[] {
  return [
    `label=${OUTER_SLOT_LABEL_KEY}=${slotToken}`,
    ...projects.map((project) => {
      return `label=com.docker.compose.project=${project}`;
    }),
  ];
}

/** Lists all Docker container IDs matching slot label or projects. */
async function _listOuterProjectContainerIds(
  slotToken: string,
  projects: readonly string[],
  execDocker: (argv: readonly string[]) => Promise<string>,
): Promise<string[]> {
  const filters = _buildOuterLabelFilters(slotToken, projects);
  const lists = await Promise.all(
    filters.map(async (filter) => {
      return _splitNonEmptyLines(
        await execDocker(["ps", "-aq", "--filter", filter]),
      );
    }),
  );
  return [...new Set(lists.flat())];
}

/** Best-effort removal of matching Docker volumes and networks for a slot. */
async function _removeOuterProjectVolumesAndNetworks(
  slotToken: string,
  projects: readonly string[],
  execDocker: (argv: readonly string[]) => Promise<string>,
): Promise<void> {
  const filters = _buildOuterLabelFilters(slotToken, projects);
  const queryIds = (kind: "volume" | "network") => {
    return Promise.all(
      filters.map((filter) => {
        return execDocker([kind, "ls", "-q", "--filter", filter])
          .then(_splitNonEmptyLines)
          .catch(() => {
            return [];
          });
      }),
    );
  };
  const [volumeLists, networkLists] = await Promise.all([
    queryIds("volume"),
    queryIds("network"),
  ]);
  const volumes = [...new Set(volumeLists.flat())];
  const networks = [...new Set(networkLists.flat())];
  if (volumes.length > 0) {
    await execDocker(["volume", "rm", "-f", ...volumes]).catch(() => {});
  }
  if (networks.length > 0) {
    await execDocker(["network", "rm", ...networks]).catch(() => {});
  }
}

/**
 * Confirms that every Docker container (main AND sidecars) belonging to a
 * Harbor outer trial Compose project or slot label is deleted, removing any
 * leftovers and verifying zero remaining containers via Docker before
 * returning. Throws `stop_unconfirmed` if Docker fails or any container lives.
 *
 * @param options Tracked slot token, job dir/name, container ID, exec hook.
 */
export async function confirmOuterProjectContainersDeleted(
  options: Readonly<ConfirmOuterProjectDeletedContext>,
): Promise<void> {
  const execDocker = options.execDocker ?? _createOuterDockerExec(options);
  try {
    const projects = await _discoverOuterComposeProjects(options, execDocker);
    const initialIds = await _listOuterProjectContainerIds(
      options.slotToken,
      projects,
      execDocker,
    );
    if (initialIds.length > 0) {
      await execDocker(["rm", "-f", ...initialIds]).catch(() => {});
    }
    await _removeOuterProjectVolumesAndNetworks(
      options.slotToken,
      projects,
      execDocker,
    );
    const remainingIds = await _listOuterProjectContainerIds(
      options.slotToken,
      projects,
      execDocker,
    );
    if (remainingIds.length > 0) {
      throw createBoundaryFaultError({
        faultCode: "stop_unconfirmed",
        resourceId: "outer-compose:teardown",
        retryHint:
          "Confirm Harbor main and sidecar container deletion before clearing the machine lock.",
      });
    }
  } catch (error: unknown) {
    if (error instanceof Error && error.message.includes("stop_unconfirmed")) {
      throw error;
    }
    throw createBoundaryFaultError({
      faultCode: "stop_unconfirmed",
      resourceId: "outer-compose:teardown",
      retryHint:
        "Verify Docker daemon access and confirm Harbor container deletion before retrying.",
    });
  }
}
