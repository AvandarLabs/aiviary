import { randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, normalize } from "node:path";
import {
  getErrnoCodeFromError,
  getSafeRealDirectoryFromPath,
} from "../../safety/pathsGitHelpers/fsProbeHelpers.ts";
import {
  areIdentitiesEqual,
  isPathWithin,
} from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity, Workspace } from "../../safety/safety.types.ts";
import type { RetainSpillIo } from "../shell.types.ts";

/** Exact filename pattern for pi bash output spill files. */
export const SPILL_FILENAME_PATTERN = /^pi-bash-[0-9a-f]{16}\.log$/;

const _PRIVATE_DIRECTORY_MODE = 0o700;

/** Fully defaulted filesystem operations used during spill retention. */
export type EffectiveSpillIo = {
  lstat: typeof lstat;
  open: typeof open;
  mkdir: typeof mkdir;
  unlink: typeof unlink;
  realpath: typeof realpath;
  generateId: () => string;
};

/** Verified launch temp directory and direct spill child path. */
export type ValidatedSourceLocation = {
  canonicalTempDirectory: string;
  tempDirectoryIdentity: FileIdentity;
  canonicalSourcePath: string;
};

type PrivateDirectoryCheckOptions = {
  directoryPath: string;
  label: string;
  lstatFunction: typeof lstat;
  realpathFunction: typeof realpath;
};

type FindValidatedSourceOptions = {
  workspace: Workspace;
  sourceDirectory: string;
  fileName: string;
  lstatFunction: typeof lstat;
};

/**
 * Returns injected filesystem operations filled with Node defaults.
 *
 * Called by `retainSpill` to prepare I/O dependencies.
 */
export function makeSpillIoFromOverrides(
  io: Readonly<RetainSpillIo> = {},
): EffectiveSpillIo {
  const {
    lstat: lstatFn = lstat,
    open: openFn = open,
    mkdir: mkdirFn = mkdir,
    unlink: unlinkFn = unlink,
    realpath: realpathFn = realpath,
    generateId = () => {
      return randomBytes(16).toString("hex");
    },
  } = io;
  return {
    lstat: lstatFn,
    open: openFn,
    mkdir: mkdirFn,
    unlink: unlinkFn,
    realpath: realpathFn,
    generateId,
  };
}

/**
 * Validates absolute spill source syntax and exact pi-bash basename.
 *
 * Called by `retainSpill` before touching the filesystem.
 */
export function validateSpillSourceSyntax(source: string): {
  sourceDirectory: string;
  fileName: string;
} {
  if (source.includes("\0") || !isAbsolute(source)) {
    throw new Error("Spill source must be a clean absolute path.");
  }
  const hasDotSegments = source.split(/[/\\]/).some((segment) => {
    return segment === "." || segment === "..";
  });
  if (hasDotSegments || normalize(source) !== source) {
    throw new Error("Spill source must not contain traversal or alias parts.");
  }
  const fileName = basename(source);
  if (!SPILL_FILENAME_PATTERN.test(fileName)) {
    throw new Error("Spill filename does not match pi-bash spill pattern.");
  }
  return { sourceDirectory: dirname(source), fileName };
}

