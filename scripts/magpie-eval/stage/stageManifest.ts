import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import { sha256Hex } from "../baseline/baseline.ts";
import { getLocalUpstreamFromUrl } from "../relay/relay.ts";
import { readRegularNoFollow } from "../shared/fsNoFollow.ts";
import { buildDefaultHostToolPath } from "../supervisor/docker.ts";
import {
  type AnyStageManifest,
  type BuildOfflineStageUvEnvOptions,
  type DockerHostInfo,
  type DockerImageInfo,
  type DockerStageInspector,
  type OllamaVersionObservation,
  SEMVER_RE,
  STAGE_MANIFEST_RESOLVED_SCHEMA,
  STAGE_MANIFEST_UNRESOLVED_SCHEMA,
  type StagedTaskVerifier,
  type StageInputsOptions,
  type StageManifest,
  VERIFY_TASK_JSON_SCHEMA,
} from "./stageTypes.ts";

const execFileAsync = promisify(execFile);
const DEFAULT_UPSTREAM_URL = new URL("http://127.0.0.1:11434");

const DOCKER_IMAGE_INSPECT_SCHEMA = z.looseObject({
  Id: z.string().min(1),
  RepoDigests: z.array(z.string()).nullable().optional(),
  Os: z.string().min(1),
  Architecture: z.string().min(1),
  RootFS: z
    .looseObject({
      Layers: z.array(z.string()).nullable().optional(),
    })
    .nullable()
    .optional(),
});

const OLLAMA_API_VERSION_SCHEMA = z.looseObject({
  version: z.string().regex(SEMVER_RE),
});

/**
 * Builds a sterile offline `uv` environment for L1 task verification and
 * Harbor adapter unittests without inheriting ambient host credentials.
 *
 * @param options Empty HOME, staged Harbor uv cache dir, and optional paths.
 * @returns Controlled environment map passed to `uv`.
 */
export function buildOfflineStageUvEnv(
  options: Readonly<BuildOfflineStageUvEnvOptions>,
): Record<string, string> {
  return {
    HOME: options.emptyHome,
    UV_OFFLINE: "1",
    UV_NO_CONFIG: "1",
    UV_PYTHON_DOWNLOADS: "never",
    UV_CACHE_DIR: options.uvCacheDir,
    PATH: options.path ?? buildDefaultHostToolPath(),
    TZ: "UTC",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    NO_COLOR: "1",
    ...(options.uvPythonInstallDir !== undefined
      ? { UV_PYTHON_INSTALL_DIR: options.uvPythonInstallDir }
      : {}),
    ...(options.uvToolDir !== undefined
      ? { UV_TOOL_DIR: options.uvToolDir }
      : {}),
  };
}

/**
 * Parses and validates raw `docker image inspect --format '{{json .}}'` JSON
 * against `DOCKER_IMAGE_INSPECT_SCHEMA` (rejecting corrupt JSON or `null`).
 * Normalizes `digest` to `Id` so `stageInputs` agrees with `prepare.sh`
 * whether `RepoDigests` is populated or empty after `docker image load`.
 *
 * @param stdout Raw JSON stdout from `docker image inspect`.
 * @returns Validated `DockerImageInfo`.
 */
export function parseDockerImageInspectJson(stdout: string): DockerImageInfo {
  const parsed = DOCKER_IMAGE_INSPECT_SCHEMA.parse(JSON.parse(stdout));
  return {
    imageId: parsed.Id,
    digest: parsed.Id,
    platform: `${parsed.Os}/${parsed.Architecture}`,
    layers: parsed.RootFS?.Layers ?? [],
  };
}

/**
 * Validates parsed JSON from local Ollama `GET /api/version` with Zod.
 *
 * @param raw Unknown parsed JSON value returned by `/api/version`.
 * @returns Validated Ollama server semver string.
 */
export function parseOllamaApiVersionJson(raw: unknown): string {
  return OLLAMA_API_VERSION_SCHEMA.parse(raw).version;
}

/**
 * Parses `ollama --version` output, handling both single-line and two-line
 * `Warning: client version is X` formats, into validated semvers.
 *
 * @param stdout Raw UTF-8 stdout from `ollama --version`.
 * @param apiServerVersion Optional server semver observed via `/api/version`.
 * @returns Validated `{ server, client }` semver pair.
 */
export function parseOllamaVersionOutput(
  stdout: string,
  apiServerVersion?: string,
): OllamaVersionObservation {
  const serverMatch =
    /ollama version is\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.]+)?)/i.exec(
      stdout,
    );
  const clientMatch =
    /client version is\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[a-z0-9.]+)?)/i.exec(
      stdout,
    );
  const serverRaw = apiServerVersion ?? serverMatch?.[1];
  if (serverRaw === undefined) {
    throw new Error("Unable to parse local ollama server version.");
  }
  const server = z.string().regex(SEMVER_RE).parse(serverRaw);
  const clientRaw = clientMatch?.[1] ?? serverMatch?.[1] ?? server;
  const client = z.string().regex(SEMVER_RE).parse(clientRaw);
  return { server, client };
}

