import { execFile } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  stat,
  symlink,
} from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { getErrorCode } from "../shared/fsNoFollow.ts";
import type {
  ResolveDockerComposePluginPathOptions,
  ResolveDockerHostOptions,
  ResolveDockerMountTempRootOptions,
  ResolveUvPythonInstallDirOptions,
} from "./dockerTypes.ts";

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

/** Returns true iff `value` is a clean absolute path (no NUL/CR/LF/`..`). */
function _isSafeAbsoluteHostPath(value: string): boolean {
  if (value === "" || /[\0\r\n]/.test(value) || !isAbsolute(value)) {
    return false;
  }
  return !value.split(/[/\\]/).includes("..");
}

/** Validates a host absolute directory path string, returning it trimmed. */
function _validateHostDirPath(
  value: string,
  label: string,
  source: string,
): string {
  const trimmed = value.trim();
  if (!_isSafeAbsoluteHostPath(trimmed)) {
    throw new Error(`Invalid ${label} from ${source}.`);
  }
  return trimmed;
}

/** Asserts `dirPath` is an existing canonical non-symlink directory. */
async function _assertCanonicalHostDir(
  dirPath: string,
  label: string,
): Promise<string> {
  if (!_isSafeAbsoluteHostPath(dirPath)) {
    throw new Error(`${label} must be a non-empty canonical directory path.`);
  }
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`${label} must be a regular non-symlink directory.`);
  }
  const canonical = await realpath(dirPath);
  if (canonical !== dirPath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  return canonical;
}

