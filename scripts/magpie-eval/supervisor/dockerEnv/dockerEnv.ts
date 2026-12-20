import { execFile } from "node:child_process";
import { realpath, stat, symlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import type {
  ResolveDockerComposePluginPathOptions,
  ResolveDockerHostOptions,
  ResolveUvPythonInstallDirOptions,
} from "../dockerTypes.ts";
import {
  assertCanonicalHostDir,
  ensurePrivateNonSymlinkDir,
  isSafeAbsoluteHostPath,
} from "./dockerMountTempRootHelpers.ts";

const execFileAsync = promisify(execFile);

const DOCKER_HOST_RE = /^(?:unix|tcp|http|https|ssh|fd|npipe):\/\/[^\0\r\n]+$/;
const STANDARD_HOST_TOOL_DIRS = [
  "/opt/homebrew/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
] as const;

const DOCKER_CLI_PLUGIN_SCHEMA = z.looseObject({
  Name: z.string(),
  Path: z.string().min(1),
});

const DOCKER_CLI_PLUGINS_SCHEMA = z.array(DOCKER_CLI_PLUGIN_SCHEMA).nullable();

/** Validates a host absolute directory path string, returning it trimmed. */
function _validateHostDirPath(
  value: string,
  label: string,
  source: string,
): string {
  const trimmed = value.trim();
  if (!isSafeAbsoluteHostPath(trimmed)) {
    throw new Error(`Invalid ${label} from ${source}.`);
  }
  return trimmed;
}

/** Validates and canonicalizes a `docker-compose` plugin path to a file. */
async function _getCanonicalPluginPath(
  value: string,
  source: string,
): Promise<string> {
  const trimmed = value.trim();
  if (!isSafeAbsoluteHostPath(trimmed)) {
    throw new Error(`Invalid dockerComposePluginPath from ${source}.`);
  }
  try {
    const canonical = await realpath(trimmed);
    const stats = await stat(canonical);
    if (!stats.isFile()) {
      throw new Error(`dockerComposePluginPath from ${source} is not a file.`);
    }
    return canonical;
  } catch (error: unknown) {
    throw new Error(`Invalid dockerComposePluginPath from ${source}.`, {
      cause: error,
    });
  }
}

/** Queries Docker CLI client plugin metadata without exposing auth config. */
async function _inspectDockerClientPluginsJson(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "docker",
      ["info", "--format", "{{json .ClientInfo.Plugins}}"],
      { timeout: 5_000 },
    );
    return stdout;
  } catch {
    return undefined;
  }
}