/** Observes actual local Ollama server and client semver versions. */
export async function observeOllamaVersions(
  options: Readonly<StageInputsOptions>,
): Promise<OllamaVersionObservation> {
  if (options.ollamaVersions !== undefined) {
    return {
      server: z.string().regex(SEMVER_RE).parse(options.ollamaVersions.server),
      client: z.string().regex(SEMVER_RE).parse(options.ollamaVersions.client),
    };
  }
  const pinned = await getLocalUpstreamFromUrl(
    options.upstream ?? DEFAULT_UPSTREAM_URL,
  );
  const host = pinned.family === 6 ? `[${pinned.address}]` : pinned.address;
  const response = await fetch(`http://${host}:${pinned.port}/api/version`, {
    redirect: "error",
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) {
    throw new Error(
      `Local Ollama /api/version returned HTTP ${response.status}.`,
    );
  }
  const apiServer = parseOllamaApiVersionJson(await response.json());
  const { stdout } = await execFileAsync("ollama", ["--version"]);
  return parseOllamaVersionOutput(stdout, apiServer);
}

/** Reads a canonical non-symlink regular file without reopening its path. */
export async function readCanonicalRegularFile(
  filePath: string,
  label: string,
): Promise<Buffer> {
  const stats = await lstat(filePath);
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`${label} must be a regular non-symlink file.`);
  }
  if ((await realpath(filePath)) !== filePath) {
    throw new Error(`${label} traversed an unexpected symlink.`);
  }
  return readRegularNoFollow(filePath, label);
}

/** Resolves a safe relative path inside `inputsDir` and checks SHA-256. */
export async function verifyPinnedFile(
  inputsDir: string,
  relativePath: string,
  expectedSha256: string,
  label: string,
): Promise<void> {
  if (
    relativePath === "" ||
    isAbsolute(relativePath) ||
    relativePath.split(/[/\\]/).includes("..")
  ) {
    throw new Error(`Invalid relative asset path for ${label}.`);
  }
  const fullPath = join(inputsDir, ...relativePath.split("/"));
  const bytes = await readCanonicalRegularFile(fullPath, label);
  if (sha256Hex(bytes) !== expectedSha256) {
    throw new Error(`SHA-256 mismatch for staged asset ${label}.`);
  }
}

/**
 * Loads `stage.v1.json` without following symlinks (`lstat` before `realpath`),
 * accepting either a resolved manifest or the checked-in unresolved template.
 *
 * @param manifestPath Absolute non-symlink path to `stage.v1.json`.
 * @returns Validated resolved or unresolved stage manifest.
 */
export async function loadStageManifest(
  manifestPath: string,
): Promise<AnyStageManifest> {
  const bytes = await readCanonicalRegularFile(manifestPath, "stage.v1.json");
  const raw: unknown = JSON.parse(bytes.toString("utf8"));
  const unresolved = STAGE_MANIFEST_UNRESOLVED_SCHEMA.safeParse(raw);
  if (unresolved.success) {
    return unresolved.data;
  }
  const resolved = STAGE_MANIFEST_RESOLVED_SCHEMA.safeParse(raw);
  if (!resolved.success) {
    throw new Error("stage.v1.json failed strict schema validation.");
  }
  return resolved.data;
}

/** Loads `stage.v1.json` and rejects unresolved manifests before checks. */
export async function requireResolvedStageManifest(
  repoRoot: string,
  manifestPath?: string,
): Promise<StageManifest> {
  const target =
    manifestPath ??
    join(repoRoot, "evals", "magpie", "runtime", "stage.v1.json");
  const loaded = await loadStageManifest(target);
  if (loaded.status === "unresolved") {
    throw new Error(
      "Staging manifest has unresolved assets; run evals/magpie/runtime/prepare.sh and pin observed hashes before staging.",
    );
  }
  return loaded;
}

/** Default Docker inspector querying local Docker daemon and Compose. */
export function createDefaultDockerInspector(): DockerStageInspector {
  return {
    getHostInfo: async () => {
      const [{ stdout: versionOut }, { stdout: contextOut }] =
        await Promise.all([
          execFileAsync("docker", [
            "version",
            "--format",
            "{{.Server.Os}}/{{.Server.Arch}} {{.Server.Version}}",
          ]),
          execFileAsync("docker", ["context", "show"]),
        ]);
      await execFileAsync("docker", ["compose", "version"]);
      const [platform = "", dockerVersion = ""] = versionOut
        .trim()
        .split(/\s+/);
      return {
        platform,
        dockerVersion,
        composeAvailable: true,
        context: contextOut.trim(),
      };
    },
    inspectImage: async (imageRef) => {
      const { stdout } = await execFileAsync("docker", [
        "image",
        "inspect",
        "--format",
        "{{json .}}",
        imageRef,
      ]);
      return parseDockerImageInspectJson(stdout);
    },
  };
}

/** Default task verifier invoking `verify_task.py` offline. */
export function createDefaultTaskVerifier(
  repoRoot: string,
  getOfflineUvEnv: () => Promise<Record<string, string>>,
): StagedTaskVerifier {
  const scriptPath = join(
    repoRoot,
    "evals",
    "magpie",
    "outer",
    "verify_task.py",
  );
  return async (taskDir) => {
    const env = await getOfflineUvEnv();
    const { stdout } = await execFileAsync(
      "uv",
      [
        "run",
        "--offline",
        "--no-project",
        "--with",
        "harbor==0.30.0",
        "python",
        "-B",
        scriptPath,
        "--task-dir",
        taskDir,
        "--json",
      ],
      { env },
    );
    return VERIFY_TASK_JSON_SCHEMA.parse(JSON.parse(stdout));
  };
}

/** Verifies host Docker platform matches the pinned manifest with Compose. */
export async function verifyHostDockerPlatform(
  inspector: Readonly<DockerStageInspector>,
  expectedPlatform: string,
): Promise<DockerHostInfo> {
  const hostInfo = await inspector.getHostInfo();
  if (!hostInfo.composeAvailable || hostInfo.platform !== expectedPlatform) {
    throw new Error(
      `Host Docker platform mismatch: expected ${expectedPlatform} with Compose, got ${hostInfo.platform}.`,
    );
  }
  return hostInfo;
}
