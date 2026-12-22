import type { BigIntStats } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { getSafeRealDirectoryFromPath } from "../../safety/pathsGitHelpers/fsProbeHelpers.ts";
import {
  areIdentitiesEqual,
  isPathWithin,
} from "../../safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type { FileIdentity, Workspace } from "../../safety/safety.types.ts";

const _PRIVATE_FILE_MODE = 0o600;
const _RUN_DIRECTORY_NAME_PATTERN = /^run-[0-9a-f]{16,64}$/;

/** Optional filesystem probes injected for private guard storage checks. */
export type PrivateStorageIo = {
  lstat?: typeof lstat;
  realpath?: typeof realpath;
};

/** Verified identities for a private `<birdHome>/guards/run-<id>/` chain. */
export type ValidatedPrivateRunDirectory = {
  birdHome: string;
  guardsDirectory: string;
  guardsDirectoryIdentity: FileIdentity;
  runDirectory: string;
  runDirectoryIdentity: FileIdentity;
};

type AssertPrivateDirectoryOptions = {
  directoryPath: string;
  label: string;
  expectedIdentity?: Readonly<FileIdentity>;
  io?: Readonly<PrivateStorageIo>;
};

type AssertPrivateRegularFileStatsOptions = {
  stats: BigIntStats;
  label: string;
  expectedIdentity?: Readonly<FileIdentity>;
  expectedSize?: bigint;
};

type AssertSafePrivateGuardsDirectoryOptions = {
  workspace: Workspace;
  birdHome: string;
  expectedGuardsIdentity?: Readonly<FileIdentity>;
  io?: Readonly<PrivateStorageIo>;
};

type AssertValidatedPrivateRunDirectoryOptions = {
  workspace: Workspace;
  runDirectory: string;
  expectedRunDirectoryIdentity: Readonly<FileIdentity>;
  expectedGuardsIdentity?: Readonly<FileIdentity>;
  io?: Readonly<PrivateStorageIo>;
};

/**
 * Verifies that `directoryPath` is a real, owned, canonical `0700` directory
 * and optionally matches `expectedIdentity`.
 *
 * Shared by checkpoint creation, evidence ledger I/O, and spill verification.
 */
export async function assertPrivateRealDirectory(
  options: Readonly<AssertPrivateDirectoryOptions>,
): Promise<FileIdentity> {
  const lstatFunction = options.io?.lstat ?? lstat;
  const realpathFunction = options.io?.realpath ?? realpath;
  const stats = await lstatFunction(options.directoryPath, { bigint: true });
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new Error(`Unsafe ${options.label}: must be a real directory.`);
  }
  if (typeof process.getuid === "function") {
    if (stats.uid !== BigInt(process.getuid())) {
      throw new Error(`Unsafe ${options.label}: unexpected directory owner.`);
    }
  }
  const modeBits = Number(stats.mode & 0o7777n);
  if ((modeBits & 0o6077) !== 0 || (modeBits & 0o700) !== 0o700) {
    throw new Error(
      `Unsafe ${options.label}: directory permissions must be 0700.`,
    );
  }
  const canonicalPath = await realpathFunction(options.directoryPath);
  if (canonicalPath !== options.directoryPath) {
    throw new Error(`Unsafe ${options.label}: canonical path drifted.`);
  }
  const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
  if (
    options.expectedIdentity !== undefined &&
    !areIdentitiesEqual({ left: identity, right: options.expectedIdentity })
  ) {
    throw new Error(`Unsafe ${options.label}: directory identity drifted.`);
  }
  return identity;
}

/**
 * Verifies stat metadata for a private `0600` single-link regular file owned
 * by the current user, with optional identity and exact byte-size checks.
 *
 * Used by evidence ledger writers, readers, and spill/manifest checks.
 */