/** Creates or verifies a private `0o700` non-symlink directory. */
async function _ensurePrivateNonSymlinkDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { mode: 0o700 }).catch((error: unknown) => {
    if ((error as { code?: unknown })?.code !== "EEXIST") {
      throw error;
    }
  });
  const stats = await lstat(dirPath);
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Expected regular non-symlink directory at ${dirPath}.`);
  }
  await chmod(dirPath, 0o700);
}

/** Validates and canonicalizes a `docker-compose` plugin path to a file. */
async function _getCanonicalPluginPath(
  value: string,
  source: string,
): Promise<string> {
  const trimmed = value.trim();
  if (!_isSafeAbsoluteHostPath(trimmed)) {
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
    return _isSafeAbsoluteHostPath(trimmed) ? trimmed : undefined;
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
  const canonicalHome = await _assertCanonicalHostDir(emptyHome, "emptyHome");
  const canonicalPlugin = await _getCanonicalPluginPath(
    pluginPath,
    "dockerComposePluginPath",
  );
  const dockerDir = join(canonicalHome, ".docker");
  const pluginsDir = join(dockerDir, "cli-plugins");
  await _ensurePrivateNonSymlinkDir(dockerDir);
  await _ensurePrivateNonSymlinkDir(pluginsDir);
  const linkPath = join(pluginsDir, "docker-compose");
  await symlink(canonicalPlugin, linkPath);
  return linkPath;
}

/** Gets real user home even when `HOME` is overridden to sterile scratch. */
function _getRealUserHome(): string {
  try {
    const passwdHome = userInfo().homedir;
    if (passwdHome !== "") {
      return passwdHome;
    }
  } catch {
    // Fall back to os.homedir() if passwd lookup is unavailable.
  }
  return homedir();
}

/**
 * Resolves a host temp parent directory guaranteed to be bind-mountable by
 * Docker: on macOS (`darwin`), Colima mounts `$HOME` rather than `/var/folders`
 * or `/tmp`, so temporary Docker bind-mount directories live under
 * `~/.cache/avandar-magpie-docker-tmp`. Uses `os.userInfo().homedir` so sterile
 * `HOME` overrides in native tool children still resolve under `/Users/<user>`.
 * On Linux, `os.tmpdir()` is used.
 *
 * @param options Optional platform/home/tmpdir overrides for testing.
 * @returns Absolute parent directory path for Docker bind-mount temp dirs.
 */
export function getDockerMountTempRootFromEnv(
  options: Readonly<ResolveDockerMountTempRootOptions> = {},
): string {
  const platform = options.platform ?? process.platform;
  if (platform === "darwin") {
    return join(
      options.home ?? _getRealUserHome(),
      ".cache",
      "avandar-magpie-docker-tmp",
    );
  }
  return options.osTmpDir ?? tmpdir();
}

/** Resolves `targetPath` via `realpathSync`, walking to nearest existing dir. */
function _canonicalizeExistingOrAncestorSync(
  targetPath: string,
  trailingSegments: readonly string[] = [],
): string {
  try {
    const resolved = realpathSync(targetPath);
    return trailingSegments.length === 0
      ? resolved
      : join(resolved, ...trailingSegments);
  } catch (error: unknown) {
    if (getErrorCode(error) !== "ENOENT") {
      throw error;
    }
    const parent = dirname(targetPath);
    if (parent === targetPath) {
      return trailingSegments.length === 0
        ? targetPath
        : join(targetPath, ...trailingSegments);
    }
    return _canonicalizeExistingOrAncestorSync(parent, [
      basename(targetPath),
      ...trailingSegments,
    ]);
  }
}

/** Rejects a symlink or non-directory at the dedicated macOS cache leaf. */
function _assertNonSymlinkDarwinMountRootSync(lexicalRoot: string): void {
  let stats;
  try {
    stats = lstatSync(lexicalRoot);
  } catch (error: unknown) {
    if (getErrorCode(error) === "ENOENT") {
      return;
    }
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(
      `Dedicated macOS Docker mount temp root must be a regular non-symlink directory: ${lexicalRoot}`,
    );
  }
}

/**
 * Resolves one canonical, non-symlink host temp root for Docker bind mounts
 * (resolving symlinked parents such as `/tmp` -> `/private/tmp` or overridden
 * Linux `TMPDIR`, while rejecting any symlink at the dedicated macOS cache
 * leaf) so parent and sterile child processes share the exact same staging
 * mount root.
 *
 * @param options Optional platform/home/tmpdir overrides for testing.
 * @returns Canonical absolute parent directory path.
 */
export function resolveCanonicalDockerMountTempRoot(
  options: Readonly<ResolveDockerMountTempRootOptions> = {},
): string {
  const platform = options.platform ?? process.platform;
  const lexical = getDockerMountTempRootFromEnv({ ...options, platform });
  if (platform === "darwin") {
    _assertNonSymlinkDarwinMountRootSync(lexical);
  }
  const canonical = _canonicalizeExistingOrAncestorSync(lexical);
  if (!_isSafeAbsoluteHostPath(canonical)) {
    throw new Error("Invalid docker mount temp root from environment.");
  }
  return canonical;
}

/**
 * Creates a canonical, non-symlink temporary directory (`0o755`) under a
 * Docker-mountable parent directory (`0o700` when created under `~/.cache`
 * on macOS) so container UID 10001 can read mounted trees under Colima.
 *
 * @param prefix Leaf directory prefix passed to `mkdtemp`.
 * @param options Optional explicit `baseDir` and private-base creation flags.
 * @returns Canonical path to the newly created temporary directory.
 */
export async function createDockerMountTempDir(
  prefix: string,
  options: Readonly<{ baseDir?: string; ensurePrivateBase?: boolean }> = {},
): Promise<string> {
  const baseDir = options.baseDir ?? getDockerMountTempRootFromEnv();
  const usePrivateBase =
    options.ensurePrivateBase ??
    (options.baseDir !== undefined || process.platform === "darwin");
  if (usePrivateBase) {
    await mkdir(dirname(baseDir), { recursive: true });
    await _ensurePrivateNonSymlinkDir(baseDir);
  }
  const canonicalBase = await _assertCanonicalHostDir(
    baseDir,
    "docker mount temp base",
  );
  const created = await realpath(await mkdtemp(join(canonicalBase, prefix)));
  await chmod(created, 0o755);
  return created;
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