/** Queries host `uv python dir` without forwarding credentials or configs. */
async function _inspectUvPythonDir(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("uv", ["python", "dir"], {
      timeout: 5_000,
    });
    const trimmed = stdout.trim();
    return isSafeAbsoluteHostPath(trimmed) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/** Validates a `DOCKER_HOST` URI string, returning it trimmed or throwing. */
function _validateDockerHost(value: string, source: string): string {
  const trimmed = value.trim();
  if (!DOCKER_HOST_RE.test(trimmed)) {
    throw new Error(`Invalid DOCKER_HOST from ${source}.`);
  }
  return trimmed;
}

/** Queries the active Docker context endpoint without exposing auth config. */
async function _inspectActiveDockerContextHost(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync(
      "docker",
      ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
      { timeout: 5_000 },
    );
    const trimmed = stdout.trim();
    return trimmed !== "" && DOCKER_HOST_RE.test(trimmed) ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Builds a controlled host tool `PATH` containing the active Node binary
 * directory plus standard host binary locations (never container-only
 * `/opt/m2/bin` and never inheriting arbitrary ambient user `PATH`).
 *
 * @param execPath Node executable path (defaults to `process.execPath`).
 * @returns Colon-delimited host tool `PATH` string.
 */
export function buildDefaultHostToolPath(
  execPath: string = process.execPath,
): string {
  return [...new Set([dirname(execPath), ...STANDARD_HOST_TOOL_DIRS])].join(
    ":",
  );
}

/**
 * Resolves a host `DOCKER_HOST` endpoint from an explicit override, ambient
 * `DOCKER_HOST`, or the active Docker context (such as Colima) without
 * forwarding `DOCKER_CONFIG` or Docker registry credentials.
 *
 * @param options Optional explicit override, env map, or context inspector.
 * @returns Validated `DOCKER_HOST` URI, or `undefined` when unavailable.
 */
export async function getDockerHostFromEnv(
  options: Readonly<ResolveDockerHostOptions> = {},
): Promise<string | undefined> {
  if (options.explicit !== undefined) {
    return _validateDockerHost(options.explicit, "explicit option");
  }
  const envHost = (options.env ?? process.env).DOCKER_HOST?.trim();
  if (envHost !== undefined && envHost !== "") {
    return _validateDockerHost(envHost, "DOCKER_HOST");
  }
  const inspect = options.inspectContextHost ?? _inspectActiveDockerContextHost;
  const inspected = await inspect();
  if (inspected === undefined || inspected.trim() === "") {
    return undefined;
  }
  return _validateDockerHost(inspected, "docker context inspect");
}

/**
 * Extracts the raw `Path` of the `"compose"` CLI plugin from
 * `docker info --format '{{json .ClientInfo.Plugins}}'` stdout.
 *
 * @param stdout Raw JSON stdout from `docker info`.
 * @returns Plugin path string, or `undefined` when absent or invalid.
 */
export function parseDockerComposePluginPathJson(
  stdout: string,
): string | undefined {
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  const parsed = DOCKER_CLI_PLUGINS_SCHEMA.safeParse(raw);
  if (!parsed.success || parsed.data === null) {
    return undefined;
  }
  const compose = parsed.data.find((plugin) => {
    return plugin.Name === "compose";
  });
  const trimmed = compose?.Path.trim();
  return trimmed !== undefined && trimmed !== "" ? trimmed : undefined;
}

/**
 * Resolves the canonical `docker-compose` CLI plugin binary path from an
 * explicit override or `docker info --format '{{json .ClientInfo.Plugins}}'`
 * (via `realpath`), exposing only the single plugin binary and zero config.
 *
 * @param options Optional explicit plugin path or plugins JSON inspector.
 * @returns Canonical plugin binary path, or `undefined` when unavailable.
 */
export async function getDockerComposePluginPathFromEnv(
  options: Readonly<ResolveDockerComposePluginPathOptions> = {},
): Promise<string | undefined> {
  if (options.explicit !== undefined) {
    return _getCanonicalPluginPath(options.explicit, "explicit option");
  }
  const inspect = options.inspectPluginsJson ?? _inspectDockerClientPluginsJson;
  const rawJson = await inspect();
  if (rawJson === undefined) {
    return undefined;
  }
  const candidate = parseDockerComposePluginPathJson(rawJson);
  if (candidate === undefined) {
    return undefined;
  }
  try {
    return await _getCanonicalPluginPath(candidate, "docker info");
  } catch {
    return undefined;
  }
}

/**
 * Links ONLY the single resolved `docker-compose` CLI plugin binary into
 * `<emptyHome>/.docker/cli-plugins/docker-compose` inside `0o700` dirs with
 * zero `config.json`, auths, credsStore, or `DOCKER_CONFIG`.
 *
 * @param emptyHome Canonical private temporary HOME directory.
 * @param pluginPath Absolute path to the `docker-compose` plugin binary.
 * @returns Path to the created `docker-compose` symlink.
 */
export async function linkDockerComposePlugin(
  emptyHome: string,
  pluginPath: string,
): Promise<string> {
  const canonicalHome = await assertCanonicalHostDir(emptyHome, "emptyHome");
  const canonicalPlugin = await _getCanonicalPluginPath(
    pluginPath,
    "dockerComposePluginPath",
  );
  const dockerDir = join(canonicalHome, ".docker");
  const pluginsDir = join(dockerDir, "cli-plugins");
  await ensurePrivateNonSymlinkDir(dockerDir);
  await ensurePrivateNonSymlinkDir(pluginsDir);
  const linkPath = join(pluginsDir, "docker-compose");
  await symlink(canonicalPlugin, linkPath);
  return linkPath;
}

/**
 * Resolves the host uv-managed Python directory from an explicit override,
 * `UV_PYTHON_INSTALL_DIR`, or `uv python dir` without forwarding credentials.
 *
 * @param options Optional explicit override, env map, or `uv python dir` probe.
 * @returns Validated absolute directory path, or `undefined` when unavailable.
 */
export async function getUvPythonInstallDirFromEnv(
  options: Readonly<ResolveUvPythonInstallDirOptions> = {},
): Promise<string | undefined> {
  if (options.explicit !== undefined) {
    return _validateHostDirPath(
      options.explicit,
      "UV_PYTHON_INSTALL_DIR",
      "explicit option",
    );
  }
  const envDir = (options.env ?? process.env).UV_PYTHON_INSTALL_DIR?.trim();
  if (envDir !== undefined && envDir !== "") {
    return _validateHostDirPath(
      envDir,
      "UV_PYTHON_INSTALL_DIR",
      "UV_PYTHON_INSTALL_DIR",
    );
  }
  const inspected = await (options.inspectUvPythonDir ?? _inspectUvPythonDir)();
  if (inspected === undefined || inspected.trim() === "") {
    return undefined;
  }
  return _validateHostDirPath(
    inspected,
    "UV_PYTHON_INSTALL_DIR",
    "uv python dir",
  );
}