/** Verifies a directory is real, owned by current user, 0700, canonical. */
async function _assertPrivateDirectory(
  options: Readonly<PrivateDirectoryCheckOptions>,
): Promise<FileIdentity> {
  const stats = await options.lstatFunction(options.directoryPath, {
    bigint: true,
  });
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Unsafe ${options.label}: must be a real directory.`);
  }
  if (typeof process.getuid === "function") {
    if (stats.uid !== BigInt(process.getuid())) {
      throw new Error(`Unsafe ${options.label}: unexpected owner.`);
    }
  }
  const modeBits = Number(stats.mode & 0o7777n);
  if ((modeBits & 0o6077) !== 0 || (modeBits & 0o700) !== 0o700) {
    throw new Error(`Unsafe ${options.label}: permissions must be 0700.`);
  }
  const canonicalPath = await options.realpathFunction(options.directoryPath);
  if (canonicalPath !== options.directoryPath) {
    throw new Error(`Unsafe ${options.label}: canonical path drifted.`);
  }
  return { dev: stats.dev, ino: stats.ino };
}

/** Verifies launch root, workspace temp dir, and source parent directory. */
async function _getLaunchTempDirectory(
  options: Readonly<{ workspace: Workspace; sourceDirectory: string }>,
): Promise<string> {
  const [
    canonicalLaunchRoot,
    canonicalTempDirectory,
    canonicalSourceDirectory,
  ] = await Promise.all([
    getSafeRealDirectoryFromPath({
      path: options.workspace.launchRoot,
      label: "launch",
    }),
    getSafeRealDirectoryFromPath({
      path: options.workspace.tmpDir,
      label: "tmpDir",
    }),
    getSafeRealDirectoryFromPath({
      path: options.sourceDirectory,
      label: "spillSourceDirectory",
    }),
  ]);
  const expectedTempDirectory = join(canonicalLaunchRoot, "tmp");
  if (
    canonicalTempDirectory !== expectedTempDirectory ||
    canonicalTempDirectory !== options.workspace.tmpDir
  ) {
    throw new Error("Workspace temp directory drifted from launch layout.");
  }
  if (canonicalSourceDirectory !== canonicalTempDirectory) {
    throw new Error("Spill source is outside the verified launch temp dir.");
  }
  return canonicalTempDirectory;
}

/**
 * Verifies `source` is a direct child of the validated launch temp dir.
 *
 * Called by `retainSpill` before opening the source file.
 */
export async function getValidatedSourceLocation(
  options: Readonly<FindValidatedSourceOptions>,
): Promise<ValidatedSourceLocation> {
  const canonicalTempDirectory = await _getLaunchTempDirectory({
    workspace: options.workspace,
    sourceDirectory: options.sourceDirectory,
  });
  const tempDirectoryStats = await options.lstatFunction(
    canonicalTempDirectory,
    { bigint: true },
  );
  if (
    tempDirectoryStats.isSymbolicLink() ||
    !tempDirectoryStats.isDirectory()
  ) {
    throw new Error("Launch temp directory is no longer a real directory.");
  }
  return {
    canonicalTempDirectory,
    tempDirectoryIdentity: {
      dev: tempDirectoryStats.dev,
      ino: tempDirectoryStats.ino,
    },
    canonicalSourcePath: join(canonicalTempDirectory, options.fileName),
  };
}

/** Validates bird home identity and private `<birdHome>/guards` directory. */
async function _getValidatedGuardsDirectory(
  options: Readonly<{ workspace: Workspace; io: EffectiveSpillIo }>,
): Promise<string> {
  const canonicalBirdHome = await getSafeRealDirectoryFromPath({
    path: options.workspace.birdHome,
    label: "birdHome",
  });
  const birdHomeStats = await options.io.lstat(canonicalBirdHome, {
    bigint: true,
  });
  if (
    !areIdentitiesEqual({
      left: { dev: birdHomeStats.dev, ino: birdHomeStats.ino },
      right: options.workspace.birdHomeIdentity,
    })
  ) {
    throw new Error("Unsafe birdHome: directory identity drifted.");
  }
  const guardsDirectory = join(canonicalBirdHome, "guards");
  if (
    isPathWithin({
      parent: options.workspace.launchRoot,
      child: guardsDirectory,
      isCaseInsensitive: options.workspace.isCaseInsensitive,
    })
  ) {
    throw new Error("Unsafe guards storage inside launch root.");
  }
  await _assertPrivateDirectory({
    directoryPath: guardsDirectory,
    label: "guards directory",
    lstatFunction: options.io.lstat,
    realpathFunction: options.io.realpath,
  });
  return guardsDirectory;
}

/** Creates and validates `<runDirectory>/spills` at mode `0700`. */
async function _ensureSpillsSubdirectory(
  options: Readonly<{ canonicalRunDirectory: string; io: EffectiveSpillIo }>,
): Promise<string> {
  const spillsDirectory = join(options.canonicalRunDirectory, "spills");
  try {
    await options.io.mkdir(spillsDirectory, { mode: _PRIVATE_DIRECTORY_MODE });
  } catch (error: unknown) {
    if (getErrnoCodeFromError(error) !== "EEXIST") {
      throw new Error("Failed to create private spills directory.", {
        cause: error,
      });
    }
  }
  const canonicalSpillsDirectory = await getSafeRealDirectoryFromPath({
    path: spillsDirectory,
    label: "spillsDirectory",
  });
  if (canonicalSpillsDirectory !== spillsDirectory) {
    throw new Error("Unsafe spills directory: canonical path drifted.");
  }
  await _assertPrivateDirectory({
    directoryPath: spillsDirectory,
    label: "spills directory",
    lstatFunction: options.io.lstat,
    realpathFunction: options.io.realpath,
  });
  return spillsDirectory;
}

/**
 * Validates `<birdHome>/guards/<run>/` and ensures a private `spills/` dir.
 *
 * Called by `retainSpill` after the source file is opened and verified.
 */
export async function ensureValidatedSpillsDirectory(
  options: Readonly<{
    workspace: Workspace;
    runDirectory: string;
    io: EffectiveSpillIo;
  }>,
): Promise<string> {
  const guardsDirectory = await _getValidatedGuardsDirectory({
    workspace: options.workspace,
    io: options.io,
  });
  const canonicalRunDirectory = await getSafeRealDirectoryFromPath({
    path: options.runDirectory,
    label: "runDirectory",
  });
  if (dirname(canonicalRunDirectory) !== guardsDirectory) {
    throw new Error("Run directory must reside directly under bird guards.");
  }
  await _assertPrivateDirectory({
    directoryPath: canonicalRunDirectory,
    label: "run directory",
    lstatFunction: options.io.lstat,
    realpathFunction: options.io.realpath,
  });
  return _ensureSpillsSubdirectory({ canonicalRunDirectory, io: options.io });
}

/** Validates that a spill source stat snapshot is a regular owned file. */
function _assertSourceStatsRegular(
  options: Readonly<{ stats: BigIntStats; stageLabel: string }>,
): void {
  const { stats, stageLabel } = options;
  if (stats.isSymbolicLink() || !stats.isFile() || stats.nlink !== 1n) {
    throw new Error(
      `Spill source is not an unlinked regular file (${stageLabel}).`,
    );
  }
  if (typeof process.getuid === "function") {
    if (stats.uid !== BigInt(process.getuid())) {
      throw new Error(`Spill source owner mismatch (${stageLabel}).`);
    }
  }
}

/**
 * Verifies two spill source stat snapshots match in identity and metadata.
 *
 * Called by `openValidatedSourceFile` and `retainSpill` post-stream checks.
 */
export function assertSourceStatsMatch(
  options: Readonly<{
    beforeStats: BigIntStats;
    afterStats: BigIntStats;
    stageLabel: string;
  }>,
): void {
  const { beforeStats, afterStats, stageLabel } = options;
  _assertSourceStatsRegular({ stats: afterStats, stageLabel });
  if (
    afterStats.dev !== beforeStats.dev ||
    afterStats.ino !== beforeStats.ino ||
    afterStats.size !== beforeStats.size ||
    afterStats.mode !== beforeStats.mode ||
    afterStats.mtimeNs !== beforeStats.mtimeNs ||
    afterStats.ctimeNs !== beforeStats.ctimeNs
  ) {
    throw new Error(
      `Spill source identity changed concurrently (${stageLabel}).`,
    );
  }
}

/**
 * Opens a validated source file with no-follow and verifies live stats.
 *
 * Called by `retainSpill` before creating destination storage.
 */
export async function openValidatedSourceFile(
  options: Readonly<{ canonicalSourcePath: string; io: EffectiveSpillIo }>,
): Promise<{ sourceHandle: FileHandle; openedStats: BigIntStats }> {
  const beforeStats = await options.io.lstat(options.canonicalSourcePath, {
    bigint: true,
  });
  _assertSourceStatsRegular({ stats: beforeStats, stageLabel: "before open" });
  const sourceHandle = await options.io.open(
    options.canonicalSourcePath,
    fsConstants.O_RDONLY |
      fsConstants.O_NOFOLLOW |
      (fsConstants.O_NONBLOCK ?? 0),
  );
  try {
    const openedStats = await sourceHandle.stat({ bigint: true });
    assertSourceStatsMatch({
      beforeStats,
      afterStats: openedStats,
      stageLabel: "opened handle",
    });
    return { sourceHandle, openedStats };
  } catch (error: unknown) {
    await sourceHandle.close();
    throw error;
  }
}
