import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { assertPrivateRealDirectory } from "../../guards/checkpoint/storageHelpers/privateDirectoryHelpers.ts";
import { assertCapturedScopeIntact } from "../../guards/checkpoint/treeIdentity/treeIdentityHelpers.ts";
import {
  detectCaseInsensitive,
  getErrnoCodeFromError,
  getSafeRealDirectoryFromPath,
  normalizeDarwinAliasPrefix,
} from "../../guards/safety/pathsGitHelpers/fsProbeHelpers.ts";
import {
  areIdentitiesEqual,
  isPathWithin,
} from "../../guards/safety/pathsWalkHelpers/pathLexicalHelpers.ts";
import type {
  FileIdentity,
  WorkspaceScope,
} from "../../guards/safety/safety.types.ts";
import type { WorkspaceCwdScope } from "../../guards/safety/workspacePathHelpers/launchLayoutHelpers.ts";
import type { InspectedHomePrefix } from "./workspace.types.ts";
import { collectPrefixIdentities } from "./workspaceHomePrefixHelpers.ts";

const _PRIVATE_DIR_MODE = 0o700;

/** Validates that resolved cwd Git state is usable for read-only planning. */
export function assertPlanningCwdGitValid(
  cwdScope: Readonly<WorkspaceCwdScope>,
): void {
  if (cwdScope.git.status === "error") {
    throw new Error(cwdScope.git.reason);
  }
  if (cwdScope.git.status !== "repo") {
    return;
  }
  const { gitDir, gitCommonDir, topLevel } = cwdScope.git;
  const isCaseInsensitive = cwdScope.isCaseInsensitive;
  if (
    isPathWithin({ parent: gitDir, child: cwdScope.cwd, isCaseInsensitive }) ||
    isPathWithin({
      parent: gitCommonDir,
      child: cwdScope.cwd,
      isCaseInsensitive,
    })
  ) {
    throw new Error(
      "Planning workspace cwd must not reside inside a Git admin directory.",
    );
  }
  if (
    !isPathWithin({ parent: topLevel, child: cwdScope.cwd, isCaseInsensitive })
  ) {
    throw new Error("Planning workspace cwd lies outside its Git top-level.");
  }
}

/** Collects boundary roots and target identities that home may not overlap. */
async function _collectProtectedBoundaryRoots(
  cwdScope: Readonly<WorkspaceCwdScope>,
): Promise<{
  roots: string[];
  targetIdentities: FileIdentity[];
  ancestorIdentities: FileIdentity[];
}> {
  const darwinLexicalCwd = await normalizeDarwinAliasPrefix(
    cwdScope.lexicalCwd,
  );
  const canonicalRoots = [
    cwdScope.cwd,
    ...(cwdScope.git.status === "repo"
      ? [cwdScope.git.topLevel, cwdScope.git.gitDir, cwdScope.git.gitCommonDir]
      : []),
  ];
  const roots = Array.from(
    new Set([...canonicalRoots, cwdScope.lexicalCwd, darwinLexicalCwd]),
  );
  const targetIdentities: FileIdentity[] = [
    cwdScope.cwdIdentity,
    ...cwdScope.gitIdentities,
  ];
  if (cwdScope.git.status === "repo") {
    const topStats = await lstat(cwdScope.git.topLevel, { bigint: true });
    targetIdentities.push({ dev: topStats.dev, ino: topStats.ino });
  }
  const ancestorGroups = await Promise.all(
    canonicalRoots.map((rootPath) => {
      return collectPrefixIdentities(rootPath);
    }),
  );
  return {
    roots,
    targetIdentities,
    ancestorIdentities: ancestorGroups.flat(),
  };
}

/** Checks inode-level nested or inverse overlap against protected roots. */
function _hasBoundaryIdentityOverlap(
  options: Readonly<{
    existingHomeIdentity: FileIdentity | undefined;
    existingPrefixIdentities: readonly FileIdentity[];
    targetIdentities: readonly FileIdentity[];
    ancestorIdentities: readonly FileIdentity[];
  }>,
): boolean {
  const hasNested = options.existingPrefixIdentities.some((prefixIdentity) => {
    return options.targetIdentities.some((targetIdentity) => {
      return areIdentitiesEqual({
        left: prefixIdentity,
        right: targetIdentity,
      });
    });
  });
  const hasInverse =
    options.existingHomeIdentity !== undefined &&
    options.ancestorIdentities.some((ancestorIdentity) => {
      return areIdentitiesEqual({
        left: options.existingHomeIdentity,
        right: ancestorIdentity,
      });
    });
  return hasNested || hasInverse;
}

