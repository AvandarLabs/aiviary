import { lstat, realpath } from "node:fs/promises";
import { getSafeRealDirectoryFromPath } from "../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import { areIdentitiesEqual } from "../../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  FileIdentity,
  Workspace,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";

/** Filesystem operations required to verify a live bird-home directory. */
export type BirdHomeIo = {
  lstat?: typeof lstat;
  realpath?: typeof realpath;
};

/** Verifies canonical bird-home path and inode identity against expected. */
async function _verifyBirdHomeIdentity(
  options: Readonly<{
    birdHome: string;
    expectedIdentity: FileIdentity;
    pathDriftMessage: string;
    identityDriftMessage: string;
  }>,
): Promise<void> {
  const canonicalHome = await getSafeRealDirectoryFromPath({
    path: options.birdHome,
    label: "birdHome",
  });
  if (canonicalHome !== options.birdHome) {
    throw new Error(options.pathDriftMessage);
  }
  const stats = await lstat(canonicalHome, { bigint: true });
  if (
    stats.isSymbolicLink() ||
    !stats.isDirectory() ||
    !areIdentitiesEqual({
      left: { dev: stats.dev, ino: stats.ino },
      right: options.expectedIdentity,
    })
  ) {
    throw new Error(options.identityDriftMessage);
  }
}

/** Verifies `workspace.birdHome` canonical path and inode identity. */
export async function assertBirdHomeIntact(
  workspace: Readonly<Workspace>,
): Promise<void> {
  if (workspace.birdHomeIdentity === undefined) {
    throw new Error("Bird home identity drifted.");
  }
  await _verifyBirdHomeIdentity({
    birdHome: workspace.birdHome,
    expectedIdentity: workspace.birdHomeIdentity,
    pathDriftMessage: "Bird home canonical path drifted.",
    identityDriftMessage: "Bird home identity drifted.",
  });
}

/** Verifies an existing `birdHomeIdentity` on `scope` has not drifted. */
export async function assertBirdHomeIntactIfPresent(
  scope: Readonly<WorkspaceScope>,
): Promise<void> {
  if (scope.birdHomeIdentity === undefined) {
    return;
  }
  await _verifyBirdHomeIdentity({
    birdHome: scope.birdHome,
    expectedIdentity: scope.birdHomeIdentity,
    pathDriftMessage: "Unsafe birdHome: canonical path drifted.",
    identityDriftMessage: "Unsafe birdHome: directory identity drifted.",
  });
}

/**
 * Verifies canonical owned `birdHome` matches captured `birdHomeIdentity`,
 * ownership, and non-world-writable directory permissions.
 */
export async function assertOwnedBirdHome(
  options: Readonly<{
    scope: WorkspaceScope;
    io?: Readonly<BirdHomeIo>;
    missingIdentityMessage?: string;
  }>,
): Promise<string> {
  const { scope } = options;
  if (scope.birdHomeIdentity === undefined) {
    throw new Error(
      options.missingIdentityMessage ??
        "Planning storage requires an existing validated birdHome.",
    );
  }
  const lstatFn = options.io?.lstat ?? lstat;
  const realpathFn = options.io?.realpath ?? realpath;
  const canonicalHome = await getSafeRealDirectoryFromPath({
    path: scope.birdHome,
    label: "birdHome",
  });
  const liveRealHome = await realpathFn(scope.birdHome);
  if (canonicalHome !== scope.birdHome || liveRealHome !== scope.birdHome) {
    throw new Error("Unsafe birdHome: canonical path drifted.");
  }
  const stats = await lstatFn(canonicalHome, { bigint: true });
  const modeBits = Number(stats.mode & 0o7777n);
  if (
    stats.isSymbolicLink() ||
    !stats.isDirectory() ||
    (typeof process.getuid === "function" &&
      stats.uid !== BigInt(process.getuid())) ||
    ((modeBits & 0o002) !== 0 && (modeBits & 0o1000) === 0) ||
    !areIdentitiesEqual({
      left: { dev: stats.dev, ino: stats.ino },
      right: scope.birdHomeIdentity,
    })
  ) {
    throw new Error(
      "Unsafe birdHome: owner, permissions, or identity drifted.",
    );
  }
  return canonicalHome;
}
