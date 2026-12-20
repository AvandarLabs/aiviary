import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  getDockerMountTempRootFromEnv,
  getUvPythonInstallDirFromEnv,
} from "../supervisor/docker.ts";
import {
  L1_CLEANUP_RECOVERY_FILENAME,
  runLiveIsolationAndEnvControls,
} from "./l1Controls.ts";
import { buildOfflineStageUvEnv } from "./stageManifest.ts";
import {
  runDefaultHarborAdapterTests,
  runDefaultInnerControls,
} from "./stageInnerControls.ts";
import {
  prepareOfflineHarborUvCache,
  runDefaultForcedTimeoutControl,
} from "./stageTimeoutControl.ts";
import type {
  L1ControlVerdict,
  StageL1SuiteControls,
  StageManifest,
} from "./stageTypes.ts";

const MACOS_DOCKER_TMP_RE =
  /^\/(?:Users|home)\/[^/]+\/\.cache\/avandar-magpie-docker-tmp\/(.+)$/;
const PRIVATE_HOST_ROOT_RE = /^\/(?:Users|home|private\/(?:var|tmp))\//;

/** Options accepted by `runRequiredL1SuiteControls`. */
export type RunL1SuiteControlsOptions = {
  repoRoot: string;
  inputsDir: string;
  manifest: Readonly<StageManifest>;
  uvCacheDir?: string;
  uvPythonInstallDir?: string;
  upstream?: URL;
  toolPath?: string;
  dockerHost?: string;
  dockerComposePluginPath?: string;
  getOfflineUvEnv: () => Promise<Record<string, string>>;
  overrides?: Partial<StageL1SuiteControls>;
};

/** Options accepted by `createLazyOfflineHarborEnv`. */
export type LazyOfflineHarborEnvOptions = {
  inputsDir: string;
  manifest: Readonly<StageManifest>;
  overrideUvCacheDir?: string;
  uvPythonInstallDir?: string;
  toolPath?: string;
};

/** Builds the forced-timeout L1 control callback with forwarded options. */
function _createForcedTimeoutSuiteCheck(
  options: Readonly<RunL1SuiteControlsOptions>,
): () => Promise<L1ControlVerdict> {
  const override = options.overrides?.runForcedTimeoutControl;
  if (override !== undefined) {
    return () => {
      return override({
        toolPath: options.toolPath,
        dockerHost: options.dockerHost,
        dockerComposePluginPath: options.dockerComposePluginPath,
        uvPythonInstallDir: options.uvPythonInstallDir,
      });
    };
  }
  return () => {
    return runDefaultForcedTimeoutControl({
      repoRoot: options.repoRoot,
      inputsDir: options.inputsDir,
      manifest: options.manifest,
      uvCacheDir: options.uvCacheDir,
      uvPythonInstallDir: options.uvPythonInstallDir,
      upstream: options.upstream,
      toolPath: options.toolPath,
      dockerHost: options.dockerHost,
      dockerComposePluginPath: options.dockerComposePluginPath,
    });
  };
}

/** Builds the isolation, readability, env sterility, and denial L1 control. */
function _createIsolationAndEnvSuiteCheck(
  options: Readonly<RunL1SuiteControlsOptions>,
): () => Promise<L1ControlVerdict> {
  const override = options.overrides?.runIsolationAndEnvControls;
  if (override !== undefined) {
    return override;
  }
  return () => {
    return runLiveIsolationAndEnvControls({
      inputsDir: options.inputsDir,
      workspaceArchivePath: join(
        options.inputsDir,
        ...options.manifest.runtime.workspaceArchivePath.split("/"),
      ),
      innerImageId: options.manifest.runtime.innerImage.imageId,
      outerTaskImages: {
        "constraints-scheduling":
          options.manifest.tasks["constraints-scheduling"].image.imageId,
        "log-summary-date-ranges":
          options.manifest.tasks["log-summary-date-ranges"].image.imageId,
        "multi-source-data-merger":
          options.manifest.tasks["multi-source-data-merger"].image.imageId,
      },
      supervisorImageId: options.manifest.runtime.supervisorImage.imageId,
      repoRoot: options.repoRoot,
      dockerHost: options.dockerHost,
      dockerComposePluginPath: options.dockerComposePluginPath,
    });
  };
}