export function assertPrivateRegularFileStats(
  options: Readonly<AssertPrivateRegularFileStatsOptions>,
): FileIdentity {
  const { stats, label, expectedIdentity, expectedSize } = options;
  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new Error(`Unsafe ${label}: must be a regular file.`);
  }
  if (stats.nlink !== 1n) {
    throw new Error(`Unsafe ${label}: expected a single hard link.`);
  }
  if (typeof process.getuid === "function") {
    if (stats.uid !== BigInt(process.getuid())) {
      throw new Error(`Unsafe ${label}: unexpected file owner.`);
    }
  }
  const modeBits = Number(stats.mode & 0o7777n);
  if (modeBits !== _PRIVATE_FILE_MODE) {
    throw new Error(`Unsafe ${label}: file permissions must be 0600.`);
  }
  const identity: FileIdentity = { dev: stats.dev, ino: stats.ino };
  if (
    expectedIdentity !== undefined &&
    !areIdentitiesEqual({ left: identity, right: expectedIdentity })
  ) {
    throw new Error(`Unsafe ${label}: file identity mismatch.`);
  }
  if (expectedSize !== undefined && stats.size !== expectedSize) {
    throw new Error(`Unsafe ${label}: unexpected byte count.`);
  }
  return identity;
}

/** Verifies canonical owned `birdHome` matches captured `birdHomeIdentity`. */
async function _assertOwnedBirdHome(
  options: Readonly<{
    workspace: Workspace;
    io?: Readonly<PrivateStorageIo>;
  }>,
): Promise<string> {
  const lstatFunction = options.io?.lstat ?? lstat;
  const canonicalBirdHome = await getSafeRealDirectoryFromPath({
    path: options.workspace.birdHome,
    label: "birdHome",
  });
  if (canonicalBirdHome !== options.workspace.birdHome) {
    throw new Error("Unsafe birdHome: canonical path drifted.");
  }
  const homeStats = await lstatFunction(canonicalBirdHome, { bigint: true });
  if (homeStats.isSymbolicLink() || !homeStats.isDirectory()) {
    throw new Error("Unsafe birdHome: must be a real directory.");
  }
  if (typeof process.getuid === "function") {
    if (homeStats.uid !== BigInt(process.getuid())) {
      throw new Error("Unsafe birdHome: unexpected directory owner.");
    }
  }
  if (
    !areIdentitiesEqual({
      left: { dev: homeStats.dev, ino: homeStats.ino },
      right: options.workspace.birdHomeIdentity,
    })
  ) {
    throw new Error("Unsafe birdHome: directory identity drifted.");
  }
  return canonicalBirdHome;
}

/** Verifies `guards` resides outside `launchRoot` and is a private 0700 dir. */
async function _assertSafePrivateGuardsDirectory(
  options: Readonly<AssertSafePrivateGuardsDirectoryOptions>,
): Promise<{ guardsDirectory: string; guardsDirectoryIdentity: FileIdentity }> {
  const guardsDirectory = join(options.birdHome, "guards");
  if (
    isPathWithin({
      parent: options.workspace.launchRoot,
      child: guardsDirectory,
      isCaseInsensitive: options.workspace.isCaseInsensitive,
    })
  ) {
    throw new Error("Unsafe guard storage: cannot reside inside launch root.");
  }
  const guardsDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: guardsDirectory,
    label: "guards directory",
    expectedIdentity: options.expectedGuardsIdentity,
    io: options.io,
  });
  return { guardsDirectory, guardsDirectoryIdentity };
}

/**
 * Validates canonical owned `birdHome`, private `0700` `<birdHome>/guards`,
 * and the captured private `0700` `<guards>/run-<id>` directory identities.
 *
 * Called before and after private evidence ledger I/O.
 */
export async function assertValidatedPrivateRunDirectory(
  options: Readonly<AssertValidatedPrivateRunDirectoryOptions>,
): Promise<ValidatedPrivateRunDirectory> {
  const birdHome = await _assertOwnedBirdHome({
    workspace: options.workspace,
    io: options.io,
  });
  const { guardsDirectory, guardsDirectoryIdentity } =
    await _assertSafePrivateGuardsDirectory({
      workspace: options.workspace,
      birdHome,
      expectedGuardsIdentity: options.expectedGuardsIdentity,
      io: options.io,
    });
  if (
    dirname(options.runDirectory) !== guardsDirectory ||
    !_RUN_DIRECTORY_NAME_PATTERN.test(basename(options.runDirectory))
  ) {
    throw new Error(
      "Unsafe run directory: must reside directly under bird guards.",
    );
  }
  const runDirectoryIdentity = await assertPrivateRealDirectory({
    directoryPath: options.runDirectory,
    label: "run directory",
    expectedIdentity: options.expectedRunDirectoryIdentity,
    io: options.io,
  });
  return {
    birdHome,
    guardsDirectory,
    guardsDirectoryIdentity,
    runDirectory: options.runDirectory,
    runDirectoryIdentity,
  };
}
