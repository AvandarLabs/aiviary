import { lstat, realpath } from "node:fs/promises";
import { getErrorCode } from "../../shared/fsNoFollow.ts";
import {
  createDockerMountTempDir,
  getCanonicalDockerMountTempRootFromEnv,
  getDockerMountTempRootFromEnv,
} from "../../supervisor/docker.ts";
import type { ResolveDockerMountTempRootOptions } from "../../supervisor/docker.ts";
import { assertSafeDockerBindPath } from "./gradingResourceTrackingHelpers.ts";

/**
 * Rejects if a symlink or non-dir macOS cache leaf selects `stagingMountRoot`.
 */
async function _rejectIfSymlinkedDarwinRootSelected(
  stagingMountRoot: string,
  lexicalDarwinRoot: string,
  isSymlink: boolean,
): Promise<void> {
  const resolvedLexical = isSymlink
    ? await realpath(lexicalDarwinRoot).catch(() => {
        return undefined;
      })
    : undefined;
  if (
    stagingMountRoot === lexicalDarwinRoot ||
    (resolvedLexical !== undefined && stagingMountRoot === resolvedLexical)
  ) {
    throw new Error(
      `Dedicated macOS grading staging root must be a regular non-symlink directory: ${lexicalDarwinRoot}`,
    );
  }
}

/** Checks whether `stagingMountRoot` selects the dedicated macOS cache root. */
async function _isDedicatedDarwinStagingRoot(
  stagingMountRoot: string,
  platform: NodeJS.Platform,
  rootOptions?: Readonly<ResolveDockerMountTempRootOptions>,
): Promise<boolean> {
  if (platform !== "darwin") {
    return false;
  }
  const lexicalDarwinRoot = getDockerMountTempRootFromEnv({
    ...rootOptions,
    platform,
  });
  const lexicalStats = await lstat(lexicalDarwinRoot).catch(
    (error: unknown) => {
      return getErrorCode(error) === "ENOENT"
        ? undefined
        : Promise.reject(error);
    },
  );
  if (
    lexicalStats !== undefined &&
    (lexicalStats.isSymbolicLink() || !lexicalStats.isDirectory())
  ) {
    await _rejectIfSymlinkedDarwinRootSelected(
      stagingMountRoot,
      lexicalDarwinRoot,
      lexicalStats.isSymbolicLink(),
    );
    return false;
  }
  return (
    stagingMountRoot ===
    getCanonicalDockerMountTempRootFromEnv({ ...rootOptions, platform })
  );
}

/**
 * Creates a fresh per-attempt host staging directory under the trusted
 * canonical mount root for `dockerGrader` to bind-mount into grading
 * containers.
 *
 * @param options Fixture ID, optional canonical mount root, and test overrides.
 * @returns Canonical path to the newly created staging directory.
 */
export async function createGradingStageRoot(
  options: Readonly<{
    fixtureId: string;
    stagingMountRoot?: string;
    rootOptions?: Readonly<ResolveDockerMountTempRootOptions>;
  }>,
): Promise<string> {
  const { fixtureId, stagingMountRoot, rootOptions } = options;
  const prefix = `magpie-grade-${fixtureId}-`;
  const platform = rootOptions?.platform ?? process.platform;
  if (stagingMountRoot === undefined) {
    if (rootOptions === undefined) {
      return createDockerMountTempDir(prefix);
    }
    return createDockerMountTempDir(prefix, {
      baseDir: getDockerMountTempRootFromEnv(rootOptions),
      ensurePrivateBase: platform === "darwin",
    });
  }
  assertSafeDockerBindPath(stagingMountRoot, "stagingMountRoot");
  // Enforce private 0o700 permissions whenever the dedicated macOS cache root
  // is selected, while preserving modes on pre-existing Linux temp parents.
  if (
    await _isDedicatedDarwinStagingRoot(stagingMountRoot, platform, rootOptions)
  ) {
    return createDockerMountTempDir(prefix, {
      baseDir: stagingMountRoot,
      ensurePrivateBase: true,
    });
  }
  const exists = await lstat(stagingMountRoot)
    .then(() => {
      return true;
    })
    .catch((error: unknown) => {
      return getErrorCode(error) === "ENOENT" ? false : Promise.reject(error);
    });
  if (exists) {
    return createDockerMountTempDir(prefix, {
      baseDir: stagingMountRoot,
      ensurePrivateBase: false,
    });
  }
  throw new Error(
    `Configured grading staging mount root does not exist: ${stagingMountRoot}`,
  );
}