/** Builds the four required L1 suite control callbacks. */
function _buildL1SuiteChecks(
  options: Readonly<RunL1SuiteControlsOptions>,
): ReadonlyArray<readonly [string, () => Promise<L1ControlVerdict>]> {
  const overrides = options.overrides;
  return [
    [
      "inner offline controls",
      overrides?.runInnerControls ??
        (() => {
          return runDefaultInnerControls({
            repoRoot: options.repoRoot,
            inputsDir: options.inputsDir,
            imageDigest: options.manifest.runtime.innerImage.imageId,
          });
        }),
    ],
    [
      "Harbor adapter tests",
      overrides?.runHarborAdapterTests ??
        (() => {
          return runDefaultHarborAdapterTests(
            options.repoRoot,
            options.getOfflineUvEnv,
          );
        }),
    ],
    [
      "isolation, readability, env sterility, and denial controls",
      _createIsolationAndEnvSuiteCheck(options),
    ],
    ["forced-timeout Harbor control", _createForcedTimeoutSuiteCheck(options)],
  ];
}

/** Expands a root with its macOS `/private` alias without synchronous I/O. */
function _expandPlatformRootAliases(root: string): string[] {
  const normalized = resolve(root);
  if (
    normalized === "/tmp" ||
    normalized.startsWith("/tmp/") ||
    normalized.startsWith("/var/")
  ) {
    return [normalized, `/private${normalized}`];
  }
  if (
    normalized === "/private/tmp" ||
    normalized.startsWith("/private/tmp/") ||
    normalized.startsWith("/private/var/")
  ) {
    return [normalized, normalized.slice("/private".length)];
  }
  return [normalized];
}

/** Returns POSIX relative path when `target` is strictly inside `root`. */
function _relativeUnderRoot(root: string, target: string): string | undefined {
  const normalizedTarget = resolve(target);
  return _expandPlatformRootAliases(root)
    .map((candidate) => {
      const relativePath = relative(candidate, normalizedTarget);
      if (
        relativePath === "" ||
        relativePath.startsWith("..") ||
        isAbsolute(relativePath)
      ) {
        return undefined;
      }
      return relativePath.split(sep).join("/");
    })
    .find((relativePath): relativePath is string => {
      return relativePath !== undefined;
    });
}

/** Returns deduplicated real/env user home dirs for relative formatting. */
function _buildHomeRoots(explicitHome?: string): string[] {
  if (explicitHome !== undefined) {
    return [explicitHome];
  }
  const roots: string[] = [];
  try {
    const passwdHome = userInfo().homedir;
    if (passwdHome !== "") {
      roots.push(passwdHome);
    }
  } catch {
    // Fall back to os.homedir() when passwd lookup is unavailable.
  }
  const envHome = homedir();
  if (envHome !== "" && !roots.includes(envHome)) {
    roots.push(envHome);
  }
  return roots;
}

/**
 * Formats a retained L1 recovery record location with a logical root plus
 * relative record path (such as `$DOCKER_TMP/<dir>/cleanup-recovery.json`) so
 * CLI redaction preserves recovery details without leaking host paths.
 *
 * @param recoveryDir Retained L1 profile recovery directory.
 * @param options Optional root overrides for testing.
 * @returns Logical-root relative path to the retained cleanup record.
 */