/** Checks whether `candidateCanonicalHome` overlaps any boundary root path. */
function _hasBoundaryPathOverlap(
  options: Readonly<{
    roots: readonly string[];
    candidateCanonicalHome: string;
    isCaseInsensitive: boolean;
  }>,
): boolean {
  const { roots, candidateCanonicalHome, isCaseInsensitive } = options;
  return roots.some((boundaryRoot) => {
    return (
      isPathWithin({
        parent: boundaryRoot,
        child: candidateCanonicalHome,
        isCaseInsensitive,
      }) ||
      isPathWithin({
        parent: candidateCanonicalHome,
        child: boundaryRoot,
        isCaseInsensitive,
      })
    );
  });
}

/** Rejects bidirectional path and identity overlaps between home and roots. */
export async function assertNoRootOverlap(
  options: Readonly<{
    cwdScope: WorkspaceCwdScope;
    candidateCanonicalHome: string;
    canonicalExistingPrefix: string;
    existingHomeIdentity: FileIdentity | undefined;
    existingPrefixIdentities: readonly FileIdentity[];
  }>,
): Promise<void> {
  const homeCaseInsensitive = await detectCaseInsensitive(
    options.canonicalExistingPrefix,
  );
  const isCaseInsensitive =
    options.cwdScope.isCaseInsensitive || homeCaseInsensitive;
  const boundaries = await _collectProtectedBoundaryRoots(options.cwdScope);
  if (
    _hasBoundaryPathOverlap({
      roots: boundaries.roots,
      candidateCanonicalHome: options.candidateCanonicalHome,
      isCaseInsensitive,
    })
  ) {
    throw new Error(
      "Bird home must not overlap workspace cwd, repository, or Git admin roots.",
    );
  }
  if (
    _hasBoundaryIdentityOverlap({
      existingHomeIdentity: options.existingHomeIdentity,
      existingPrefixIdentities: options.existingPrefixIdentities,
      targetIdentities: boundaries.targetIdentities,
      ancestorIdentities: boundaries.ancestorIdentities,
    })
  ) {
    throw new Error(
      "Bird home identity overlaps workspace cwd, repository, or Git admin roots.",
    );
  }
}

/** Creates missing suffix directories privately (`0700`) and verifies them. */
async function _createPrivateMissingSuffix(
  options: Readonly<{
    canonicalExistingPrefix: string;
    missingSegments: readonly string[];
    candidateCanonicalHome: string;
  }>,
): Promise<{ birdHome: string; birdHomeIdentity: FileIdentity }> {
  let currentPath = options.canonicalExistingPrefix;
  let lastIdentity: FileIdentity | undefined;
  for (const segment of options.missingSegments) {
    currentPath = join(currentPath, segment);
    try {
      await mkdir(currentPath, { mode: _PRIVATE_DIR_MODE });
    } catch (error: unknown) {
      if (getErrnoCodeFromError(error) !== "EEXIST") {
        throw new Error("Failed to create private birdHome directory.", {
          cause: error,
        });
      }
    }
    lastIdentity = await assertPrivateRealDirectory({
      directoryPath: currentPath,
      label: "birdHome",
    });
  }
  const verifiedHome = await getSafeRealDirectoryFromPath({
    path: options.candidateCanonicalHome,
    label: "birdHome",
  });
  if (verifiedHome !== options.candidateCanonicalHome) {
    throw new Error("Created birdHome canonical path drifted.");
  }
  const verifiedIdentity = await assertPrivateRealDirectory({
    directoryPath: verifiedHome,
    label: "birdHome",
    expectedIdentity: lastIdentity,
  });
  return { birdHome: verifiedHome, birdHomeIdentity: verifiedIdentity };
}

/** Creates missing home dirs and rechecks overlap and live scope state. */
export async function createAndVerifyScopeHome(
  options: Readonly<{
    cwdScope: WorkspaceCwdScope;
    inspectedHome: InspectedHomePrefix;
    gitEnv?: Readonly<Record<string, string>>;
  }>,
): Promise<WorkspaceScope> {
  const { cwdScope, inspectedHome, gitEnv } = options;
  const created = await _createPrivateMissingSuffix({
    canonicalExistingPrefix: inspectedHome.canonicalExistingPrefix,
    missingSegments: inspectedHome.missingSegments,
    candidateCanonicalHome: inspectedHome.candidateCanonicalHome,
  });
  const createdPrefixIdentities = await collectPrefixIdentities(
    created.birdHome,
  );
  await assertNoRootOverlap({
    cwdScope,
    candidateCanonicalHome: created.birdHome,
    canonicalExistingPrefix: created.birdHome,
    existingHomeIdentity: created.birdHomeIdentity,
    existingPrefixIdentities: createdPrefixIdentities,
  });
  const scope: WorkspaceScope = {
    ...cwdScope,
    birdHome: created.birdHome,
    birdHomeIdentity: created.birdHomeIdentity,
  };
  await assertCapturedScopeIntact({
    workspace: scope,
    sourceMode: scope.git.status === "repo" ? "git" : "plain",
    gitEnv,
  });
  return scope;
}
