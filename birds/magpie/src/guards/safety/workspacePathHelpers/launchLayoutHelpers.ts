import { lstat, realpath, stat } from "node:fs/promises";
import { basename, dirname, join, parse, resolve } from "node:path";
import { z } from "zod";
import {
  detectCaseInsensitive,
  getErrnoCodeFromError,
  getSafeRealDirectoryFromPath,
} from "../pathsGitHelpers/fsProbeHelpers.ts";
import { discoverGitRoots } from "../pathsGitHelpers/pathsGitHelpers.ts";
import type {
  CreateWorkspaceOptions,
  FileIdentity,
  Workspace,
  WorkspaceGitInfo,
} from "../safety.types.ts";

const _LAUNCH_NAME_PATTERN = /^launch(?:-[0-9a-f]{16})?$/;

const _WORKSPACE_INPUT_SCHEMA = z.object({
  cwd: z.string().min(1),
  packageDir: z.string().min(1),
});

/** Validates optional launch sibling directory (`home` or `tmp`) if present. */
async function _assertOptionalRealDir(
  options: Readonly<{ dirPath: string; label: string }>,
): Promise<void> {
  const { dirPath, label } = options;
  try {
    const stats = await lstat(dirPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      throw new Error(`${label} must be a real directory: ${dirPath}`);
    }
    if ((await realpath(dirPath)) !== dirPath) {
      throw new Error(`${label} canonical path drifted: ${dirPath}`);
    }
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) !== "ENOENT") {
      throw error;
    }
  }
}

type ValidatedLaunchLayout = {
  birdHome: string;
  birdHomeIdentity: FileIdentity;
  launchRoot: string;
  packageDir: string;
  childHome: string;
  tmpDir: string;
};

/** Validates `<birdHome>/launch[-16hex]/package` layout and derives roots. */
async function _buildValidatedLaunchLayout(
  packageDir: string,
): Promise<ValidatedLaunchLayout> {
  const realPackageDir = await getSafeRealDirectoryFromPath({
    path: packageDir,
    label: "packageDir",
  });
  if (basename(realPackageDir) !== "package") {
    throw new Error("packageDir must end with a package directory.");
  }
  const launchRoot = dirname(realPackageDir);
  if (!_LAUNCH_NAME_PATTERN.test(basename(launchRoot))) {
    throw new Error("packageDir parent must be launch or launch-<16 hex>.");
  }
  const birdHome = dirname(launchRoot);
  const { root } = parse(birdHome);
  if (birdHome === root) {
    throw new Error("Bird home must not be the filesystem root.");
  }
  const birdHomeStats = await lstat(birdHome, { bigint: true });
  const childHome = join(launchRoot, "home");
  const tmpDir = join(launchRoot, "tmp");
  await Promise.all([
    _assertOptionalRealDir({ dirPath: childHome, label: "childHome" }),
    _assertOptionalRealDir({ dirPath: tmpDir, label: "tmpDir" }),
  ]);
  return {
    birdHome,
    birdHomeIdentity: { dev: birdHomeStats.dev, ino: birdHomeStats.ino },
    launchRoot,
    packageDir: realPackageDir,
    childHome,
    tmpDir,
  };
}

/** Collects POSIX inode identities for discovered Git admin directories. */
async function _collectGitIdentities(
  git: Readonly<WorkspaceGitInfo>,
): Promise<FileIdentity[]> {
  if (git.status !== "repo") {
    return [];
  }
  const uniquePaths = Array.from(new Set([git.gitDir, git.gitCommonDir]));
  const statsList = await Promise.all(
    uniquePaths.map((dirPath) => {
      return lstat(dirPath, { bigint: true });
    }),
  );
  return statsList.map((entry) => {
    return { dev: entry.dev, ino: entry.ino };
  });
}

/**
 * Builds a validated `Workspace` snapshot with canonical cwd, bird-home and
 * launch layout, filesystem case sensitivity, and bounded Git roots.
 *
 * Called by `bindGuards` when initializing per-run guards.
 */
export async function createWorkspace(
  options: Readonly<CreateWorkspaceOptions>,
): Promise<Workspace> {
  const parsed = _WORKSPACE_INPUT_SCHEMA.safeParse(options);
  if (!parsed.success || parsed.data.cwd.includes("\0")) {
    throw new Error("Workspace requires valid cwd and packageDir paths.");
  }
  const lexicalCwd = resolve(parsed.data.cwd);
  const cwdStats = await stat(lexicalCwd);
  if (!cwdStats.isDirectory()) {
    throw new Error(`Workspace cwd is not a directory: ${lexicalCwd}`);
  }
  const canonicalCwd = await realpath(lexicalCwd);
  const [cwdBigStats, rootStats, layout, isCaseInsensitive, git] =
    await Promise.all([
      lstat(canonicalCwd, { bigint: true }),
      lstat(parse(canonicalCwd).root, { bigint: true }),
      _buildValidatedLaunchLayout(parsed.data.packageDir),
      detectCaseInsensitive(canonicalCwd),
      discoverGitRoots(canonicalCwd),
    ]);
  const gitIdentities = await _collectGitIdentities(git);
  return {
    cwd: canonicalCwd,
    lexicalCwd,
    cwdIdentity: { dev: cwdBigStats.dev, ino: cwdBigStats.ino },
    ...layout,
    isCaseInsensitive,
    git,
    gitIdentities,
    rootIdentity: { dev: rootStats.dev, ino: rootStats.ino },
  };
}