export function formatL1RecoveryRecordLocation(
  recoveryDir: string,
  options: Readonly<{
    dockerTmpRoot?: string;
    osTmpDir?: string;
    homeDir?: string;
  }> = {},
): string {
  const recordPath = join(recoveryDir, L1_CLEANUP_RECOVERY_FILENAME);
  const relativeDockerTemp = _relativeUnderRoot(
    options.dockerTmpRoot ?? getDockerMountTempRootFromEnv(),
    recordPath,
  );
  if (relativeDockerTemp !== undefined) {
    return `$DOCKER_TMP/${relativeDockerTemp}`;
  }
  const normalizedPosix = resolve(recordPath).split(sep).join("/");
  const macosDockerTmp = MACOS_DOCKER_TMP_RE.exec(normalizedPosix);
  if (macosDockerTmp?.[1] !== undefined) {
    return `$DOCKER_TMP/${macosDockerTmp[1]}`;
  }
  const relativeTemp = _relativeUnderRoot(
    options.osTmpDir ?? tmpdir(),
    recordPath,
  );
  if (relativeTemp !== undefined) {
    return `$TMPDIR/${relativeTemp}`;
  }
  const relativeHome = _buildHomeRoots(options.homeDir)
    .map((homeRoot) => {
      return _relativeUnderRoot(homeRoot, recordPath);
    })
    .find((entry): entry is string => {
      return entry !== undefined;
    });
  if (relativeHome !== undefined) {
    return `~/${relativeHome}`;
  }
  if (PRIVATE_HOST_ROOT_RE.test(normalizedPosix)) {
    return `<redacted-root>/${normalizedPosix.split("/").slice(-3).join("/")}`;
  }
  return normalizedPosix;
}

/** Formats an L1 suite control failure message with retained recovery info. */
function _formatL1SuiteFailureMessage(
  label: string,
  verdict: Readonly<Extract<L1ControlVerdict, { ok: false }>>,
): string {
  const cleanup = verdict.unconfirmedCleanup;
  if (cleanup === undefined) {
    return `L1 ${label} failed (${verdict.reason}).`;
  }
  const recoveryLocation = formatL1RecoveryRecordLocation(cleanup.recoveryDir);
  return `L1 ${label} failed (${verdict.reason}; retained Compose project ${cleanup.projectName}; recovery record: ${recoveryLocation}).`;
}

/** Runs all required L1 suite controls (inner, Harbor, isolation, timeout). */
export async function runRequiredL1SuiteControls(
  options: Readonly<RunL1SuiteControlsOptions>,
): Promise<void> {
  const checks = _buildL1SuiteChecks(options);
  for (const [label, runCheck] of checks) {
    const verdict = await runCheck();
    if (!verdict.ok) {
      throw new Error(_formatL1SuiteFailureMessage(label, verdict));
    }
  }
}

/** Materializes one sterile offline Harbor uv env inside a temp root. */
async function _buildOfflineHarborEnvInRoot(
  stageTempRoot: string,
  options: Readonly<LazyOfflineHarborEnvOptions>,
): Promise<Record<string, string>> {
  const emptyHome = join(stageTempRoot, "home");
  await mkdir(emptyHome, { mode: 0o700 });
  const [uvCacheDir, uvPythonInstallDir] = await Promise.all([
    prepareOfflineHarborUvCache(
      stageTempRoot,
      options.inputsDir,
      options.manifest,
      options.overrideUvCacheDir,
    ),
    getUvPythonInstallDirFromEnv(
      options.uvPythonInstallDir !== undefined
        ? { explicit: options.uvPythonInstallDir }
        : {},
    ),
  ]);
  return buildOfflineStageUvEnv({
    emptyHome,
    uvCacheDir,
    uvPythonInstallDir,
    path: options.toolPath,
  });
}

/** Creates a lazy cached offline `uv` env backed by staged Harbor tar. */
export function createLazyOfflineHarborEnv(
  options: Readonly<LazyOfflineHarborEnvOptions>,
): {
  getEnv: () => Promise<Record<string, string>>;
  cleanup: () => Promise<void>;
} {
  let stageTempRoot: string | undefined;
  let envPromise: Promise<Record<string, string>> | undefined;
  return {
    getEnv: () => {
      if (envPromise !== undefined) {
        return envPromise;
      }
      envPromise = (async () => {
        stageTempRoot = await realpath(
          await mkdtemp(join(tmpdir(), "magpie-stage-uv-")),
        );
        await chmod(stageTempRoot, 0o700);
        return _buildOfflineHarborEnvInRoot(stageTempRoot, options);
      })();
      return envPromise;
    },
    cleanup: async () => {
      if (stageTempRoot !== undefined) {
        await rm(stageTempRoot, { recursive: true, force: true });
      }
    },
  };
}
